import { PolicyStatus } from "./dd13-status.jsx";
// namespace import：shell 的 react 是 CJS（module.exports = React，无 default），
// default 导入会被 esbuild 生成 .default 引用导致运行时崩溃（TabBoundary extends undefined）。
import * as React from "react";
import { createAgentSessionGate, runWithAgentSessionGate } from "./agent-session-gate.mjs";
import { DRYDOCK_README_URL, DRYDOCK_REPO_URL, MARKET_PROMO_DISMISSED, MARKET_PROMO_STORAGE_KEY, marketLinkForItem } from "../lib/market-links.mjs";
import { sectionKeyOfEntry, buildModSections, groupModCards, nextExpandedCard, entryStatusOf, repositoryLinkForCard, repositoryLinkFor } from "./mod-cards.mjs";
const { useEffect, useMemo, useRef, useState, useSyncExternalStore } = React;

/**
 * 插件管理器 —— 浏览器端 v0.2（打包产物 lib/client.js 由客户端模块系统提供）。
 *
 * 界面：按来源折叠分组（核心组件/引擎内置组件/用户插件）、插件名称/简介、
 * 启用状态（红=错误·需检查 黄=需更新 灰=未启用 绿=启用）、
 * 更新按钮（从配置的更新源拉取）、更新源管理面板。
 */

const NS = "settings.pluginManagerPro";
// 1.3.2-rc.1：桌面委托主页面的自有侧边栏入口（id 与 main key 相同）。
// 官方契约：sidebar.panellist 的新 id 会追加在官方「插件」旁；main 用自定 key，不占官方 `plugins`。
const DELEGATED_PANEL_ID = "drydock-plugins";
const DELEGATED_PANEL_ORDER = 100;

const COLORS = {
	red: "#ef4444",
	yellow: "#f59e0b",
	green: "#22c55e",
	blue: "#4f8cff",
	grey: "#9ca3af"
};

const STATUS_META = {
	error: { color: COLORS.red, key: "statusError" },
	update: { color: COLORS.yellow, key: "statusUpdate" },
	disabled: { color: COLORS.grey, key: "statusDisabled" },
	enabled: { color: COLORS.green, key: "statusEnabled" }
};

const NECESSITY_META = {
	core: { color: COLORS.red, key: "necessityCore" },
	builtin: { color: COLORS.blue, key: "necessityBuiltin" },
	user: { color: COLORS.green, key: "necessityUser" }
};

const NECESSITY_ORDER = ["core", "builtin", "user"];

/**
 * A4（1.1.4 性能收口）：分区列表**渐进渲染**窗口。
 * 每区首屏只渲染 VISIBLE_ROWS_INITIAL 行；「显示更多（剩余 N）」按钮或 IntersectionObserver 哨兵
 * 每次再放出 VISIBLE_ROWS_STEP 行。依据（审计基线）：344 行全展开首帧 7,355 DOM 节点，
 * 每区封顶 80 行后首帧约 1,700 节点（见 dev-docs/drydock-1.1.4-施工方案与性能收口.md §2.3）。
 * 导出常量便于 test-render.mjs 直接断言（行数 = 首屏窗口 / 每次 +STEP）。
 */
const VISIBLE_ROWS_INITIAL = 80;
const VISIBLE_ROWS_STEP = 80;

/**
 * 1.2.5（P1-8 / P2-10）：轮询托管与渲染打散的小工具。
 * 客户端 bundle 可能跑在只保证 `setTimeout` 的受限沙箱（jsdom/vm，1.1.5 实测），
 * 所以这里一律用递归 `setTimeout`，不新增 `setInterval` 依赖。
 */
const EMPTY_ENTRIES = Object.freeze([]);
/** 单拍轮询 RPC 失败后的指数退避（重试 3 次；总等待 2.1s 封顶）。 */
const POLL_RETRY_DELAYS_MS = [300, 600, 1200];

/** 页面是否不可见（后台标签页/最小化）。非浏览器环境一律视为可见。 */
function isPageHidden() {
	return typeof document !== "undefined" && (document.visibilityState === "hidden" || document.hidden === true);
}

/**
 * 等待 ms —— 页面隐藏时暂停计时，回前台继续；aliveRef 变 false 时尽快返回，
 * 让卸载后的轮询循环能自行退出（不把在途请求拖成 20s 尾巴）。
 */
function sleepVisible(ms, aliveRef) {
	return new Promise((resolve) => {
		const total = Math.max(0, Number(ms) || 0);
		let remaining = total;
		let last = Date.now();
		let timer = null;
		let done = false;
		const finish = () => {
			if (done) return;
			done = true;
			if (timer !== null) clearTimeout(timer);
			timer = null;
			resolve();
		};
		const step = () => {
			timer = null;
			if (done) return;
			if (aliveRef && aliveRef.current === false) { finish(); return; }
			const now = Date.now();
			if (!isPageHidden()) remaining -= Math.max(0, now - last);
			last = now;
			if (remaining <= 0) { finish(); return; }
			timer = setTimeout(step, Math.min(250, Math.max(20, remaining)));
		};
		if (total <= 0) { finish(); return; }
		if (aliveRef && aliveRef.current === false) { finish(); return; }
		timer = setTimeout(step, Math.min(250, total));
	});
}

/**
 * 卸载预演轮询的等待：预演已经在宿主启动后，页面隐藏只能影响视觉动画，不能冻结结论回流。
 * 与 sleepVisible 不同，这里始终按真实时间到点（不扣减隐藏时间）；页面恢复可见时立即结束等待，
 * 让调用方马上补一拍 rehearseStatus。仍然每 250ms 检查 aliveRef，取消/切换目标能尽快退出。
 */
function sleepRehearsalPoll(ms, aliveRef) {
	return new Promise((resolve) => {
		const total = Math.max(0, Number(ms) || 0);
		const until = Date.now() + total;
		let timer = null;
		let done = false;
		const doc = typeof document !== "undefined" ? document : null;
		const finish = () => {
			if (done) return;
			done = true;
			if (timer !== null) clearTimeout(timer);
			timer = null;
			if (doc && typeof doc.removeEventListener === "function") {
				try { doc.removeEventListener("visibilitychange", onVisibility); } catch { /* 非浏览器测试桩 */ }
			}
			resolve();
		};
		const onVisibility = () => {
			if (done) return;
			if (aliveRef && aliveRef.current === false) { finish(); return; }
			// 恢复可见立即唤醒；进入隐藏不结束，普通定时仍按真实时间推进。
			if (!isPageHidden()) finish();
		};
		if (total <= 0 || (aliveRef && aliveRef.current === false)) { finish(); return; }
		if (doc && typeof doc.addEventListener === "function") {
			try { doc.addEventListener("visibilitychange", onVisibility); } catch { /* 非浏览器测试桩 */ }
		}
		const step = () => {
			timer = null;
			if (done) return;
			if (aliveRef && aliveRef.current === false) { finish(); return; }
			const remaining = until - Date.now();
			if (remaining <= 0) { finish(); return; }
			timer = setTimeout(step, Math.min(250, remaining));
		};
		timer = setTimeout(step, Math.min(250, total));
	});
}

/**
 * 单拍状态 RPC 失败重试：最多重试 3 次，退避 300/600/1200ms（总等待有上限），
 * 全部失败才把最后一次错误抛出（调用方据此进入可重试终态）。
 */
async function pollRpcWithRetry(fn, aliveRef, waitFn = sleepVisible) {
	let lastError = null;
	for (let attempt = 0; attempt <= POLL_RETRY_DELAYS_MS.length; attempt += 1) {
		if (aliveRef && aliveRef.current === false) {
			const cancelled = new Error("cancelled");
			cancelled.cancelled = true;
			throw cancelled;
		}
		try {
			return await fn();
		} catch (error) {
			lastError = error;
			if (attempt >= POLL_RETRY_DELAYS_MS.length) break;
			await waitFn(POLL_RETRY_DELAYS_MS[attempt], aliveRef);
		}
	}
	throw lastError;
}

/**
 * 托管轮询（递归 setTimeout + inFlight 守卫 + 卸载/可见性清理）：
 *  - 只有上一拍 await 结束才排下一拍，慢 RPC 不会叠加并发；
 *  - `run()` 返回 `false` 表示终止（完成/失败/宿主已有结论）；
 *  - `document.hidden` 时停表，`visibilitychange` 回前台立即补一拍；
 *  - `stop()` 清 timer 并摘掉可见性监听；`maxMs` 到点调用 `onTimeout` 后停止。
 * 只依赖 setTimeout（保留现有 jsdom/vm 沙箱约束）。
 */
function createManagedPoll({ run, intervalMs, initialDelayMs = intervalMs, maxMs = 0, onTimeout = null, aliveRef = null }) {
	let stopped = false;
	let timer = null;
	let inFlight = false;
	const startedAt = Date.now();
	const clear = () => {
		if (timer !== null) clearTimeout(timer);
		timer = null;
	};
	const stop = () => {
		if (stopped) return;
		stopped = true;
		clear();
		if (onVisibility !== null && typeof document !== "undefined" && typeof document.removeEventListener === "function") {
			document.removeEventListener("visibilitychange", onVisibility);
		}
	};
	const schedule = (delay) => {
		clear();
		if (stopped) return;
		if (aliveRef && aliveRef.current === false) { stop(); return; }
		if (isPageHidden()) return; // 等 visibilitychange 回前台补拍
		timer = setTimeout(fire, Math.max(0, delay));
	};
	const fire = async () => {
		timer = null;
		if (stopped || inFlight) return;
		if (aliveRef && aliveRef.current === false) { stop(); return; }
		if (isPageHidden()) return;
		inFlight = true;
		let keep = true;
		try {
			const result = await run();
			if (result === false) keep = false;
		} catch {
			// 单拍失败不打断；下一拍再试（不叠加请求）
		} finally {
			inFlight = false;
		}
		if (stopped) return;
		if (!keep) { stop(); return; }
		if (maxMs > 0 && Date.now() - startedAt >= maxMs) {
			stop();
			if (typeof onTimeout === "function") onTimeout();
			return;
		}
		schedule(intervalMs);
	};
	const onVisibility = () => {
		if (stopped) return;
		if (isPageHidden()) { clear(); return; }
		if (timer === null && !inFlight) schedule(0);
	};
	if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
		document.addEventListener("visibilitychange", onVisibility);
	}
	schedule(initialDelayMs);
	return {
		stop,
		get stopped() { return stopped; },
		get inFlight() { return inFlight; }
	};
}

/**
 * 进度快照浅比较（结构共享）：状态/计数/当前包/逐包状态都没变就复用旧对象，
 * 避免每次 1.5s 轮询都换引用触发整页重渲染（C5）。
 */
function progressSnapshotsEqual(a, b) {
	if (a === b) return true;
	if (a === null || a === undefined || b === null || b === undefined) return false;
	if (a.state !== b.state || a.total !== b.total || a.done !== b.done || a.current !== b.current
		|| a.summary !== b.summary || a.reason !== b.reason) return false;
	const aItems = Array.isArray(a.items) ? a.items : [];
	const bItems = Array.isArray(b.items) ? b.items : [];
	if (aItems.length !== bItems.length) return false;
	for (let i = 0; i < aItems.length; i += 1) {
		const x = aItems[i];
		const y = bItems[i];
		if (x === y) continue;
		if (x?.packageName !== y?.packageName || x?.status !== y?.status || x?.message !== y?.message) return false;
	}
	return true;
}

/**
 * 1.2.5（P2-10 C5/C6/C11）：秒数独立成子组件 —— 只有它自己每秒重渲染，
 * 弹窗主体不再被 500ms 跳秒带动整窗重渲染；页面隐藏时暂停（回前台补上）。
 */
function Elapsed({ startedAt, active, label }) {
	const [seconds, setSeconds] = useState(0);
	useEffect(() => {
		if (!active) return undefined;
		let stopped = false;
		let timer = null;
		const update = () => setSeconds(Math.max(0, Math.round((Date.now() - startedAt) / 1000)));
		const schedule = (delay) => {
			if (timer !== null) clearTimeout(timer);
			timer = setTimeout(() => {
				timer = null;
				if (stopped || isPageHidden()) return; // 隐藏时停下，回前台由 visibilitychange 补拍
				update();
				schedule(1000);
			}, delay);
		};
		const onVisibility = () => {
			if (stopped) return;
			if (isPageHidden()) {
				if (timer !== null) { clearTimeout(timer); timer = null; }
				return;
			}
			update();
			schedule(1000);
		};
		update();
		schedule(1000);
		if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
			document.addEventListener("visibilitychange", onVisibility);
		}
		return () => {
			stopped = true;
			if (timer !== null) clearTimeout(timer);
			if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
				document.removeEventListener("visibilitychange", onVisibility);
			}
		};
	}, [active, startedAt]);
	return <>{label} {seconds}s</>;
}

// 分区重构 v5（用户验收返工）：**引擎侧 necessity 字段不能直接当分区**——它把 46 个架构 bundle 全标了 core。
// 改为按「包名 + 来源」分三区：
//   核心组件 = 引擎网页 UI 的必需组件（与 open-boot 的 CORE_BUNDLES 对齐，禁用开关受 protected 保护）；
//   引擎内置组件 = origin=builtin 且非核心的全部条目（引擎内置 bundle，可启停，区内按名称排序）；
//   用户插件 = origin=user 的条目（dsh plugin add / 插件市场安装）。
// 「推荐」不再是分区，降级为行内小标签（RECOMMENDED_PACKAGE_NAMES 里的第三方推荐件，如 browser-control）。
const RECOMMENDED_PACKAGE_NAMES = new Set(["@caob23/dsh-browser-control"]);
const MANAGER_PACKAGE_NAME = "dsh-drydock";
const MANAGER_CONFIG_ID = "drydock";

/**
 * 1.3.2（用户 2026-12-31）：mod 卡片聚合 / 折叠 / 仓库链接 的纯函数在 src/mod-cards.mjs（导入见上）。
 * `sectionKeyOfEntry` 由那里导出（仍在本文件的 export 列表里转出，保持既有导出契约）：
 * 优先采纳 host 投影的 entry.section（lib/index.js 用官方 HIDDEN_BUNDLES / PROTECTED_PLUGINS 判出来的三分区），
 * 旧 host / 单测夹具没有该字段时退回本地规则（CORE_PACKAGE_NAMES + origin），保证零回归。
 */

/** 行内「推荐」小标签：仅推荐加装清单里的第三方件（browser-control 等）显示，不再决定分区。 */
function isRecommendedEntry(entry) {
	const pkg = String(entry?.packageName ?? entry?.moduleName ?? entry?.configId ?? "").toLocaleLowerCase();
	return RECOMMENDED_PACKAGE_NAMES.has(pkg);
}

/**
 * 第三方配置槽位的「空源」：没有 provider（设置页 tab 上下文 / 单元测试）时，
 * useSyncExternalStore 仍需要一个稳定且恒等的 getSnapshot/subscribe 对。
 */
const EMPTY_CONFIG_SURFACES = Object.freeze({ rows: Object.freeze([]), bundles: Object.freeze([]) });
const EMPTY_CONFIG_SOURCE = Object.freeze({
	getSnapshot: () => EMPTY_CONFIG_SURFACES,
	subscribe: () => () => {}
});
const EMPTY_ITEMS = Object.freeze([]);
const EMPTY_ITEMS_SOURCE = Object.freeze({
	getSnapshot: () => EMPTY_ITEMS,
	subscribe: () => () => {}
});
// 1.3.2：摘要语言订阅源的空实现 —— 无槽位 locale（单测 / 设置入口）时 useSyncExternalStore 仍须有稳定引用。
const EMPTY_LOCALE_SNAPSHOT = Object.freeze({ active: "", locales: EMPTY_ITEMS, revision: 0 });
const EMPTY_LOCALE_SOURCE = Object.freeze({
	getSnapshot: () => EMPTY_LOCALE_SNAPSHOT,
	subscribe: () => () => {}
});

/**
 * W4（1.3.0）：0.3 平台把插件页子槽位从 7 个扩到 10 个
 * （新增 plugins.add.actions / plugins.tab / plugins.item.control）。
 * 0.2.x 只有旧 7 个 —— 新 3 个只在 0.3+ 声明，0.2.x 保持原样。
 */
const LEGACY_PLUGIN_CHILDREN = Object.freeze({
	"plugins.item": Object.freeze({ kind: "list", scope: "root" }),
	"plugins.bundle.activation": Object.freeze({ kind: "keyed", scope: "root" }),
	"plugins.bundle.config": Object.freeze({ kind: "keyed", scope: "root" }),
	"plugins.row.config": Object.freeze({ kind: "keyed", scope: "root" }),
	"plugins.detail.actions": Object.freeze({ kind: "list", scope: "root" }),
	"plugins.detail.badge": Object.freeze({ kind: "list", scope: "root" }),
	"plugins.detail.section": Object.freeze({ kind: "list", scope: "root" })
});
const MODERN_PLUGIN_CHILDREN = Object.freeze({
	"plugins.add.actions": Object.freeze({ kind: "list", scope: "root" }),
	"plugins.tab": Object.freeze({ kind: "list", scope: "root" }),
	...LEGACY_PLUGIN_CHILDREN,
	"plugins.item.control": Object.freeze({ kind: "keyed", scope: "root" })
});
/** 由宿主版本（__DSH_BOOT__）或槽位声明探测是否 0.3+ 的新槽位平台；探测失败按 0.2.x 处理。 */
function detectModernPluginSlots(slots) {
	try {
		const version = typeof window !== "undefined" ? String(window.__DSH_BOOT__?.release?.version ?? "") : "";
		const match = /^(\d+)\.(\d+)/.exec(version);
		if (match !== null) return Number(match[1]) > 0 || Number(match[2]) >= 3;
	} catch { /* 无 boot 信息 → 走槽位探测 */ }
	try {
		if (slots !== null && slots !== undefined && typeof slots.specOf === "function") {
			const hasSection = slots.specOf("settings.section") !== undefined && slots.specOf("settings.section") !== null;
			const hasLegacyTab = slots.specOf("settings.plugins.tab") !== undefined && slots.specOf("settings.plugins.tab") !== null;
			if (hasSection && !hasLegacyTab) return true;
		}
	} catch { /* 探测失败按 0.2.x */ }
	return false;
}
function pluginSlotChildren(modernSlots) {
	return modernSlots === true ? MODERN_PLUGIN_CHILDREN : LEGACY_PLUGIN_CHILDREN;
}
/** 可选槽位注入的统一保护：缺失/同步抛错/rejection 都只记日志，不拖垮同一 apply 里的其它注入。 */
function safeSlotInject(scope, name, factory) {
	try {
		if (scope === null || scope === undefined || scope.slots === null || scope.slots === undefined || typeof scope.slots.inject !== "function") {
			console.warn(`[dsh-drydock] 槽位 ${name} 不可注入（slots.inject 缺失），已跳过`);
			return null;
		}
		const result = scope.slots.inject(name, factory);
		if (result !== null && result !== undefined && typeof result.then === "function") {
			result.catch((error) => {
				console.warn(`[dsh-drydock] 槽位 ${name} 注入失败：${error instanceof Error ? error.message : String(error)}`);
			});
		}
		return result;
	} catch (error) {
		console.warn(`[dsh-drydock] 槽位 ${name} 注入失败：${error instanceof Error ? error.message : String(error)}`);
		return null;
	}
}
/** 可选槽位渲染的统一保护：0.3 之前没有的新槽位、或声明缺失时降级为 null。 */
function safeRenderSlot(renderSlot, name, owner, opts) {
	if (typeof renderSlot !== "function") return null;
	try {
		return renderSlot(name, owner, opts);
	} catch (error) {
		console.warn(`[dsh-drydock] 槽位 ${name} 渲染失败：${error instanceof Error ? error.message : String(error)}`);
		return null;
	}
}
/** 0.3 pluginNavigation.openItem(id) 要展开的插件条目：先记下，页面挂载/收到事件后消费。 */
let pendingPluginItem = null;
const PLUGIN_NAV_EVENT = "dsh-drydock:open-plugin-item";

/**
 * 把一个插件条目映射到它参与的第三方配置槽位键（0.1.7 契约）：
 * - `plugins.bundle.config` 的 key 就是**包名**（dshmarket → "dshmarket"）；
 * - `plugins.row.config` 的 key 是 `<包名>#<行id>`（free-search → "dsh-free-search#web-search-free"）。
 * 管理器快照只有 packageName / moduleName / configId、没有行 id，因此按前缀匹配：
 * 前缀命中三者之一即认为该行属于这个插件（同一个包注册多行时逐个列出）。
 *
 * 纯函数，test-render.mjs 可直接断言；未注册的键一律不产生出口。
 * @param entry 管理器条目（含 packageName/moduleName/configId）
 * @param surfaces 注册键快照 `{ rows: string[], bundles: string[] }`
 * @returns `{ rows: [{key, rowId}], bundles: [{key}] }`
 */
function configSurfacesFor(entry, surfaces) {
	if (entry === null || entry === undefined || surfaces === null || surfaces === undefined) {
		return { rows: [], bundles: [] };
	}
	const prefixes = [entry.packageName, entry.moduleName, entry.configId]
		.filter((value) => typeof value === "string" && value !== "")
		.map((value) => value.toLocaleLowerCase());
	if (prefixes.length === 0) return { rows: [], bundles: [] };
	const rows = [];
	for (const key of surfaces.rows ?? []) {
		if (typeof key !== "string") continue;
		const hash = key.lastIndexOf("#");
		if (hash <= 0) continue;
		if (!prefixes.includes(key.slice(0, hash).toLocaleLowerCase())) continue;
		rows.push({ key, rowId: key.slice(hash + 1) });
	}
	rows.sort((a, b) => a.key.localeCompare(b.key));
	const bundles = [];
	for (const key of surfaces.bundles ?? []) {
		if (typeof key !== "string" || key === "") continue;
		if (!prefixes.includes(key.toLocaleLowerCase())) continue;
		bundles.push({ key });
	}
	bundles.sort((a, b) => a.key.localeCompare(b.key));
	return { rows, bundles };
}

/** 状态优先：错误(红) > 需更新(黄) > 未启用(灰)/启用(绿)。 */
function statusOf(entry) {
	if (entry.phase === "failed" || entry.error) return "error";
	if (entry.needsUpdate === true) return "update";
	return entry.enabled ? "enabled" : "disabled";
}

/**
 * 文件占用类错误（EBUSY/EPERM/EACCES…）的人话补充：
 * Windows 下 pnpm 删目录被终端 / 编辑器 / 杀毒扫描占住的情况非常常见，原始 errno 用户看不懂。
 */
function friendlyError(message) {
	if (typeof message !== "string") return message;
	return /EBUSY|EPERM|EACCES|resource busy|used by another process/i.test(message)
		? `${message} —— 文件可能被占用：请关闭正在使用该目录的程序（终端 / 编辑器 / 杀毒扫描）后重试，必要时重启引擎再试。`
		: message;
}

/**
 * P-05：搜索过滤的防抖窗口（毫秒）。审计实测：199 行全展开时「清空搜索」每键要重建 199 行
 * （60.5–86.2 ms/键，唯一可感知的掉帧点）；输入收窄时 1.3–14 ms/键本来就够快。
 * 120 ms 让连打（含 6 次 Backspace 清空）只重建一次，同时低于人手感知的「输入滞后」阈值。
 */
const SEARCH_DEBOUNCE_MS = 120;

/**
 * P-05：是否需要为搜索输入起一个防抖定时器（纯函数，可直接单测）。
 * 输入值（query）与已生效的过滤值（filterQuery）不一致 → 需要等停顿后再重建列表；
 * 一致 → 列表已是最新，不需要定时器（避免多余重建）。
 */
function shouldDebounceSearch(query, filterQuery) {
	return query !== filterQuery;
}

/**
 * A4：分区列表尾部哨兵 —— 浏览器支持 IntersectionObserver 时，滚到离底 600px 内自动再放一屏。
 * 设计约束：
 *  - **不依赖** IO 也能用：IO 不存在 / 构造抛错 / observe 抛错时本组件只是不出 DOM 或不生效，
 *    降级路径永远是「显示更多」按钮（jsdom 等无 IO 环境即走这里）；
 *  - 回调放在 ref 里 + effect 空依赖：行数变化导致的父级重渲染不会反复 disconnect/reconnect，
 *    否则「观察 → 续页 → 重渲染 → 重建 observer → 立刻再次观察」会连续空转；
 *  - 卸载（或余量归零后哨兵被摘掉）时 disconnect，try/catch 吞掉 disconnect 异常。
 */
function ShowMoreSentinel({ onReveal }) {
	const sentinelRef = React.useRef(null);
	const revealRef = React.useRef(onReveal);
	useEffect(() => {
		revealRef.current = onReveal;
	});
	useEffect(() => {
		if (typeof IntersectionObserver !== "function") return undefined;
		const node = sentinelRef.current;
		if (node === null || node === undefined) return undefined;
		let observer = null;
		try {
			observer = new IntersectionObserver((entries) => {
				if (entries.some((entry) => entry.isIntersecting)) revealRef.current();
			}, { rootMargin: "600px" });
			observer.observe(node);
		} catch {
			// 老浏览器 / iframe 权限限制 / 被 polyfill 抛错：静默降级为按钮路径，绝不影响列表渲染。
			observer = null;
		}
		return () => {
			try {
				observer?.disconnect();
			} catch {
				// 忽略：disconnect 失败不该影响卸载
			}
		};
	}, []);
	return <li ref={sentinelRef} aria-hidden="true" style={{ height: 1, margin: 0, padding: 0, listStyle: "none" }} />;
}

/**
 * 窄面板断点（面板**内容**宽度，px）。低于它就把行切「上下三段」，否则保持单行三段。
 *
 * 为什么是 830：宽布局下一行要塞下「状态列 86 + 摘要 + 右侧按键列（最多约 466，七枚按键 nowrap）」，
 * 摘要要保住约 200px 才不至于把中文挤成一字一行 ⇒ 行容器最低约 786；行容器 = 面板宽度 − 44
 * （列表 ul 左右各 8 + 行 padding 左右各 12 + 边框 2×2）⇒ 面板约 830。实测：非嵌入式页面被
 * maxWidth 880 卡住时面板 ≈ 848（= 宽布局）；半屏 + 150% 缩放的 640 视口下掉到 583（= 窄布局）。
 */
const NARROW_PANEL_WIDTH = 830;

/**
 * 量面板自身的宽度（不是视口宽度）：侧栏展开/收起、分屏、浏览器缩放都会让两者不同，
 * 用 window.innerWidth 判断会在「视口宽但面板窄」时误判成宽布局。
 * 无 ResizeObserver（jsdom 单测 / 老浏览器）时恒为宽布局，与改动前完全一致。
 *
 * 入参是**节点本身**而不是 ref：面板在 loading 态返回的是另一棵子树，section 要等 list() 回来
 * 才挂载；以 ref 为依赖的 effect 只跑首轮（那时节点还不存在）就再也不会观察到了。
 */
function useNarrowPanel(node) {
	const [narrow, setNarrow] = useState(false);
	useEffect(() => {
		if (node === null || node === undefined) return undefined;
		if (typeof ResizeObserver !== "function") return undefined;
		const measure = (width) => {
			if (!(width > 0)) return;
			const next = width < NARROW_PANEL_WIDTH;
			// 只有真的跨过断点才 setState：侧栏拖动时每次 ResizeObserver 回调都重渲染整页很贵。
			setNarrow((prev) => (prev === next ? prev : next));
		};
		measure(node.getBoundingClientRect().width);
		let observer = null;
		try {
			observer = new ResizeObserver((entries) => {
				const entry = entries[entries.length - 1];
				measure(entry?.contentRect ? entry.contentRect.width : node.getBoundingClientRect().width);
			});
			observer.observe(node);
		} catch {
			// 被 polyfill / iframe 权限抛错：静默降级为宽布局，绝不影响列表渲染。
			observer = null;
		}
		return () => {
			try {
				observer?.disconnect();
			} catch {
				// 忽略：disconnect 失败不该影响卸载
			}
		};
	}, [node]);
	return narrow;
}

/**
 * 插件行的两种布局（2026-12-10 修「半屏/小窗下行被挤成一字一行 + 按键被裁掉」）：
 *  - WIDE_ROW_LAYOUT：单行三段 —— [状态] [摘要] [右侧两行按键列]，与 1.2.1 及以前逐字相同。
 *  - NARROW_ROW_LAYOUT：三段折行 —— 第一行 [状态][摘要]（摘要 flex-basis 200），右侧按键列改
 *    flex-basis 100% 落到第二行起；徽章/开关行右对齐、操作键行也右对齐，两者内部都允许换行。
 *    这样摘要不再被 flex:none 的按键列压到 0，按键也不会溢出到 section 的 overflow:hidden 之外。
 * 两个常量都是**模块级**（不是每次渲染造新对象）：既能省掉 useMemo，也便于 test-render 直接断言。
 */
const WIDE_ROW_LAYOUT = {
	row: { display: "flex", alignItems: "center", gap: 10, minWidth: 0, flexWrap: "nowrap" },
	// 2026-12-10 体检：摘要列给 240px 保底（原来 flex-basis auto + minWidth 0 时，
	// 面板 800~880 一段会被右侧 466px 的按键列压到 181px，中文简介折成竖条）。
	main: { flex: "1 1 auto", minWidth: 240 },
	nameRow: { display: "flex", alignItems: "center", gap: 6, minWidth: 0, flexWrap: "nowrap" },
	// 右侧列改为**可收缩 + 内层可换行**：面板不够宽时按键在列内折行，而不是把行撑出容器被裁掉。
	side: { display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 6, flex: "0 1 auto", minWidth: 0, maxWidth: "100%" },
	badges: { display: "flex", alignItems: "center", gap: 8, rowGap: 4, flexWrap: "wrap", justifyContent: "flex-end" },
	actions: { display: "flex", alignItems: "center", gap: 6, rowGap: 4, flexWrap: "wrap", justifyContent: "flex-end" },
	status: { display: "inline-flex", alignItems: "center", gap: 5, flex: "none", width: 86, fontSize: 12 }
};
const NARROW_ROW_LAYOUT = {
	row: { display: "flex", alignItems: "center", gap: 10, rowGap: 6, minWidth: 0, flexWrap: "wrap" },
	main: { flex: "1 1 200px", minWidth: 0 },
	nameRow: { display: "flex", alignItems: "center", gap: 6, minWidth: 0, flexWrap: "wrap" },
	side: { display: "flex", flexDirection: "column", alignItems: "stretch", gap: 6, flex: "0 1 100%", minWidth: 0, maxWidth: "100%" },
	badges: { display: "flex", alignItems: "center", gap: 8, rowGap: 4, flexWrap: "wrap", justifyContent: "flex-end" },
	actions: { display: "flex", alignItems: "center", gap: 6, rowGap: 4, flexWrap: "wrap", justifyContent: "flex-end" },
	// 窄屏把状态列让到 64px（只剩圆点 + 两个字），宽度让给摘要。
	status: { display: "inline-flex", alignItems: "center", gap: 5, flex: "none", width: 64, fontSize: 12 }
};

function PluginManagerTab({ list, refresh, setEnabled, update, setSources, resetToggles, diagnose, quarantine, repairHarness, restartHarness, uninstallPackages, uninstallPreview, operationHistory, undoOperation, setSourceOverride, scenarioList, scenarioSave, scenarioUpdate, scenarioDelete, scenarioApply, getRescueConfig, setRescueConfig, getDownloadConfig, checkDownloads, updateBrowser, verifyProfile, fixProfile, marketSearch, marketInstall, marketRehearse, marketRehearseStatus, marketCommitInstall, marketRehearseSupport, selfUpdateStatus, selfUpdatePrepare, selfUpdateDecide, selfUpdateTest, selfUpdateTestStatus, updateProgress, modShadowTest, modShadowTestStatus, modShadowTestSupport, modUninstallRehearse, modUninstallRehearseStatus, getUpdateConfig, setUpdateConfig, hostForm, t, embedded = false, onlyUpdatable = false, renderSlot, configSurfaces, modernSlots = false, allowThirdPartySlots = true, onOpenMarket, localeRuntime }) {
	// 面板宽度自适应：半屏 / 小窗 / 缩放时切窄布局（见 NARROW_ROW_LAYOUT 的注释）。
	// 用回调 ref 而非 useRef：section 要等 list() 回来才挂载，节点变化必须能重新触发观察。
	const [panelNode, setPanelNode] = useState(null);
	const panelRef = React.useCallback((element) => setPanelNode(element ?? null), []);
	const narrow = useNarrowPanel(panelNode);
	const layout = narrow ? NARROW_ROW_LAYOUT : WIDE_ROW_LAYOUT;
	const [request, setRequest] = useState(0);
	const [onlyUpdatableSelf, setOnlyUpdatableSelf] = useState(false);
	const [query, setQuery] = useState("");
	// P-05：输入框即时值（query）与**真正驱动过滤**的值（filterQuery）分离。
	// 过滤要重建全部行（199 行全展开 = 4,544 DOM 节点，实测清空搜索 60.5–86.2 ms/键），
	// 所以让它在输入停顿 SEARCH_DEBOUNCE_MS 之后只跑一次；输入框本身仍每键即时响应（不丢字、不丢光标）。
	const [filterQuery, setFilterQuery] = useState("");
	const [originFilter, setOriginFilter] = useState("all");
	// A4：各分区当前放出的行数（缺省 = 首屏 VISIBLE_ROWS_INITIAL）；筛选/快照变化时清空回默认。
	const [revealed, setRevealed] = useState({});
	const [open, setOpen] = useState(new Set(["core"]));
	const [showSources, setShowSources] = useState(false);
	const [showRescue, setShowRescue] = useState(false);
	const [showMarket, setShowMarket] = useState(false);
	const [showScenarios, setShowScenarios] = useState(false);
	const [showHistory, setShowHistory] = useState(false);
	const [openConfig, setOpenConfig] = useState(null);
	const [marketSeed, setMarketSeed] = useState({ q: "", n: 0 });
	const [uninstallTarget, setUninstallTarget] = useState(null);
	const [highlightCard, setHighlightCard] = useState(null);
	const [busy, setBusy] = useState(null);
	const [feedback, setFeedback] = useState(null);
	const [state, setState] = useState({ status: "loading" });
	// 1.1.0：管理器自身的更新（权威源 → 校验暂存 → 现在/稍后 → worker 重启）。执行体在 host 侧转发的 CLI 里。
	const [selfUpdate, setSelfUpdate] = useState({ status: "idle", data: null, busy: null, message: null });
	// 1.1.5：自更新弹窗（预演通过才给安装按钮）。关闭即卸载，下次打开重新预演。
	const [selfUpdateDialog, setSelfUpdateDialog] = useState(false);
	// 1.1.6（item 2）：更新进度快照 —— 跑批期间 1.5s 轮询，给用户看得见的推进。
	const [progress, setProgress] = useState(null);
	// 1.1.6：更新提示改成「用户手动收起」（参考手机后台通知）——原来结果 8s 后自动清空，
	// 用户正读到一半就消失；现在只有点 ✕ 才收掉，且 ref 记住「已收起」不让轮询把它弹回来。
	const progressDismissed = useRef(false);
	// 1.2.5（P1-8）：轮询托管 —— 全部改「递归 setTimeout + inFlight 守卫 + 卸载清理」。
	// 用 ref 持有 timer/在途标志/被取消的 Promise，组件卸载后立刻停表，不再把 1.5s/3s/5s 的旧循环留在页面里。
	const mountedRef = useRef(true);
	const progressInFlight = useRef(false);
	const progressPollRef = useRef(null);
	const backgroundWatchRef = useRef(null);
	const downloadWatchRef = useRef(null);
	const downloadPollRef = useRef(null);
	const downloadPollResolveRef = useRef(null);
	const extraTimersRef = useRef(new Set());
	const rafIdsRef = useRef(new Set());
	const wasUpdatingRef = useRef(false);
	// 1.1.6（item 1）：隔离预演状态（key = 包名；"__combined__" = 组合预演），行内小字实时显示。
	const [shadowUpdateTarget, setShadowUpdateTarget] = useState(null); // 1.1.6 预演并更新向导：{ targets: [entry, ...] }，null=关闭
	// 1.1.6（新需求 7）：360 式批量勾选 —— 勾选可更新行 → 工具条一键更新 / 组合预演。
	const [selected, setSelected] = useState(() => new Set());
	// 1.1.7：更新前预演策略（single=逐个独立 / combined=本批组合 / full=全环境）。
	// 读不到宿主设置（旧宿主/RPC 失败）时保持 combined —— **绝不静默跳过预演**。
	const [rehearsal, setRehearsal] = useState("combined");

	// 第三方配置槽位的**已注册键**（响应式：槽位 ledger 变化即重渲染）。
	// renderSlot 由声明了 plugins.* children 的那条 main 注册（框架契约）提供；
	// 设置页 tab 那条注册没有 children → renderSlot 为 undefined → 此处全部降级为「无出口」。
	const surfaces = useSyncExternalStore(
		(configSurfaces ?? EMPTY_CONFIG_SOURCE).subscribe,
		(configSurfaces ?? EMPTY_CONFIG_SOURCE).getSnapshot,
		(configSurfaces ?? EMPTY_CONFIG_SOURCE).getSnapshot
	);
	const canRenderSurfaces = typeof renderSlot === "function";

	// 1.3.2（用户反馈：摘要不跟随系统语言）—— 订阅官方 LocaleRuntime 的 revision；切换语言即重算卡片摘要。
	// 没有 localeRuntime（旧夹具 / 设置入口 / 旧宿主）时用空源；摘要回退到 description / descriptionFull 旧语义。
	const localeSource = useMemo(() => {
		if (localeRuntime === null || localeRuntime === undefined
			|| typeof localeRuntime.getSnapshot !== "function" || typeof localeRuntime.subscribe !== "function") return EMPTY_LOCALE_SOURCE;
		return {
			getSnapshot: () => localeRuntime.getSnapshot(),
			subscribe: (listener) => localeRuntime.subscribe(listener)
		};
	}, [localeRuntime]);
	const localeSnapshot = useSyncExternalStore(localeSource.subscribe, localeSource.getSnapshot, localeSource.getSnapshot);
	const summaryLocale = typeof localeSnapshot?.active === "string" ? localeSnapshot.active : "";
	const resolveSummaryLocaleText = useMemo(() => {
		if (localeRuntime && typeof localeRuntime.resolveText === "function") return (value) => localeRuntime.resolveText(value);
		return undefined;
	}, [localeRuntime]);

	// 1.2.5（P1-8）：卸载统一清场 —— 停掉所有托管轮询/后台监视、清零散定时器与 rAF，
	// 并解除「等待下载落盘」的 Promise（否则 updateOne 会永远挂起）。
	useEffect(() => () => {
		mountedRef.current = false;
		if (progressPollRef.current) { progressPollRef.current.stop(); progressPollRef.current = null; }
		if (backgroundWatchRef.current) { backgroundWatchRef.current.stop(); backgroundWatchRef.current = null; }
		if (downloadWatchRef.current) { downloadWatchRef.current.stop(); downloadWatchRef.current = null; }
		if (downloadPollRef.current) { downloadPollRef.current.stop(); downloadPollRef.current = null; }
		if (downloadPollResolveRef.current) { downloadPollResolveRef.current(null); downloadPollResolveRef.current = null; }
		for (const timer of extraTimersRef.current) clearTimeout(timer);
		extraTimersRef.current.clear();
		if (typeof cancelAnimationFrame === "function") {
			for (const id of rafIdsRef.current) cancelAnimationFrame(id);
		}
		rafIdsRef.current.clear();
	}, []);

	useEffect(() => {
		let current = true;
		setState({ status: "loading" });
		list().then((snapshot) => {
			if (current) setState({ status: "ready", snapshot });
		}, (error) => {
			if (current) setState({
				status: "error",
				message: error instanceof Error ? error.message : String(error)
			});
		});
		return () => {
			current = false;
		};
	}, [list, request]);

	const searching = filterQuery.trim() !== "";

	/**
	 * P-05：搜索输入的防抖 —— 输入框 `query` 每键即时更新（不丢字/不丢光标），
	 * 但真正驱动过滤的 `filterQuery` 只在停顿 SEARCH_DEBOUNCE_MS 后更新一次。
	 * 依据（审计 P-05 实测）：199 行全展开 = 4,544 DOM 节点；**清空搜索**（列表从 2 行重建回 199 行）
	 * 每键 60.5–86.2 ms（6 次 Backspace 连打 = 6 次全量重建）；输入收窄时 1.3–14 ms 本来就够快。
	 * 防抖后中间态不再重建，只在停顿时重建一次（DOM 节点数不变，不做虚拟化）。
	 */
	useEffect(() => {
		if (!shouldDebounceSearch(query, filterQuery)) return undefined;
		const timer = setTimeout(() => setFilterQuery(query), SEARCH_DEBOUNCE_MS);
		return () => clearTimeout(timer);
	}, [query, filterQuery]);

	// 1.3.2（用户 2026-12-31）：mod 卡片 —— 用户安装 bundle 的全部子条目聚合为一张卡片（真实子包 packageName 各不相同），
	// 主包缺失时退回 packageName；来源筛选按主条目、搜索命中任一子条目即保留整张卡。
	// 卡片当前展开的折叠菜单（手风琴：同一时刻最多一张卡展开；null = 全部收起）。
	const [openCards, setOpenCards] = useState({});
	// 1.3.2（用户 2026-12-31）：详情里的 mod 摘要默认只预览 3 行，按卡片单独控制展开/收起。
	const [expandedSummaries, setExpandedSummaries] = useState({});
	const sections = useMemo(() => {
		if (state.status !== "ready") return [];
		return buildModSections(state.snapshot.entries, {
			query: filterQuery,
			originFilter,
			onlyUpdatable: onlyUpdatable || onlyUpdatableSelf,
			locale: summaryLocale,
			resolveText: resolveSummaryLocaleText
		});
	}, [filterQuery, originFilter, state.snapshot?.entries, onlyUpdatable, onlyUpdatableSelf, summaryLocale, localeSnapshot, resolveSummaryLocaleText]);

	/** 新一次操作 / 列表刷新 / 筛选变化 / 切分区 → 自动收起当前展开的卡片菜单（手风琴）。 */
	const collapseCardMenu = () => {
		setOpenCards((current) => (Object.keys(current).length === 0 ? current : {}));
		setExpandedSummaries((current) => (Object.keys(current).length === 0 ? current : {}));
	};
	/** 折叠菜单开关：点同一张卡的按钮 = toggle；点另一张卡 = 自动收起原来那张、展开新卡。 */
	const toggleCardMenu = (key) => {
		setOpenCards((current) => (current[key] === true ? {} : { [key]: true }));
		setExpandedSummaries((current) => (Object.keys(current).length === 0 ? current : {}));
	};
	/** 摘要的展开/收起互不影响卡片详情本身；收起详情或切换卡片时恢复默认的 3 行预览。 */
	const toggleSummaryExpanded = (key) => setExpandedSummaries((current) => (current[key] === true ? {} : { [key]: true }));

	/**
	 * A4：窗口重置 —— 搜索词（防抖后的 filterQuery）/ 来源筛选 / 仅可更新变化时，各分区回到首屏 VISIBLE_ROWS_INITIAL 行。
	 * 用恒等守卫（已经为空就返回同一个对象）：既避免挂载后多一次无意义重渲染，也不会因为「重置 → 重渲染 → 重置」形成循环。
	 * 刻意**不**把 `state.snapshot` 放进依赖：在 A 区点过「显示更多」后，去 B 区点一个开关/刷新都会换新快照，
	 * 若据此重置，用户刚展开的列表会被莫名收回 80 行（评审发现的可感知回归）；快照变化时保留窗口是安全的
	 * （slice 天然截断，行数只减不增）。
	 */
	useEffect(() => {
		setRevealed((current) => (Object.keys(current).length === 0 ? current : {}));
	}, [filterQuery, originFilter, onlyUpdatable, onlyUpdatableSelf]);

	/** 1.3.2：列表刷新 / 重新加载（快照引用变化）或筛选条件、页签变化 → 自动收起卡片折叠菜单（手风琴同时最多一张）。 */
	useEffect(() => {
		setOpenCards((current) => (Object.keys(current).length === 0 ? current : {}));
		setExpandedSummaries((current) => (Object.keys(current).length === 0 ? current : {}));
		setOpenConfig((current) => (current === null ? current : null));
	}, [state.snapshot, filterQuery, originFilter, onlyUpdatable, onlyUpdatableSelf]);

	/** A4：把某个分区的窗口再放出 VISIBLE_ROWS_STEP 行（「显示更多」按钮与 IO 哨兵共用）。 */
	const revealMore = (sectionKey) => {
		setRevealed((current) => ({
			...current,
			[sectionKey]: (current[sectionKey] ?? VISIBLE_ROWS_INITIAL) + VISIBLE_ROWS_STEP
		}));
	};

	/** 来源统计（chips 数量，按卡片计：壁纸引擎的 10 个 bundle 行只算一张用户插件卡，不按子包重复计数）。 */
	const originCounts = useMemo(() => {
		if (state.status !== "ready") return { all: 0, builtin: 0, user: 0 };
		let all = 0;
		let builtin = 0;
		let user = 0;
		for (const card of groupModCards(state.snapshot.entries)) {
			all += 1;
			if (card.primary?.origin === "user") user += 1;
			else builtin += 1;
		}
		return { all, builtin, user };
	}, [state.snapshot?.entries]);

	/**
	 * 条目 -> 该条目参与的第三方配置槽位键（plugins.row.config / plugins.bundle.config）。
	 * 0.1.7 起第三方的配置界面**只**走这两个槽位（settings.plugin.item 已无声明者），
	 * 因此这里是「插件自带配置入口」的唯一来源；未注册的键不会产生按钮。
	 */
	const surfacesFor = useMemo(() => {
		const lookup = new Map();
		if (state.status !== "ready") return lookup;
		for (const entry of state.snapshot.entries) {
			const matched = configSurfacesFor(entry, surfaces);
			if (matched.rows.length > 0 || matched.bundles.length > 0) lookup.set(entry.entryId, matched);
		}
		return lookup;
	}, [surfaces, state.snapshot?.entries]);

	const updatable = useMemo(() => {
		if (state.status !== "ready") return [];
		return state.snapshot.entries.filter((entry) => entry.needsUpdate === true && entry.managed);
	}, [state.snapshot?.entries]);

	// 1.1.6：勾选按包名存、`updatable` 随快照重算 —— 每次快照把勾选集与当前可更新集求交，
	// 避免更新后残留「已选 N 却点不动」。
	useEffect(() => {
		setSelected((current) => {
			if (current.size === 0) return current;
			const alive = new Set(updatable.map((entry) => entry.packageName));
			const next = new Set();
			for (const name of current) if (alive.has(name)) next.add(name);
			return next.size === current.size ? current : next;
		});
	}, [updatable]);

	const restoreScroll = (scrollY) => {
		if (typeof requestAnimationFrame === "undefined" || typeof window === "undefined" || typeof window.scrollTo !== "function") return;
		// 1.2.5（P3 C9）：rAF 句柄记账，卸载时取消，避免对已卸载组件滚动。
		const id = requestAnimationFrame(() => {
			rafIdsRef.current.delete(id);
			if (mountedRef.current) window.scrollTo(0, scrollY);
		});
		rafIdsRef.current.add(id);
	};

	const run = async (key, operation) => {
		// 1.3.2：开始任何 mod 操作（更新 / 预演 / 启停 / 换源 / 刷新…）→ 自动收起当前展开的卡片折叠菜单。
		collapseCardMenu();
		// 保存滚动位置：防止 setState 触发的重渲染导致父容器滚动重置到右上角
		// 使用 typeof 检查确保非浏览器环境不崩溃（与文件内其他同类检查一致）
		const scrollY = typeof window !== "undefined" && typeof document !== "undefined"
			? window.scrollY ?? window.pageYOffset ?? document.documentElement?.scrollTop ?? 0
			: 0;
		setBusy(key);
		setFeedback(null);
		// 新一次更新开始时重置「已收起」：上一次被用户划掉的通知不该挡住新结果。
		if (key === "update:all" || key.startsWith("update:")) progressDismissed.current = false;
		try {
			const result = await operation();
			// list/refresh/getSources/setSources 直接返回快照本体；setEnabled/update 返回
			// { ..., snapshot } 收据结构 —— 统一取快照。
			const snapshot = result?.snapshot ?? result;
			setState({ status: "ready", snapshot });
			// 恢复滚动位置（setState 批量更新，用 requestAnimationFrame 确保在 layout 之后）
			restoreScroll(scrollY);
			return result;
		} catch (error) {
			const raw = error instanceof Error ? error.message : String(error);
			// 1.1.6（item 4）：更新类 RPC 超时 ≠ 失败 —— 宿主多半还在跑，转「后台进行中」并持续轮进度，结果自动浮出来。
			if (key.startsWith("update:") && raw.includes("超时")) {
				setFeedback({ severity: "warning", message: `${friendlyError(raw)}。宿主可能仍在后台执行更新，进度在下方持续显示；完成或失败时会自动提示。` });
				watchProgressInBackground();
			} else {
				setFeedback({ severity: "error", message: friendlyError(raw) });
			}
			restoreScroll(scrollY);
			return null;
		} finally {
			setBusy(null);
		}
	};

	// 1.2.5（P1-8 / C1 / C5）：更新跑批期间每 1.5s 轮询进度快照（busy 是 update:* 时才轮）。
	// 递归 setTimeout + inFlight 守卫 + 卸载/可见性清理；快照浅比较，内容没变就复用旧引用避免整页重渲染。
	const applyProgressSnapshot = (snapshot) => {
		if (!snapshot || progressDismissed.current) return;
		setProgress((previous) => (progressSnapshotsEqual(previous, snapshot) ? previous : snapshot));
	};
	useEffect(() => {
		const updating = busy !== null && (busy === "update:all" || busy.startsWith("update:"));
		if (!updating || typeof updateProgress !== "function") return undefined;
		if (progressPollRef.current) progressPollRef.current.stop();
		const poll = createManagedPoll({
			intervalMs: 1500,
			initialDelayMs: 0,
			aliveRef: mountedRef,
			run: async () => {
				if (progressInFlight.current) return;
				progressInFlight.current = true;
				try {
					const snapshot = await updateProgress();
					if (mountedRef.current) applyProgressSnapshot(snapshot);
				} catch { /* 单次轮询失败不打断 */ } finally {
					progressInFlight.current = false;
				}
			}
		});
		progressPollRef.current = poll;
		return () => {
			poll.stop();
			if (progressPollRef.current === poll) progressPollRef.current = null;
		};
	}, [busy, updateProgress]);
	// busy 结束后再拉一拍收尾快照并**留在页面上**（不再 8s 自动清空）；用户点 ✕ 才收掉。
	// 1.2.5（C9）：只在「跑批中 → 空闲」的那一次转换补拍，挂载/其它 busy 变化不再多发 RPC。
	useEffect(() => {
		const updating = busy !== null && (busy === "update:all" || busy.startsWith("update:"));
		const wasUpdating = wasUpdatingRef.current;
		wasUpdatingRef.current = updating;
		if (updating || !wasUpdating || typeof updateProgress !== "function") return undefined;
		let alive = true;
		(async () => {
			try {
				const snapshot = await updateProgress();
				if (alive && mountedRef.current && snapshot && snapshot.state !== "idle") applyProgressSnapshot(snapshot);
			} catch { /* 忽略 */ }
		})();
		return () => { alive = false; };
	}, [busy, updateProgress]);

	/** 手动收起更新提示（参考手机通知：看完了自己划掉，而不是被定时器带走）。 */	const dismissProgress = () => {
		progressDismissed.current = true;
		setProgress(null);
	};

	/**
	 * 检查更新：宿主侧有总预算（默认 90s，见 lib/index.js REFRESH_BUDGET_DEFAULT_MS），
	 * 到点即中止并返回**部分结果** —— 这里如实说明，避免把「网络慢」显示成「已是最新」。
	 */
	const refreshAll = () => run("refresh", () => refresh()).then((snapshot) => {
		const info = snapshot?.lastRefresh ?? null;
		if (info === null) return;
		const seconds = Math.max(1, Math.round((info?.durationMs ?? 0) / 1000));
		if (info.aborted) {
			setFeedback({
				severity: "warning",
				message: `${t("refreshAborted")}（${seconds}s / ${Math.round((info.budgetMs ?? 0) / 1000)}s，已查 ${info.checked ?? 0}/${info.total ?? 0}）${t("refreshAbortedHint")}`
			});
		} else {
			setFeedback({ severity: "success", message: `${t("refreshDone")}（${seconds}s，${info.checked ?? 0}/${info.total ?? 0}）` });
		}
	});

	/**
	 * 行内「市场详情」：**先切页、再等结果**。
	 *
	 * 1.1.6 反馈：原来是「先 await 拉全量目录、拿到全部结果才切页签」——
	 * 目录 RPC 1~2s（弱网更久）期间按钮毫无反应，用户以为没点上。
	 * 现在点击立刻跳到「插件市场」并把包名塞进搜索框（面板自带「加载目录中…」与失败重试），
	 * 目录由面板自己拉（有模块级缓存，二次进入瞬时）。
	 */
	const openMarketFor = (entry) => {
		// 1.1.6（反馈修复）：种子用**完整包名**（不再只取最后一段）——`dsh-drydock` 被切成 `drydock`
		// 后，精选目录搜不到时给出的「npm 直装」建议就成了不存在的包名。
		const seed = String(entry.packageName ?? entry.moduleName ?? entry.configId ?? "").trim();
		// 1.1.6 修复：设置页签壳（embedded）下跳到外层「插件市场」页签——原来只改本组件局部 showMarket，
		// 用户看到「点了没反应、也没跳到市场页签」；onOpenMarket 由 PluginManagerProPage 提供。
		if (typeof onOpenMarket === "function") {
			onOpenMarket(seed);
			return;
		}
		setMarketSeed((prev) => ({ q: seed, n: prev.n + 1 }));
		setShowMarket(true);
	};

	/** 来源人工修正：选择 auto=恢复自动判定，否则写入侧车持久化。 */
	const changeSource = (entry, value) => {
		const label = value === "auto" ? null : value;
		run(`source:${entry.packageName}`, () => setSourceOverride(entry.packageName, label)).then((snapshot) => {
			if (snapshot) setFeedback({ severity: "success", message: `${entry.packageName} 来源已保存。` });
		});
	};

	const toggle = (entry) => run(`entry:${entry.entryId}`, () => setEnabled(entry.entryId, !entry.enabled)).then((receipt) => {
		if (!receipt) return;
		const failed = receipt.items.filter((item) => item.status === "failed").map((item) => item.message).filter(Boolean).join(" ");
		const restart = receipt.items.filter((item) => item.status === "restart-required").map((item) => item.message).filter(Boolean).join(" ");
		if (failed) setFeedback({ severity: "error", message: friendlyError(failed) });
		else if (restart) setFeedback({ severity: "warning", message: restart });
	});

	/** 触发浏览器原生下载（隐藏 iframe，交给浏览器下载进程 / NDM 扩展捕获）。 */
	const triggerBrowserDownload = (url) => {
		try {
			const iframe = document.createElement("iframe");
			iframe.style.display = "none";
			iframe.src = url;
			document.body.appendChild(iframe);
			// 1.2.5（P3 C9）：60s 清理 iframe 的定时器纳入托管，卸载时一并清掉。
			const timer = setTimeout(() => {
				extraTimersRef.current.delete(timer);
				if (iframe.parentNode !== null) iframe.parentNode.removeChild(iframe);
			}, 60000);
			extraTimersRef.current.add(timer);
			return true;
		} catch {
			return false;
		}
	};

	/**
	 * 轮询下载目录（浏览器/NDM 落盘后自动安装）。
	 * 1.2.5（P1-8 / C3）：递归 setTimeout + inFlight 守卫 + 可见性暂停 + 卸载/超时收尾（到点 resolve null）。
	 */
	const pollDownloads = (durationMs = 120000) => new Promise((resolve) => {
		let settled = false;
		let poll = null;
		const finish = (value) => {
			if (settled) return;
			settled = true;
			if (poll) poll.stop();
			if (downloadPollRef.current === poll) downloadPollRef.current = null;
			if (downloadPollResolveRef.current === finish) downloadPollResolveRef.current = null;
			resolve(value);
		};
		downloadPollResolveRef.current = finish;
		poll = createManagedPoll({
			intervalMs: 5000,
			aliveRef: mountedRef,
			maxMs: durationMs,
			onTimeout: () => finish(null),
			run: async () => {
				try {
					const result = await checkDownloads();
					if ((result.installed ?? []).length > 0) {
						finish(result);
						return false;
					}
				} catch {
					// 继续轮询
				}
			}
		});
		downloadPollRef.current = poll;
		if (!mountedRef.current) finish(null);
	});

	/**
	 * 更新（默认：浏览器下载优先 → 落盘自动安装）。
	 *
	 * 1.1.6（复核修复）：返回 `{ ok, message }` 收据 —— 向导弹窗要据此决定「已更新 / 更新失败」，
	 * 之前 `.then()` 返回 undefined，弹窗只能一律显示「已更新」（更新失败也不报错）。
	 */
	const updateOne = (entry) => run(`update:${entry.packageName}`, () => updateBrowser([entry.packageName])).then(async (receipt) => {
		if (!receipt || !Array.isArray(receipt.items) || receipt.items.length === 0) {
			return { ok: false, message: t("shadowUpdateUpdateFailed") };
		}
		const item = receipt.items[0];
		if (item.status === "need-download" && item.url) {
			setFeedback({ severity: "warning", message: `${item.packageName} → ${item.latestVersion}：已触发浏览器下载${item.url.startsWith("magnet:") ? "（P2P 磁力链接，浏览器可能无法直接处理，可用 NDM/比特彗星导入）" : ""}。下载完成后管理器自动安装（${t("dlDir")}：见救援面板）。若浏览器未开始下载，请点击「内置下载」。` });
			triggerBrowserDownload(item.url);
			const result = await pollDownloads();
			if (result !== null) {
				setFeedback({ severity: "success", message: `${item.packageName}: ${t("dlInstalled")} ${result.installed.join(", ")}。重启 profile 后生效。` });
				return { ok: true };
			}
			// 1.1.6（item 4）：120s 没等到落盘 ≠ 失败 —— 转 10 分钟后台监视，装好自动提示 + 刷新。
			setFeedback({ severity: "warning", message: `${item.packageName}: 下载尚未完成，将在后台继续监视（最长 10 分钟）；安装完成后自动提示，也可在救援面板「检查下载目录」手动查看。` });
			watchBackgroundDownload(item.packageName);
			return { ok: true };
		}
		if (item.status === "failed") {
			setFeedback({ severity: "error", message: `${item.packageName}: ${item.message}` });
			return { ok: false, message: `${item.packageName}: ${item.message ?? t("shadowUpdateUpdateFailed")}` };
		}
		if (item.status === "up-to-date") setFeedback({ severity: "success", message: `${item.packageName}: ${t("upToDate")}` });
		else if (item.status === "network-error") setFeedback({ severity: "warning", message: `${item.packageName}: ${item.message}` });
		else if (item.status === "not-found") setFeedback({ severity: "warning", message: `${item.packageName}: ${item.message}` });
		else if (item.status === "not-managed") setFeedback({ severity: "warning", message: `${item.packageName}: ${item.message}` });
		return { ok: true };
	});

	/** 更新（内置下载器兜底）。 */
	const updateOneInternal = (entry) => run(`update:${entry.packageName}`, () => update([entry.packageName])).then((receipt) => {
		if (!receipt || receipt.items.length === 0) return;
		const item = receipt.items[0];
		if (item.status === "updated") setFeedback({ severity: "success", message: `${item.packageName}: ${item.message}` });
		else if (item.status === "failed") setFeedback({ severity: "error", message: `${item.packageName}: ${item.message}` });
		else if (item.status === "network-error") setFeedback({ severity: "warning", message: `${item.packageName}: ${item.message}` });
		else if (item.status === "not-found") setFeedback({ severity: "warning", message: `${item.packageName}: ${item.message}` });
		else if (item.status === "not-managed") setFeedback({ severity: "warning", message: `${item.packageName}: ${item.message}` });
		else if (item.status === "up-to-date") setFeedback({ severity: "success", message: `${item.packageName}: ${t("upToDate")}` });
	});

	// 支持名单覆盖：批量工具条（新需求 7）传勾选的包名；不传 = 全部可更新行（原行为）。
	// 1.1.6（复核修复）：补 `return` —— 之前没有 return，向导弹窗 await 到 undefined 就立刻显示「已更新」，
	// 批量实际还在跑；现在把收据交回去，弹窗按 ok 决定「已更新 / 更新失败」。
	const updateAll = (namesOverride) => {
		const names = Array.isArray(namesOverride) && namesOverride.length > 0 ? namesOverride : updatable.map((entry) => entry.packageName);
		if (names.length === 0) return Promise.resolve({ ok: true });
		return run("update:all", () => update(names)).then((receipt) => {
			if (!receipt || !Array.isArray(receipt.items) || receipt.items.length === 0) {
				return { ok: false, message: t("shadowUpdateUpdateFailed") };
			}
			setSelected(new Set());
			const updated = receipt.items.filter((item) => item.status === "updated").length;
			const failedItems = receipt.items.filter((item) => item.status === "failed");
			const failed = failedItems.map((item) => `${item.packageName}: ${item.message}`).join(" ");
			const skipped = receipt.items.filter((item) => item.status !== "updated" && item.message).map((item) => `${item.packageName}: ${item.message}`).join("；");
			const parts = [];
			if (updated > 0) parts.push(`${updated} 个已更新`);
			if (skipped) parts.push(skipped);
			if (failed) setFeedback({ severity: "error", message: parts.join("；") });
			else setFeedback({ severity: "success", message: parts.join("；") });
			return failed ? { ok: false, message: failed } : { ok: true };
		});
	};

	/**
	 * 1.1.6（item 4）：更新 RPC 超时后的后台监视 —— 每 3s 轮进度，done/failed 即补报 + 刷新（上限 10 分钟）。
	 * 1.2.5（P1-8 / C2）：托管轮询（递归 setTimeout + inFlight + 卸载/可见性清理）；10 分钟到点给明确终态，
	 * 不再静默停表；重复调用复用同一监视，不叠加多个 interval。
	 */
	const watchProgressInBackground = () => {
		if (typeof updateProgress !== "function") return;
		if (backgroundWatchRef.current && !backgroundWatchRef.current.stopped) return;
		const poll = createManagedPoll({
			intervalMs: 3000,
			aliveRef: mountedRef,
			maxMs: 600000,
			onTimeout: () => {
				if (mountedRef.current) setFeedback({ severity: "warning", message: t("backgroundUpdateWatchTimeout") });
			},
			run: async () => {
				let snapshot = null;
				try {
					snapshot = await updateProgress();
				} catch {
					return; // 网络抖动继续轮
				}
				if (!mountedRef.current) return false;
				applyProgressSnapshot(snapshot);
				if (snapshot?.state === "done") {
					setFeedback({ severity: "success", message: snapshot.summary ?? t("backgroundUpdateDone") });
					setRequest((value) => value + 1);
					return false;
				}
				if (snapshot?.state === "failed") {
					setFeedback({ severity: "error", message: snapshot.reason ?? t("backgroundUpdateFailed") });
					setRequest((value) => value + 1);
					return false;
				}
			}
		});
		backgroundWatchRef.current = poll;
		if (!mountedRef.current) poll.stop();
	};

	/**
	 * 1.1.6（item 4）：浏览器下载落盘的后台监视（15s×40 = 10 分钟），装好后自动提示 + 刷新。
	 * 1.2.5（P1-8 / C3）：托管轮询；10 分钟到点给明确终态，重复调用复用同一监视。
	 */
	const watchBackgroundDownload = (label) => {
		if (typeof checkDownloads !== "function") return;
		if (downloadWatchRef.current && !downloadWatchRef.current.stopped) return;
		const poll = createManagedPoll({
			intervalMs: 15000,
			aliveRef: mountedRef,
			maxMs: 600000,
			onTimeout: () => {
				if (mountedRef.current) setFeedback({ severity: "warning", message: `${label}: ${t("backgroundDownloadWatchTimeout")}` });
			},
			run: async () => {
				let result = null;
				try {
					result = await checkDownloads();
				} catch {
					return; // 忽略，下一拍再查
				}
				if (!mountedRef.current) return false;
				if ((result?.installed ?? []).length > 0) {
					setFeedback({ severity: "success", message: `${label}: ${t("dlInstalled")} ${result.installed.join(", ")}。重启 profile 后生效。` });
					setRequest((value) => value + 1);
					return false;
				}
			}
		});
		downloadWatchRef.current = poll;
		if (!mountedRef.current) poll.stop();
	};

	/**
	 * 1.1.6：预演 RPC 能力探测。`typeof modShadowTest === "function"` 恒为真（api 包装永远是函数），
	 * 真遇到没有该 RPC 的旧宿主会抛 `not a function`；由宿主能力位给答案，缺席时退回 typeof 判断（jsdom/测试夹具）。
	 */
	const shadowRpc = typeof modShadowTestSupport === "function" ? modShadowTestSupport() : null;
	const shadowAvailable = shadowRpc !== null
		? shadowRpc.available === true
		: typeof modShadowTest === "function" && typeof modShadowTestStatus === "function";

	/** 组合预演一次最多 20 个包（宿主 remote.js 的参数上限；超了会撞校验、且重试必然再失败）。 */
	const SHADOW_MAX_TARGETS = 20;

	/** 1.1.6：预演并更新所选 —— 打开向导弹窗（先组合预演，通过后一键更新）；RPC 缺席时退回直更。 */
	const openShadowUpdateSelected = () => {
		if (selected.size === 0) return;
		const targets = updatable.filter((entry) => selected.has(entry.packageName));
		if (targets.length === 0) {
			setFeedback({ severity: "warning", message: t("batchShadowStaleSelect") });
			setSelected(new Set());
			return;
		}
		if (targets.length > SHADOW_MAX_TARGETS) {
			setFeedback({ severity: "warning", message: t("batchShadowUpdateLimit").replace("{n}", String(SHADOW_MAX_TARGETS)) });
			return;
		}
		if (!shadowAvailable) {
			setFeedback({ severity: "warning", message: shadowRpc?.reason ?? t("shadowUpdateUnavailable") });
			updateAll(targets.map((entry) => entry.packageName));
			return;
		}
		// 1.1.7：按用户设置的预演策略打开向导（所选子集同样遵循策略）
		setShadowUpdateTarget({ targets, mode: rehearsal });
	};
	/** 1.1.7：批量「预演并更新全部」—— 不再有跳过预演的直更快路径（用户明确要求：先预演后更新）。 */
	const openBatchRehearsal = () => {
		const targets = updatable;
		if (targets.length === 0) return;
		if (!shadowAvailable) {
			// 旧宿主没有预演 RPC：明确告知“已跳过预演”，不假装跑过
			setFeedback({ severity: "warning", message: shadowRpc?.reason ?? t("shadowUpdateUnavailable") });
			updateAll(targets.map((entry) => entry.packageName));
			return;
		}
		let mode = rehearsal;
		// 1.2.5（P2-2 C12）：single 是逐包一场场跑，20+ 个包会变成几十场；批量全量场景直接切 full 并告知。
		if (mode === "single" && targets.length > SHADOW_MAX_TARGETS) {
			mode = "full";
			setFeedback({ severity: "warning", message: t("batchShadowSingleTooMany").replace("{n}", String(SHADOW_MAX_TARGETS)) });
		}
		setShadowUpdateTarget({ targets, mode });
	};
	/** 1.1.7：切换并持久化预演策略；保存失败回滚选择并如实报错。 */
	const changeRehearsal = (mode) => {
		if (mode === rehearsal) return;
		const previous = rehearsal;
		setRehearsal(mode);
		if (typeof setUpdateConfig !== "function") return;
		setUpdateConfig({ rehearsal: mode }).then(
			() => setFeedback({ severity: "success", message: t("updateRehearsalSaved") }),
			(error) => {
				setRehearsal(previous);
				setFeedback({ severity: "error", message: `${t("updateRehearsalSaveFailed")}（${String(error?.message ?? error)}）` });
			}
		);
	};
	useEffect(() => {
		let alive = true;
		if (typeof getUpdateConfig !== "function") return undefined;
		getUpdateConfig().then(
			(config) => {
				const next = config?.rehearsal;
				if (alive && (next === "single" || next === "combined" || next === "full")) setRehearsal(next);
			},
			() => { /* 读不到就保持 combined：预演绝不跳过 */ }
		);
		return () => { alive = false; };
	}, [getUpdateConfig]);
	/** 全选/取消全选可更新行；单行勾选。 */
	const toggleSelectAll = () => setSelected((current) => (current.size === updatable.length ? new Set() : new Set(updatable.map((entry) => entry.packageName))));
	const toggleSelectRow = (packageName) => setSelected((current) => {
		const next = new Set(current);
		if (next.has(packageName)) next.delete(packageName);
		else next.add(packageName);
		return next;
	});

	/** 1.1.6：预演并更新单包 —— 打开向导弹窗（先隔离预演该目标版本，通过后更新）；RPC 缺席时退回直更。 */
	const openShadowUpdateOne = (entry) => {
		if (!shadowAvailable) {
			setFeedback({ severity: "warning", message: shadowRpc?.reason ?? t("shadowUpdateUnavailable") });
			updateOne(entry);
			return;
		}
		setShadowUpdateTarget({ targets: [entry], mode: "single" });
	};

	/** 一键还原：清空管理器写入的所有开关行（界面崩坏后的自救入口）。 */
	const resetAll = () => {
		if (!window.confirm(t("resetConfirm"))) return;
		run("reset", () => resetToggles()).then((snapshot) => {
			if (snapshot) setFeedback({ severity: "success", message: t("resetDone") });
		});
	};

	const saveSources = (sources) => {
		// 1.0.2 审查 S3：非内置权威源会决定版本裁决与安装来源，保存前必须人确认一次；
		// 确认结果以 { confirm: true } 交给 host 复核（host 侧缺 confirm 会直接拒绝）。
		const risky = Array.isArray(sources) && sources.some((s) => s && s.authoritative === true && s.official !== true);
		if (risky && !window.confirm(t("sourcesAuthoritativeConfirm"))) return;
		return run("sources", () => setSources(sources, risky ? { confirm: true } : null)).then((snapshot) => {
			if (!snapshot) return;
			setFeedback({ severity: "success", message: t("sourcesSaved") });
			// host 保存后已在后台并行重检所有源；延迟 400ms 让"已保存"反馈先渲染，再刷新列表。
			// 1.2.5（P3 C9）：定时器纳入托管（卸载清掉），保存失败（snapshot 为空）不再空刷新。
			const timer = setTimeout(() => {
				extraTimersRef.current.delete(timer);
				if (mountedRef.current) refreshAll();
			}, 400);
			extraTimersRef.current.add(timer);
		});
	};

	const toggleSection = (key) => {
		setOpen((current) => {
			const next = new Set(current);
			if (next.has(key)) next.delete(key);
			else next.add(key);
			return next;
		});
	};

	const expandAll = () => setOpen(new Set(NECESSITY_ORDER));
	const collapseAll = () => setOpen(new Set());

	// 1.1.0：管理器自身更新 —— 挂载时读一次状态（只读，不联网）。
	useEffect(() => {
		let alive = true;
		if (typeof selfUpdateStatus !== "function") return undefined;
		selfUpdateStatus().then(
			(data) => {
				if (alive) setSelfUpdate((cur) => ({ ...cur, status: "ready", data }));
			},
			(error) => {
				if (alive) setSelfUpdate((cur) => ({ ...cur, status: "error", message: String(error?.message ?? error) }));
			}
		);
		return () => {
			alive = false;
		};
	}, [selfUpdateStatus]);

	/** 检查自身更新（联网 + 下载校验 + 暂存）或记录决策；失败只影响本卡片，不拖垮列表。 */
	const actSelfUpdate = async (action) => {
		if (action === "prepare" ? typeof selfUpdatePrepare !== "function" : typeof selfUpdateDecide !== "function") return;
		setSelfUpdate((cur) => ({ ...cur, busy: action, message: null }));
		try {
			const data = action === "prepare" ? await selfUpdatePrepare() : await selfUpdateDecide(action);
			setSelfUpdate({ status: "ready", data, busy: null, message: data?.message ?? null });
		} catch (error) {
			setSelfUpdate((cur) => ({ ...cur, busy: null, message: String(error?.message ?? error) }));
		}
	};

	if (state.status === "loading") {
		return <p translate="no" className="notranslate" style={{ color: "var(--dsw-alias-label-tertiary)", fontSize: 13 }}>{t("loading")}</p>;
	}
	if (state.status === "error") {
		return (
			<div role="alert" translate="no" className="notranslate" style={{ display: "flex", gap: 10, alignItems: "center", color: "var(--dsw-alias-state-error-primary)", fontSize: 13 }}>
				<span>{t("error")} <small>{state.message}</small></span>
				<button type="button" onClick={() => setRequest((value) => value + 1)} style={buttonStyle}>{t("retry")}</button>
			</div>
		);
	}

	const snapshot = state.snapshot;

	return (
		<section ref={panelRef} data-panel-layout={narrow ? "narrow" : "wide"} aria-label={t("title")} translate="no" className="notranslate" style={{ width: "100%", maxWidth: embedded ? "none" : 880, display: "flex", flexDirection: "column", gap: 10, color: "var(--dsw-alias-label-primary)" }}>
			<header style={{ display: "flex", flexDirection: "column", gap: 8 }}>
				{embedded ? null : (
				<div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
					<h3 style={{ margin: 0, fontSize: 17, fontWeight: 700 }}><DrydockLogoMark size={18} /> {t("title")}</h3>
					<span style={{
						fontSize: 11,
						fontWeight: 600,
						padding: "2px 9px",
						borderRadius: 999,
						background: "color-mix(in srgb, var(--dsw-alias-state-business-primary, #4f8cff) 14%, transparent)",
						color: "var(--dsw-alias-state-business-primary, #4f8cff)",
						whiteSpace: "nowrap"
					}}>{t("managerBadge")}</span>
					<span style={{ marginLeft: "auto", fontSize: 12, color: "var(--dsw-alias-label-tertiary)" }}>
						{t("profile")}: <code style={{ fontFamily: "var(--ds-font-family-code)" }}>{snapshot.profileName}</code>
					</span>
				</div>
				)}
				{/* 1.1.0：管理器自身更新卡片 —— 有 pending 就出「现在 / 稍后」，桌面形态只给提示 */}
				{selfUpdate.data !== null ? (
					<div data-self-update-banner style={{
						border: "1px solid var(--dsw-alias-border-l2)",
						borderRadius: 8,
						padding: "8px 10px",
						background: "var(--dsw-alias-bg-layer-1)",
						display: "flex",
						gap: 8,
						alignItems: "center",
						flexWrap: "wrap",
						fontSize: 12.5
					}}>
						<span style={{ fontWeight: 600 }}>{t("selfUpdateTitle")}</span>
						<span style={{ color: "var(--dsw-alias-label-secondary)" }}>
							{selfUpdate.data.pending !== null
								? `${selfUpdate.data.pending.currentVersion} → ${selfUpdate.data.pending.targetVersion}（${selfUpdate.data.pending.channel}）`
								: t("selfUpdateUpToDate").replace("{v}", selfUpdate.data.currentVersion)}
						</span>
						{/* 1.2.0（B2）：shadow boot 是正式流程的一步 —— 预演期间正式引擎还没停，必须让人看得懂 */}
						{selfUpdate.data.pending !== null && selfUpdate.data.pending.phase === "shadowing" ? (
							<span data-self-update-shadowing style={{ color: "var(--dsw-alias-state-business-primary, #4f8cff)" }}>{t("selfUpdateShadowing")}</span>
						) : null}
						{/* 1.2.0（B2）：最近一次升级回执（版本 / 停机 / 回滚点 / 预演）；旧宿主没有该字段 → 不渲染。
						    同时把关键数值挂成 data-* 属性：文案走 i18n，机器断言（test-render）用属性，不靠翻译文本。 */}
						{selfUpdate.data.receipt ? (
							<span
								data-self-update-receipt
								data-from={typeof selfUpdate.data.receipt.from === "string" ? selfUpdate.data.receipt.from : ""}
								data-to={typeof selfUpdate.data.receipt.to === "string" ? selfUpdate.data.receipt.to : ""}
								data-downtime-ms={typeof selfUpdate.data.receipt.downtimeMs === "number" ? String(selfUpdate.data.receipt.downtimeMs) : ""}
								style={{ color: "var(--dsw-alias-label-tertiary)" }}
							>{selfUpdateReceiptText(selfUpdate.data.receipt, t)}</span>
						) : null}
						{selfUpdate.data.pending !== null && selfUpdate.data.pending.phase === "running" ? (
							<span style={{ color: "var(--dsw-alias-label-secondary)" }}>{t("selfUpdateRunning")}</span>
						) : selfUpdate.data.pending !== null ? (
							selfUpdate.data.canApply ? (
								<>
									<button type="button" data-open-self-update-dialog onClick={() => setSelfUpdateDialog(true)} disabled={selfUpdate.busy !== null || snapshot.policy?.capabilities.selfUpdate.allow === false}
										style={{ ...buttonStyle, fontWeight: 600, background: "var(--dsw-alias-state-business-primary, #4f8cff)", borderColor: "var(--dsw-alias-state-business-primary, #4f8cff)", color: "#fff" }}>
										{t("selfUpdateRunDialog")}
									</button>
									<button type="button" onClick={() => actSelfUpdate("later")} disabled={selfUpdate.busy !== null} style={buttonStyle}>
										{t("selfUpdateLater")}
									</button>
								</>
							) : (
								<span style={{ color: "var(--dsw-alias-label-tertiary)" }}>{t("selfUpdateDesktopOnly")}</span>
							)
						) : (
							<>
								<button type="button" onClick={() => actSelfUpdate("prepare")} disabled={selfUpdate.busy !== null} style={buttonStyle}>
									{selfUpdate.busy === "prepare" ? t("selfUpdateChecking") : t("selfUpdateCheck")}
								</button>
								{typeof selfUpdateTest === "function" ? (
									<button type="button" data-open-self-update-dialog onClick={() => setSelfUpdateDialog(true)} disabled={snapshot.policy?.capabilities.selfUpdate.allow === false} style={buttonStyle} title={t("selfUpdateDialogIntro")}>
										{t("selfUpdatePretest")}
									</button>
								) : null}
							</>
						)}
						{selfUpdate.message !== null ? <span style={{ color: "var(--dsw-alias-label-secondary)" }}>{selfUpdate.message}</span> : null}
					</div>
				) : null}
				{/* 1.3.0 打磨：工具区分层 —— 搜索行（搜索 + 次级动作 + 加插件 + 刷新）→ 加插件展开区 → 更新条。
				    重置开关等低频维护动作挪到「维护」页签，日常区只留高频操作。 */}
				<div data-plugin-toolbar style={{ display: "flex", flexDirection: "column", gap: 8 }}>
					<div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
					<label style={{ flex: "1 1 210px", position: "relative", display: "inline-flex", alignItems: "center", minWidth: 200 }}>
						<span style={{ position: "absolute", width: 1, height: 1, padding: 0, margin: -1, overflow: "hidden", clip: "rect(0 0 0 0)", whiteSpace: "nowrap", border: 0 }}>{t("search")}</span>
						<input
							type="search"
							value={query}
							placeholder={t("search")}
							onChange={(event) => setQuery(event.currentTarget.value)}
							style={{
								boxSizing: "border-box",
								width: "100%",
								height: 32,
								border: "1px solid var(--dsw-alias-border-l2)",
								background: "var(--dsw-alias-bg-layer-1)",
								color: "var(--dsw-alias-label-primary)",
								borderRadius: 8,
								padding: "0 12px",
								fontSize: 13,
								font: "inherit"
							}}
						/>
					</label>
					{embedded ? null : (
						<>
						<button type="button" onClick={() => setShowMarket((v) => !v)} disabled={busy !== null}
							style={{ ...buttonStyle, color: "var(--dsw-alias-state-business-primary, #4f8cff)", borderColor: "var(--dsw-alias-state-business-primary, #4f8cff)", fontWeight: showMarket ? 600 : 400 }}>
							{t("market")}
						</button>
						<button type="button" onClick={() => setShowRescue((v) => !v)} disabled={busy !== null}
							style={{ ...buttonStyle, color: "var(--dsw-alias-state-error-primary)", borderColor: "var(--dsw-alias-state-error-primary)", fontWeight: showRescue ? 600 : 400 }}>
							{t("rescue")}
						</button>
						<button type="button" onClick={() => setShowSources((v) => !v)} style={{ ...buttonStyle, fontWeight: showSources ? 600 : 400 }}>
							{t("sources")}
						</button>
						<button type="button" onClick={() => setShowScenarios((v) => !v)} disabled={busy !== null}
							style={{ ...buttonStyle, fontWeight: showScenarios ? 600 : 400 }}>
							{t("scenarios")}
						</button>
						<button type="button" onClick={() => setShowHistory((v) => !v)} disabled={busy !== null}
							style={{ ...buttonStyle, fontWeight: showHistory ? 600 : 400 }}>
							{t("history")}
						</button>
						</>
					)}
					{/* 2026-12-10 体检：重置开关与刷新是一组，包一个不换行的容器，
					    否则窄屏换行时「↻」会被甩到下一行独自占一行。 */}
					<div style={{ display: "inline-flex", alignItems: "center", gap: 6, flex: "none", marginLeft: "auto" }}>
						{/* 1.3.0 打磨：嵌入 0.3 接管页时，重置开关归「维护」页签；页头这一行只留刷新 */}
						{embedded ? null : (
							<button type="button" onClick={resetAll} disabled={busy !== null}
								style={{ ...buttonStyle, color: "var(--dsw-alias-state-error-primary)", borderColor: "var(--dsw-alias-state-error-primary)" }}>
								{t("resetToggles")}
							</button>
						)}
						<button type="button" aria-label={t("refresh")} title={t("refresh")} onClick={refreshAll} disabled={busy !== null} style={{ ...buttonStyle, width: 32, height: 32, display: "grid", placeItems: "center" }}>
							{busy === "refresh" ? "…" : "↻"}
						</button>
					</div>
					</div>
					{/* 更新才出现独立的「更新条」：左 = 可更新数 + 预演并更新全部 + 预演策略；右 = 全选 / 仅看可更新 */}
					{updatable.length > 0 ? (
						<div data-update-bar style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", padding: "7px 10px", border: "1px solid var(--dsw-alias-border-l2)", borderRadius: 8, background: "var(--dsw-alias-bg-layer-2)" }}>
							<span style={{ fontSize: 12, fontWeight: 600, color: "var(--dsw-alias-state-warning-primary, #f59e0b)", whiteSpace: "nowrap" }}>
								{t("updateBarCount").replace("{n}", String(updatable.length))}
							</span>
							{/* 1.1.7：批量更新必须“先预演后更新”（用户明确要求）——不再有直更快路径 */}
							<button type="button" data-batch-rehearse onClick={openBatchRehearsal} disabled={busy !== null}
								title={t("batchUpdateAllHint")}
								style={{ ...buttonStyle, background: "var(--dsw-alias-state-business-primary, #4f8cff)", borderColor: "var(--dsw-alias-state-business-primary, #4f8cff)", color: "#fff", fontWeight: 600 }}>
								{t("batchUpdateAll")} ({updatable.length})
							</button>
							{/* 1.1.7：更新前预演策略 —— 嵌入 0.3 接管页时已挪到「维护 → 管理器配置」（不再常驻顶部）；
							    非嵌入（旧版单页形态/渲染测试）仍留在更新条，行为不变 */}
							{embedded ? null : (
								<label data-rehearsal-policy title={t("updateRehearsalHint")} style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11.5, color: "var(--dsw-alias-label-tertiary)", whiteSpace: "nowrap" }}>
									{t("updateRehearsalLabel")}
									<select value={rehearsal} onChange={(event) => changeRehearsal(event.currentTarget.value)} disabled={busy !== null}
										aria-label={t("updateRehearsalLabel")}
										style={{ fontSize: 11.5, borderRadius: 6, border: "1px solid var(--dsw-alias-border-l2)", background: "var(--dsw-alias-bg-layer-1)", color: "var(--dsw-alias-label-primary)", padding: "3px 4px", cursor: "pointer" }}>
										<option value="single">{t("updateRehearsalSingle")}</option>
										<option value="combined">{t("updateRehearsalCombined")}</option>
										<option value="full">{t("updateRehearsalFull")}</option>
									</select>
								</label>
							)}
							<span style={{ flex: "1 1 auto" }} />
							{/* 1.1.6（新需求 7）：360 式批量 —— 全选/取消全选可更新行（勾选后出批量工具条） */}
							<button type="button" onClick={toggleSelectAll} disabled={busy !== null}
								style={{ ...buttonStyle, fontWeight: selected.size === updatable.length && selected.size > 0 ? 600 : 400 }}>
								{selected.size === updatable.length && selected.size > 0 ? t("deselectAll") : t("selectAllUpdatable")}
							</button>
							{embedded ? (
								<button type="button" onClick={() => setOnlyUpdatableSelf((v) => !v)}
									style={{ ...buttonStyle, fontWeight: onlyUpdatable || onlyUpdatableSelf ? 600 : 400 }}>
									{t("onlyUpdatable")} ({updatable.length})
								</button>
							) : null}
						</div>
					) : null}
				</div>
			</header>

			{/* 事务化卸载流程（行内「卸载」按钮触发：影响预览 → 确认 → 执行 → 报告） */}
			{uninstallTarget !== null ? (
				<UninstallFlow
					packageName={uninstallTarget}
					preview={uninstallPreview}
					uninstall={uninstallPackages}
					rehearse={modUninstallRehearse}
					rehearseStatus={modUninstallRehearseStatus}
					t={t}
					onDone={(changed) => {
						setUninstallTarget(null);
						if (changed) setRequest((value) => value + 1);
					}}
				/>
			) : null}

			{/* 更新源面板 */}
			{showSources ? <SourcesPanel sources={snapshot.sources} save={saveSources} busy={busy !== null} t={t} /> : null}

			{/* 1.2.5（P2-10 C6）：稳定 key（不再随预置关键词 n 重挂载）；预置关键词由 MarketPanel 内部 effect 同步，entries 空值用模块常量稳定引用 */}
			{showMarket ? <MarketPanel key="market" initialQuery={marketSeed.q} marketSearch={marketSearch} marketInstall={marketInstall} marketRehearse={marketRehearse} marketRehearseStatus={marketRehearseStatus} marketCommitInstall={marketCommitInstall} marketRehearseSupport={marketRehearseSupport} restartHarness={restartHarness} busy={busy !== null} t={t} entries={state.status === "ready" ? state.snapshot.entries : EMPTY_ENTRIES} /> : null}

			{/* 场景方案（保存/应用插件组合，切换前预览） */}
			{showScenarios ? <ScenarioPanel
				scenarioList={scenarioList}
				scenarioSave={scenarioSave}
				scenarioUpdate={scenarioUpdate}
				scenarioDelete={scenarioDelete}
				scenarioApply={scenarioApply}
				onSnapshot={(snapshot) => setState({ status: "ready", snapshot })}
				t={t}
			/> : null}

			{/* 操作历史（最近 20 次操作 + 一键撤销） */}
			{showHistory ? <HistoryPanel operationHistory={operationHistory} undoOperation={undoOperation} onSnapshot={(snapshot) => setState({ status: "ready", snapshot })} t={t} /> : null}

			{/* 救援面板 */}
			{showRescue ? <RescuePanel
				diagnose={diagnose}
				quarantine={quarantine}
				repairHarness={repairHarness}
				restartHarness={restartHarness}
				uninstallPackages={uninstallPackages}
				uninstallPreview={uninstallPreview}
				modUninstallRehearse={modUninstallRehearse}
				modUninstallRehearseStatus={modUninstallRehearseStatus}
				getRescueConfig={getRescueConfig}
				setRescueConfig={setRescueConfig}
				getDownloadConfig={getDownloadConfig}
				checkDownloads={checkDownloads}
				verifyProfile={verifyProfile}
				fixProfile={fixProfile}
				// v0.8：所有用户安装包（含 file: vendor tgz）都支持事务化卸载
				managed={snapshot.entries.filter((entry) => entry.origin === "user")}
				hostForm={hostForm}
				capabilities={snapshot.policy?.capabilities ?? null}
				t={t}
			/> : null}

			{/* 来源筛选：架构自带 vs 用户/agent 安装 */}
			<div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
				<span style={{ fontSize: 12, color: "var(--dsw-alias-label-tertiary)", fontWeight: 600 }}>{t("originLegend")}:</span>
				<button type="button" onClick={() => setOriginFilter("all")}
					style={{ ...chipStyle, ...(originFilter === "all" ? chipOnStyle : null) }}>
					{t("originAll")} ({originCounts.all})
				</button>
				<button type="button" onClick={() => setOriginFilter("builtin")}
					style={{ ...chipStyle, ...(originFilter === "builtin" ? chipOnStyle : null) }}>
					{t("originBuiltin")} ({originCounts.builtin})
				</button>
				<button type="button" onClick={() => setOriginFilter("user")}
					style={{ ...chipStyle, ...(originFilter === "user" ? chipOnStyle : null) }}>
					{t("originUser")} ({originCounts.user})
				</button>
			</div>

			{snapshot.entries.length === 0 ? <p style={{ color: "var(--dsw-alias-label-tertiary)", fontSize: 13 }}>{t("empty")}</p> : null}
			{snapshot.entries.length > 0 && sections.length === 0 ? <p style={{ color: "var(--dsw-alias-label-tertiary)", fontSize: 13 }}>{t("emptySearch")}</p> : null}

			{feedback ? (
				<p role={feedback.severity === "error" ? "alert" : "status"} style={{
					margin: 0,
					fontSize: 12,
					lineHeight: "18px",
					padding: "6px 10px",
					borderRadius: 6,
					background: feedback.severity === "error"
						? "color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent)"
						: feedback.severity === "warning"
							? "color-mix(in srgb, var(--dsw-alias-state-warning-primary, #f59e0b) 12%, transparent)"
							: "color-mix(in srgb, var(--dsw-alias-state-success-primary, #22c55e) 12%, transparent)",
					color: feedback.severity === "error"
						? "var(--dsw-alias-state-error-primary)"
						: feedback.severity === "warning"
							? "var(--dsw-alias-state-warning-primary, #f59e0b)"
							: "var(--dsw-alias-state-success-primary, #22c55e)"
				}}>
					{feedback.message}
				</p>
			) : null}

			{/* 1.1.6（item 2）：更新进度块 —— 跑批期间 1.5s 轮询，逐包状态一目了然。
			    结果留在页面上，只有用户点 ✕ 才收起（不再定时自动隐藏）。 */}
			{progress !== null && progress.state !== "idle" ? (
				<div data-update-progress style={{ margin: "6px 0", padding: "8px 10px", border: "1px solid var(--dsw-alias-border-l2)", borderRadius: 8, background: "var(--dsw-alias-bg-layer-2)" }}>
					<div style={{ display: "flex", alignItems: "flex-start", gap: 8 }}>
						<p style={{ margin: 0, flex: 1, fontSize: 12, fontWeight: 600, color: progress.state === "failed" ? "var(--dsw-alias-state-error-primary)" : progress.state === "done" ? "var(--dsw-alias-state-success-primary, #22c55e)" : "var(--dsw-alias-label-primary)" }}>
							{progress.state === "running"
								? `⏳ ${t("progressRunning")} ${progress.done ?? 0}/${progress.total ?? 0}${progress.current ? ` · ${progress.current}` : ""}`
								: progress.state === "done"
									? `✅ ${progress.summary ?? t("progressDone")}`
									: `❌ ${progress.reason ?? t("progressFailed")}`}
						</p>
						<button type="button" data-progress-dismiss onClick={dismissProgress}
							aria-label={t("progressDismiss")} title={t("progressDismiss")}
							style={{ ...buttonStyle, flex: "0 0 auto", padding: "2px 7px", fontSize: 11, lineHeight: 1.4 }}>
							✕
						</button>
					</div>
					{(progress.items ?? []).length > 0 ? (
						<ul style={{ margin: "6px 0 0", padding: 0, listStyle: "none", display: "flex", flexDirection: "column", gap: 2, maxHeight: 132, overflowY: "auto" }}>
							{progress.items.map((item) => (
								<li key={item.packageName} style={{ fontSize: 11.5, color: "var(--dsw-alias-label-secondary)" }}>
									{item.packageName} — {item.status ?? "?"}{item.message ? `：${item.message}` : ""}
								</li>
							))}
						</ul>
					) : null}
				</div>
			) : null}

			{/* 1.1.6：批量工具条 —— 勾选后「预演并更新所选」（组合预演通过才真正更新） */}
			{selected.size > 0 ? (
				<div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", margin: "6px 0", padding: "7px 10px", border: "1px solid var(--dsw-alias-border-l2)", borderRadius: 8, background: "var(--dsw-alias-bg-layer-2)" }}>
					<span style={{ fontSize: 12, fontWeight: 600 }}>{t("batchSelected")} {selected.size}</span>
					<button type="button" onClick={openShadowUpdateSelected} disabled={busy !== null} title={t("batchShadowUpdateHint")}
						style={{ ...buttonStyle, background: "var(--dsw-alias-state-business-primary, #4f8cff)", borderColor: "var(--dsw-alias-state-business-primary, #4f8cff)", color: "#fff", fontWeight: 600 }}>
						{t("batchShadowUpdate")}
					</button>
					<button type="button" onClick={() => setSelected(new Set())} style={{ ...buttonStyle, fontSize: 11 }}>
						{t("batchCancel")}
					</button>
				</div>
			) : null}

			{/* 1.3.2（用户 2026-12-31）：mod 卡片 —— 同一插件（packageName）的多个子包/条目聚合成一张卡片。
			    卡片表层只留关键信息 + 状态点 + 启停开关 + 「展开详情」；折叠菜单（向下展开、位于卡片下方）聚合：
			    摘要 / 子包包名（每条带启停、预演更新、配置入口、市场详情、受保护标记）/ 自选更新源 / 仓库跳转 / 卸载。
			    手风琴：同一时刻最多一张卡展开；点另一张卡或开始任何 mod 操作/刷新/筛选/切分区都会自动收起。 */}
			{sections.length > 1 ? (
				<div style={{ display: "flex", gap: 6, justifyContent: "flex-end", fontSize: 12 }}>
					<button type="button" onClick={expandAll} style={linkButtonStyle}>{t("expandAll")}</button>
					<button type="button" onClick={collapseAll} style={linkButtonStyle}>{t("collapseAll")}</button>
				</div>
			) : null}

			<div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
				{sections.map((section) => {
					const meta = NECESSITY_META[section.key];
					const enabledCount = section.entries.filter((entry) => entry.enabled).length;
					const sectionUpdatable = section.entries.filter((entry) => entry.needsUpdate === true && entry.managed).length;
					const isOpen = searching || open.has(section.key);
					// A4：窗口基于**聚合后的卡片**；余量决定是否出「显示更多」按钮 / IO 哨兵。
					const visibleLimit = revealed[section.key] ?? VISIBLE_ROWS_INITIAL;
					const visibleCards = section.cards.slice(0, visibleLimit);
					const remainingRows = section.cards.length - visibleCards.length;
					return (
						<section key={section.key} data-mod-section={section.key} style={{
							border: "1px solid var(--dsw-alias-border-l2)",
							background: "var(--dsw-alias-bg-layer-3)",
							borderRadius: 10,
							overflow: "hidden"
						}}>
							<header data-mod-section-header={section.key} style={{ display: "flex", alignItems: "center", gap: 8, padding: "9px 12px", cursor: "pointer", userSelect: "none" }} onClick={() => { toggleSection(section.key); collapseCardMenu(); }}>
								<span aria-hidden="true" style={{
									width: 10,
									height: 10,
									borderRadius: "50%",
									background: meta.color,
									flex: "none",
									transition: "opacity 120ms ease",
									opacity: isOpen ? 1 : 0.55
								}} />
								<span style={{ fontSize: 13.5, fontWeight: 700, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{t(meta.key)}</span>
								<span data-mod-section-count={section.key} style={{ fontSize: 12, color: "var(--dsw-alias-label-tertiary)", flex: "none" }}>
									{enabledCount}/{section.entries.length}
								</span>
								{sectionUpdatable > 0 ? (
									<span style={{
										fontSize: 11,
										padding: "1px 7px",
										borderRadius: 999,
										background: "color-mix(in srgb, var(--dsw-alias-state-warning-primary, #f59e0b) 16%, transparent)",
										color: "var(--dsw-alias-state-warning-primary, #f59e0b)",
										fontWeight: 600
									}}>
										{t("updateAvailable")} {sectionUpdatable}
									</span>
								) : null}
								<span style={{ marginLeft: "auto", fontSize: 12, color: "var(--dsw-alias-label-tertiary)" }}>
									{isOpen ? "▾" : "▸"}
								</span>
							</header>
							{isOpen ? (
								<ul style={{ listStyle: "none", margin: 0, padding: "0 8px 8px", display: "flex", flexDirection: "column", gap: 6 }}>
									{visibleCards.map((card) => {
										const entry = card.primary;
										const status = card.status;
										const statusMeta = STATUS_META[status];
										const entrySection = sectionKeyOfEntry(entry);
										const isManager = entry.packageName === MANAGER_PACKAGE_NAME
											|| entry.moduleName === MANAGER_PACKAGE_NAME
											|| entry.configId === MANAGER_CONFIG_ID;
										const running = busy === `entry:${entry.entryId}` || busy === `update:${entry.packageName}`;
										const updating = busy === `update:${entry.packageName}` || busy === "update:all";
										const canUpdate = entry.needsUpdate === true && entry.managed && !updating;
										const menuOpen = openCards[card.key] === true;
										const summaryExpanded = expandedSummaries[card.key] === true;
										// 只有完整摘要比**同一界面语言**的短简介更丰富时才需要展开按钮；
										// 短摘要 / 内置简介 / 旧宿主不显示无效死按钮（不能拿英文 summary 与中文短简介比较）。
										const summaryHasMore = card.summary !== "" && card.summary !== card.summaryShort;
										const repoLink = repositoryLinkForCard(card);
										// 卸载按钮：原 rescueUninstall 仅 entry.origin==="user" 显示；卡片聚合后只要主条目是用户来源、或组内有用户条目就允许从折叠菜单发起（以 packageName 为卸载目标）。
										const canUninstallCard = entry.origin === "user" || card.entries.some((item) => item.origin === "user");
										const menuId = `mod-card-menu-${card.key.replace(/[^A-Za-z0-9_-]/g, "_")}`;
										const summaryTextId = `mod-card-summary-text-${card.key.replace(/[^A-Za-z0-9_-]/g, "_")}`;
										return (
											<li key={card.key} data-mod-card={card.key} data-mod-card-section={entrySection} data-mod-card-count={card.total} data-mod-card-open={menuOpen ? "true" : "false"} style={{
												display: "block",
												padding: "9px 12px",
												border: "1px solid var(--dsw-alias-border-l2)",
												background: "var(--dsw-alias-bg-layer-1)",
												borderRadius: 10,
												minWidth: 0
											}}>
											<div data-mod-card-head style={{ ...layout.row, flexWrap: "wrap" }}>
												{/* 360 式批量勾选：仅 managed && needsUpdate 的 entry 原有勾选框，按 packageName 集合；卡片聚合后留在表层（用主条目）。 */}
												{entry.managed && entry.needsUpdate === true ? (
													<input
														data-mod-card-select={card.key}
														type="checkbox"
														checked={selected.has(entry.packageName)}
														disabled={busy !== null}
														aria-label={`${entry.configId}: 勾选以批量更新/组合预演`}
														title="勾选后可用上方批量工具条一键更新或组合预演"
														onChange={() => toggleSelectRow(entry.packageName)}
														style={{ flex: "none", width: 14, height: 14, accentColor: "var(--dsw-alias-state-business-primary, #4f8cff)", cursor: "pointer" }}
													/>
												) : null}
												<span data-mod-card-status={status} title={entry.error ?? undefined} style={{ ...layout.status, color: statusMeta.color }}>
													<i style={{ width: 9, height: 9, borderRadius: "50%", background: statusMeta.color, display: "inline-block", flex: "none" }} />
													{t(statusMeta.key)}
												</span>
												<div style={layout.main}>
													<div style={layout.nameRow}>
														<strong style={{ fontSize: 13, fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{entry.configId}</strong>
														{card.total > 1 ? (
															<span data-mod-card-member-count={card.total} style={{ flex: "none", fontSize: 11, color: "var(--dsw-alias-label-tertiary)", whiteSpace: "nowrap" }}>
																{t("modCardChildren").replace("{n}", String(card.total))}
															</span>
														) : null}
														{isManager ? (
															<span title={t("managerBadge")} style={{
																flex: "none",
																fontSize: 11,
																fontWeight: 600,
																padding: "1px 8px",
																borderRadius: 999,
																background: "color-mix(in srgb, var(--dsw-alias-state-business-primary, #4f8cff) 14%, transparent)",
																color: "var(--dsw-alias-state-business-primary, #4f8cff)",
																whiteSpace: "nowrap"
															}}>{t("managerBadge")}</span>
														) : null}
														{card.entries.some((item) => isRecommendedEntry(item)) ? (
															<span title={t("recommendedTagHint")} style={{
																flex: "none",
																fontSize: 11,
																fontWeight: 600,
																padding: "1px 8px",
																borderRadius: 999,
																background: "color-mix(in srgb, var(--dsw-alias-state-success-primary, #22c55e) 14%, transparent)",
																color: "var(--dsw-alias-state-success-primary, #22c55e)",
																whiteSpace: "nowrap"
															}}>{t("recommendedTag")}</span>
														) : null}
														<code data-mod-card-package={card.key} style={{ color: "var(--dsw-alias-label-tertiary)", fontSize: 11, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", fontFamily: "var(--ds-font-family-code)" }}>{card.key}</code>
														{entry.needsUpdate === true && entry.managed === true && card.updatableCount > 0 ? (
															<span data-mod-card-updatable={card.updatableCount} style={{ flex: "none", fontSize: 11, fontWeight: 600, color: "var(--dsw-alias-state-warning-primary, #f59e0b)", whiteSpace: "nowrap" }}>
																{t("modCardUpdateBadge").replace("{n}", String(card.updatableCount))}
															</span>
														) : null}
													</div>
													<p data-mod-card-version style={{ margin: "2px 0 0", color: "var(--dsw-alias-label-tertiary)", fontSize: 11, fontFamily: "var(--ds-font-family-code)" }}>
														{entry.installedVersion ?? "?"}{entry.latestVersion ? ` → ${entry.latestVersion}` : ""}{entry.updateSource ? ` (${entry.updateSource})` : ""}{versionHint(t, entry)}
													</p>
												</div>
												{entry.needsUpdate === true && !entry.managed ? (
													<span title={entry.moduleName} style={{ flex: "none", fontSize: 11, color: "var(--dsw-alias-label-tertiary)" }}>{t("notManaged")}</span>
												) : null}
												{/* 右列（表层）：状态徽章 + 启停开关 + 「展开详情」按钮 */}
												<div data-mod-card-side style={{ ...layout.side, flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
													<div style={layout.badges}>
														{entry.origin === "user" ? (
															<span title={t("originUserHint")} style={{
																flex: "none",
																fontSize: 11,
																padding: "2px 8px",
																borderRadius: 999,
																border: "1px solid var(--dsw-alias-state-business-primary, #4f8cff)",
																color: "var(--dsw-alias-state-business-primary, #4f8cff)",
																whiteSpace: "nowrap"
															}}>
																{t("originUser")}
															</span>
														) : null}
														<span style={{
															flex: "none",
															fontSize: 11,
															fontWeight: 600,
															padding: "2px 8px",
															borderRadius: 999,
															border: `1px solid ${NECESSITY_META[entrySection]?.color ?? COLORS.yellow}`,
															color: NECESSITY_META[entrySection]?.color ?? COLORS.yellow
														}}>
															{t(entrySection === "core" ? "badgeCore" : entrySection === "builtin" ? "badgeBuiltin" : "badgeUser")}
														</span>
														{card.sections.length > 1 ? (
															<span data-mod-card-merged-sections={card.sections.join(",")} title={t("modCardMergedHint")} style={{ flex: "none", fontSize: 11, padding: "2px 8px", borderRadius: 999, border: "1px dashed var(--dsw-alias-border-l2)", color: "var(--dsw-alias-label-tertiary)", whiteSpace: "nowrap" }}>
																{t("modCardMerged")}
															</span>
														) : null}
														{entry.protected ? (
															<span title={entry.protectionReason} style={{ flex: "none", fontSize: 12, opacity: 0.75, cursor: "help" }}>🔒</span>
														) : null}
														<label
															title={entry.protected ? entry.protectionReason : `${entry.configId}: ${entry.enabled ? t("disableEntry") : t("enableEntry")}`}
															style={{
																flex: "none",
																display: "inline-flex",
																alignItems: "center",
																cursor: entry.protected || running ? "not-allowed" : "pointer",
																opacity: entry.protected ? 0.55 : 1
															}}
														>
															<input
																type="checkbox"
																checked={entry.enabled}
																disabled={entry.protected || running}
																aria-label={`${entry.configId}: ${entry.enabled ? t("disableEntry") : t("enableEntry")}`}
																onChange={() => { collapseCardMenu(); toggle(entry); }}
																style={{ position: "absolute", opacity: 0, pointerEvents: "none" }}
															/>
															<span aria-hidden="true" style={{
																position: "relative",
																width: 36,
																height: 20,
																borderRadius: 999,
																background: entry.enabled ? "var(--dsw-alias-state-business-primary, #4f8cff)" : "var(--dsw-alias-border-l2)",
																transition: "background 120ms ease"
															}}>
																<i style={{
																	position: "absolute",
																	top: 2,
																	left: entry.enabled ? 18 : 2,
																	width: 16,
																	height: 16,
																	borderRadius: "50%",
																	background: "#fff",
																	transition: "left 120ms ease"
																}} />
															</span>
															{running ? <span style={{ marginLeft: 6, fontSize: 12, color: "var(--dsw-alias-label-tertiary)" }}>…</span> : null}
														</label>
													</div>
													<button type="button" data-mod-card-toggle={card.key}
														aria-expanded={menuOpen}
														aria-controls={menuOpen ? menuId : undefined}
														onClick={() => toggleCardMenu(card.key)}
														title={t("modCardToggleHint")}
														style={{ ...buttonStyle, flex: "none", fontSize: 11.5, fontWeight: 600, whiteSpace: "nowrap", color: menuOpen ? "var(--dsw-alias-state-business-primary, #4f8cff)" : "var(--dsw-alias-label-primary)", borderColor: menuOpen ? "var(--dsw-alias-state-business-primary, #4f8cff)" : "var(--dsw-alias-border-l2)" }}>
														{menuOpen ? `${t("modCardCollapse")} ▴` : `${t("modCardExpand")} ▾`}
													</button>
												</div>
											</div>
											{menuOpen ? (
												<div id={menuId} data-mod-card-menu={card.key} style={{ marginTop: 9, borderTop: "1px solid var(--dsw-alias-border-l2)", paddingTop: 9, display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}>
													{/* 摘要 */}
													<div data-mod-card-summary={card.key} data-mod-card-summary-expanded={summaryExpanded ? "true" : "false"} style={{ fontSize: 12, lineHeight: "18px", color: "var(--dsw-alias-label-secondary)", minWidth: 0 }}>
														<div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 2, flexWrap: "wrap" }}>
															<span style={{ color: "var(--dsw-alias-label-primary)", fontWeight: 600 }}>{t("modCardSummary")}</span>
															{summaryHasMore ? (
																<button type="button" data-mod-card-summary-toggle={card.key}
																	aria-expanded={summaryExpanded}
																	aria-controls={summaryTextId}
																	onClick={() => toggleSummaryExpanded(card.key)}
																	title={summaryExpanded ? t("modCardSummaryCollapseHint") : t("modCardSummaryExpandHint")}
																	style={{ ...buttonStyle, flex: "none", fontSize: 11, fontWeight: 600, padding: "1px 7px", whiteSpace: "nowrap" }}>
																	{summaryExpanded ? `${t("modCardSummaryCollapse")} ▴` : `${t("modCardSummaryExpand")} ▾`}
																</button>
															) : null}
														</div>
														<div id={summaryTextId} data-mod-card-summary-text={card.key} style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", maxHeight: summaryExpanded ? "none" : "54px", overflow: summaryExpanded ? "visible" : "hidden" }}>
															{card.summary !== "" ? card.summary : t("modCardNoSummary")}
														</div>
													</div>
													{/* 子包包名：列出每个子条目 moduleName / configId + 版本 / 状态 + 该子条目的全部操作 */}
													<ul data-mod-card-subpackages={card.key} style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 6 }}>
														<span style={{ fontSize: 12, fontWeight: 600, color: "var(--dsw-alias-label-primary)" }}>{t("modCardSubpackages").replace("{n}", String(card.total))}</span>
														{card.entries.map((member) => {
															const memberStatus = entryStatusOf(member);
															const memberStatusMeta = STATUS_META[memberStatus];
															const memberSection = sectionKeyOfEntry(member);
															const memberRunning = busy === `entry:${member.entryId}` || busy === `update:${member.packageName}`;
															const memberUpdating = busy === `update:${member.packageName}` || busy === "update:all";
															const memberCanUpdate = member.needsUpdate === true && member.managed && !memberUpdating;
															const memberSurfaces = canRenderSurfaces ? surfacesFor.get(member.entryId) : undefined;
															const memberRowSurface = memberSurfaces?.rows?.[0];
															const memberBundleSurface = memberSurfaces?.bundles?.[0];
															const memberRowKey = memberRowSurface ? `row:${memberRowSurface.key}` : null;
															const memberBundleKey = memberBundleSurface ? `bundle:${memberBundleSurface.key}` : null;
															const memberPanelOpen = openConfig !== null && (openConfig === memberRowKey || openConfig === memberBundleKey);
															return (
																<li key={member.entryId} data-entry-row="1" data-mod-subpackage={member.entryId} data-mod-subpackage-name={member.moduleName ?? member.configId} data-mod-subpackage-package={member.packageName ?? ""} style={{ border: "1px solid var(--dsw-alias-border-l2)", borderRadius: 8, background: "var(--dsw-alias-bg-layer-2)", padding: "7px 9px", minWidth: 0 }}>
																	<div data-entry-row-flex style={{ ...layout.row, flexWrap: "wrap", rowGap: 6 }}>
																		{/* 仅可更新过滤后主包可能不在可见成员里（primary 仍是 canonical 主包）→ 唯一成员也要给勾选框 */}
																		{member.managed && member.needsUpdate === true && (card.total > 1 || member.entryId !== entry.entryId) ? (
																			<input
																				type="checkbox"
																				checked={selected.has(member.packageName)}
																				disabled={busy !== null}
																				aria-label={`${member.configId}: 勾选以批量更新/组合预演`}
																				onChange={() => toggleSelectRow(member.packageName)}
																				style={{ flex: "none", width: 14, height: 14, accentColor: "var(--dsw-alias-state-business-primary, #4f8cff)", cursor: "pointer" }}
																			/>
																		) : null}
																		<span title={member.error ?? undefined} style={{ ...layout.status, color: memberStatusMeta.color }}>
																			<i style={{ width: 9, height: 9, borderRadius: "50%", background: memberStatusMeta.color, display: "inline-block", flex: "none" }} />
																			{t(memberStatusMeta.key)}
																		</span>
																		<div style={layout.main}>
																			<div style={layout.nameRow}>
																				<strong style={{ fontSize: 12.5, fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{member.configId}</strong>
																				<code data-mod-subpackage-module={member.entryId} style={{ color: "var(--dsw-alias-label-tertiary)", fontSize: 11, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", fontFamily: "var(--ds-font-family-code)" }}>{member.moduleName}</code>
																				{member.archived ? (
																					<span title={member.protectionReason} style={{ flex: "none", fontSize: 11, padding: "1px 7px", borderRadius: 999, border: "1px solid var(--dsw-alias-border-l2)", color: "var(--dsw-alias-label-tertiary)", whiteSpace: "nowrap" }}>{t("archived")}</span>
																				) : null}
																			</div>
																			<p style={{ margin: "2px 0 0", color: "var(--dsw-alias-label-tertiary)", fontSize: 11, fontFamily: "var(--ds-font-family-code)" }}>
																				{member.installedVersion ?? "?"}{member.latestVersion ? ` → ${member.latestVersion}` : ""}{member.updateSource ? ` (${member.updateSource})` : ""}{versionHint(t, member)}
																			</p>
																			{memberRowSurface ? (
																				<div style={{ margin: "2px 0 0", fontSize: 11.5, lineHeight: "17px", color: "var(--dsw-alias-label-tertiary)" }}>
																					{renderSlot("plugins.row.config", { view: "summary" }, { entryKey: memberRowSurface.key })}
																				</div>
																			) : null}
																		</div>
																		<div data-entry-row-side style={layout.side}>
																			<div style={layout.badges}>
																				{member.origin === "user" ? (
																					<span title={t("originUserHint")} style={{ flex: "none", fontSize: 11, padding: "2px 8px", borderRadius: 999, border: "1px solid var(--dsw-alias-state-business-primary, #4f8cff)", color: "var(--dsw-alias-state-business-primary, #4f8cff)", whiteSpace: "nowrap" }}>{t("originUser")}</span>
																				) : null}
																				{member.bundleName === card.key && member.entryId !== entry.entryId ? (
																					<span title={t("modSubpackageHint")} style={{ flex: "none", fontSize: 11, fontWeight: 600, padding: "2px 8px", borderRadius: 999, border: "1px solid var(--dsw-alias-border-l2)", color: "var(--dsw-alias-label-tertiary)", whiteSpace: "nowrap" }}>
																						{t("badgeSubpackage")}
																					</span>
																				) : (
																					<span style={{ flex: "none", fontSize: 11, fontWeight: 600, padding: "2px 8px", borderRadius: 999, border: `1px solid ${NECESSITY_META[memberSection]?.color ?? COLORS.yellow}`, color: NECESSITY_META[memberSection]?.color ?? COLORS.yellow }}>
																						{t(memberSection === "core" ? "badgeCore" : memberSection === "builtin" ? "badgeBuiltin" : "badgeUser")}
																					</span>
																				)}
																				{member.protected ? (
																					<span title={member.protectionReason} style={{ flex: "none", fontSize: 12, opacity: 0.75, cursor: "help" }}>🔒</span>
																				) : null}
																				<label
																					title={member.protected ? member.protectionReason : `${member.configId}: ${member.enabled ? t("disableEntry") : t("enableEntry")}`}
																					style={{ flex: "none", display: "inline-flex", alignItems: "center", cursor: member.protected || memberRunning ? "not-allowed" : "pointer", opacity: member.protected ? 0.55 : 1 }}
																				>
																					<input
																						data-mod-subpackage-toggle={member.entryId}
																						type="checkbox"
																						checked={member.enabled}
																						disabled={member.protected || memberRunning}
																						aria-label={`${member.configId}: ${member.enabled ? t("disableEntry") : t("enableEntry")}`}
																						onChange={() => { collapseCardMenu(); toggle(member); }}
																						style={{ position: "absolute", opacity: 0, pointerEvents: "none" }}
																					/>
																					<span aria-hidden="true" style={{ position: "relative", width: 36, height: 20, borderRadius: 999, background: member.enabled ? "var(--dsw-alias-state-business-primary, #4f8cff)" : "var(--dsw-alias-border-l2)", transition: "background 120ms ease" }}>
																						<i style={{ position: "absolute", top: 2, left: member.enabled ? 18 : 2, width: 16, height: 16, borderRadius: "50%", background: "#fff", transition: "left 120ms ease" }} />
																					</span>
																					{memberRunning ? <span style={{ marginLeft: 6, fontSize: 12, color: "var(--dsw-alias-label-tertiary)" }}>…</span> : null}
																				</label>
																			</div>
																			<div data-entry-row-actions style={layout.actions}>
																				{memberCanUpdate ? (
																					<>
																						<button type="button" data-shadow-update-one onClick={() => { collapseCardMenu(); openShadowUpdateOne(member); }} disabled={busy !== null}
																							title={t("updateWithShadowHint")}
																							style={{ ...buttonStyle, flex: "none", fontWeight: 600, color: "var(--dsw-alias-state-warning-primary, #f59e0b)", borderColor: "var(--dsw-alias-state-warning-primary, #f59e0b)", whiteSpace: "nowrap" }}>
																							{t("updateWithShadow")}
																						</button>
																						<button type="button" onClick={() => { collapseCardMenu(); updateOneInternal(member); }} disabled={busy !== null}
																							title={t("updateInternalHint")}
																							style={{ ...buttonStyle, flex: "none", fontSize: 11, color: "var(--dsw-alias-label-tertiary)" }}>
																							{t("updateInternal")}
																						</button>
																					</>
																				) : null}
																				{memberSection !== "core" ? (
																					<button type="button" data-mod-subpackage-market={member.entryId} onClick={() => { collapseCardMenu(); openMarketFor(member); }} disabled={busy !== null}
																						title={t("marketDetailHint")}
																						style={{ ...buttonStyle, flex: "none", fontSize: 11, whiteSpace: "nowrap" }}>
																						{t("marketDetail")}
																					</button>
																				) : null}
																				{memberRowSurface ? (
																					<button type="button" onClick={() => setOpenConfig(openConfig === memberRowKey ? null : memberRowKey)}
																						title={`${t("configEntryHint")} · ${memberRowSurface.key}`}
																						aria-expanded={openConfig === memberRowKey}
																						style={{ ...buttonStyle, flex: "none", fontWeight: 600, fontSize: 11, color: "var(--dsw-alias-state-business-primary, #4f8cff)", borderColor: "var(--dsw-alias-state-business-primary, #4f8cff)", whiteSpace: "nowrap" }}>
																						⚙ {openConfig === memberRowKey ? t("officialClose") : t("configEntry")}
																					</button>
																				) : null}
																				{memberBundleSurface ? (
																					<button type="button" onClick={() => setOpenConfig(openConfig === memberBundleKey ? null : memberBundleKey)}
																						title={`${t("configEntryHint")} · ${memberBundleSurface.key}`}
																						aria-expanded={openConfig === memberBundleKey}
																						style={{ ...buttonStyle, flex: "none", fontWeight: 600, fontSize: 11, color: "var(--dsw-alias-state-business-primary, #4f8cff)", borderColor: "var(--dsw-alias-state-business-primary, #4f8cff)", whiteSpace: "nowrap" }}>
																						⚙ {openConfig === memberBundleKey ? t("officialClose") : t("configBundleEntry")}
																					</button>
																				) : null}
																			</div>
																		</div>
																	</div>
																	{memberPanelOpen ? (
																		<div data-plugin-config-entry={openConfig} style={{ marginTop: 8, border: "1px solid var(--dsw-alias-border-l2)", borderRadius: 8, padding: "10px 12px", background: "var(--dsw-alias-bg-layer-1)", minWidth: 0 }}>
																			{openConfig === memberRowKey && memberRowSurface ? renderSlot("plugins.row.config", { view: "page" }, { entryKey: memberRowSurface.key }) : null}
																			{openConfig === memberBundleKey && memberBundleSurface ? renderSlot("plugins.bundle.config", { view: "page" }, { entryKey: memberBundleSurface.key }) : null}
																		</div>
																	) : null}
																</li>
															);
														})}
													</ul>
													{/* 自选更新源：沿用原行内 sourceOverride select（auto/npm/github/local/builtin）；按 packageName 持久化。 */}
													<div data-mod-card-actions={card.key} style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", borderTop: "1px solid var(--dsw-alias-border-l2)", paddingTop: 8 }}>
														{canUninstallCard ? (
															<label title={t("sourceOverrideHint")} style={{ flex: "none", display: "inline-flex", alignItems: "center", gap: 5, fontSize: 11.5, color: "var(--dsw-alias-label-secondary)" }}>
																<span>{t("modCardSourceLabel")}</span>
																<select
																	data-mod-card-source={card.key}
																	value={entry.sourceOverride ?? (entry.source ?? "npm")}
																	onChange={(e) => { collapseCardMenu(); changeSource(entry, e.currentTarget.value); }}
																	disabled={busy !== null}
																	aria-label={`${entry.configId}: ${t("sourceOverrideHint")}`}
																	style={{ fontSize: 11.5, borderRadius: 5, border: "1px solid var(--dsw-alias-border-l2)", background: "var(--dsw-alias-bg-layer-1)", color: "var(--dsw-alias-label-secondary)", padding: "2px 4px", cursor: "pointer" }}
																>
																	<option value="auto">{t("sourceAuto")}</option>
																	<option value="npm">{t("sourceNpm")}</option>
																	<option value="github">{t("sourceGithub")}</option>
																	<option value="local">{t("sourceLocal")}</option>
																	<option value="builtin">{t("sourceBuiltin")}</option>
																</select>
															</label>
														) : null}
														{repoLink !== null ? (
															<a data-mod-repo-link={card.key} data-mod-repo-kind={repoLink.kind}
																href={repoLink.href}
																target="_blank"
																rel="noopener noreferrer"
																title={repoLink.kind === "npm" ? t("modCardRepoNpmHint") : t("modCardRepoHint")}
																style={{ ...linkButtonStyle, display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11.5, padding: "4px 8px", border: "1px solid var(--dsw-alias-state-business-primary, #4f8cff)", borderRadius: 6, textDecoration: "none", whiteSpace: "nowrap" }}>
																{repoLink.kind === "npm" ? t("modCardRepoNpm") : t("modCardRepo")} ↗
															</a>
														) : null}
														{canUninstallCard ? (
															<button type="button" data-mod-card-uninstall={card.key} onClick={() => { collapseCardMenu(); setUninstallTarget(entry.packageName); }} disabled={busy !== null}
																title={t("uninstallRowHint")}
																style={{ ...buttonStyle, flex: "none", fontWeight: 600, fontSize: 11.5, color: "var(--dsw-alias-state-error-primary)", borderColor: "var(--dsw-alias-state-error-primary)", whiteSpace: "nowrap", marginLeft: "auto" }}>
																{t("rescueUninstall")}
															</button>
														) : null}
													</div>
												</div>
											) : null}
											</li>
										);
									})}
									{/* A4：还有余量 → 「显示更多（剩余 N）」按钮；支持 IntersectionObserver 时再挂一个哨兵自动续页。 */}
									{remainingRows > 0 ? (
										<li data-show-more="1" style={{ listStyle: "none", display: "flex", justifyContent: "center", padding: "2px 0 6px" }}>
											<button type="button" data-remaining={remainingRows} onClick={() => revealMore(section.key)} style={buttonStyle}>
												{t("showMoreRows").replace("{n}", String(remainingRows))}
											</button>
										</li>
									) : null}
									{remainingRows > 0 && typeof IntersectionObserver === "function" ? (
										<ShowMoreSentinel onReveal={() => revealMore(section.key)} />
									) : null}
								</ul>
							) : null}
						</section>
					);
				})}
			</div>
			{/*
			 * C3：旧槽位 `settings.plugin.item`（旧设置页的插件配置卡片）在 0.1.7 里
			 * **没有任何声明者**（全引擎搜索只有注释提到它），读它恒为空、卡片区/行内 ⚙ 永远不出现。
			 * 因此该路径已整体删除，第三方的配置入口改由上面的
			 * `plugins.row.config` / `plugins.bundle.config` 出口承担（0.1.7 仅存的配置槽位）。
			 */}
			{/* 1.1.5：自更新弹窗（预演通过才出现安装按钮）。挂在页面根节点上，避免被列表容器裁切。 */}
			{selfUpdateDialog && typeof selfUpdateTest === "function" ? (
				<SelfUpdateDialog
					t={t}
					data={selfUpdate.data}
					selfUpdateTest={selfUpdateTest}
					selfUpdateTestStatus={selfUpdateTestStatus}
					selfUpdatePrepare={selfUpdatePrepare}
					selfUpdateDecide={selfUpdateDecide}
					onClose={() => setSelfUpdateDialog(false)}
					onAfterInstall={(decided) => setSelfUpdate((cur) => ({ ...cur, message: decided?.message ?? cur.message }))}
				/>
			) : null}
			{/* 1.1.6：预演并更新向导 —— 行内「预演并更新」与批量「预演并更新所选」共用：先隔离预演，通过后才真正更新 */}
			{shadowUpdateTarget ? (
				<ShadowUpdateDialog
					t={t}
					restartHarness={restartHarness}
					targets={shadowUpdateTarget.targets}
					mode={shadowUpdateTarget.mode ?? "combined"}
					modShadowTest={typeof modShadowTest === "function" ? modShadowTest : null}
					modShadowTestStatus={typeof modShadowTestStatus === "function" ? modShadowTestStatus : null}
					runUpdate={(names) => {
						const wanted = Array.isArray(names) && names.length > 0
							? shadowUpdateTarget.targets.filter((entry) => names.includes(entry.packageName))
							: shadowUpdateTarget.targets;
						if (wanted.length === 1) return updateOne(wanted[0]);
						return updateAll(wanted.map((entry) => entry.packageName));
					}}
					onClose={() => setShadowUpdateTarget(null)}
				/>
			) : null}
		</section>
	);
}

/** 组件级错误边界：渲染异常只影响本 tab，不拖垮整个设置页。 */
class TabBoundary extends React.Component {
	constructor(props) {
		super(props);
		this.state = { error: null };
	}
	static getDerivedStateFromError(error) {
		return { error };
	}
	render() {
		if (this.state.error !== null) {
			return (
				<p role="alert" style={{ color: "var(--dsw-alias-state-error-primary)", fontSize: 13, margin: 0 }}>
					插件管理器渲染出错：{String(this.state.error)}。请刷新页面后重试。
				</p>
			);
		}
		return this.props.children;
	}
}

/** 以错误边界包裹的 tab（注册进设置区的是这个组件）。 */
function SafeTab(props) {
	return React.createElement(TabBoundary, null, React.createElement(PluginManagerTab, props));
}

/** 外部控制台（启动器 mod 体检页）的默认地址；端口可能被 --port / DSH_LAUNCHER_PORT 改掉，见 resolveLauncherHealthUrl。 */
const LAUNCHER_HEALTH_FALLBACK = "http://127.0.0.1:3081/plugins#health";

/**
 * 取启动器 mod 体检入口：先向引擎侧 GET /plugins-launcher 读当前启动器 URL（.open-boot.pid / 环境变量），
 * 读不到或不是 http 就回退默认 3081。RescuePanel 的体检按钮与悬浮球的回退入口共用这一份解析。
 */
async function resolveLauncherHealthUrl() {
	let url = LAUNCHER_HEALTH_FALLBACK;
	try {
		const res = await fetch("/plugins-launcher", { headers: { accept: "application/json" } });
		const info = res.ok ? await res.json() : null;
		if (info && typeof info.url === "string" && /^http:\/\//.test(info.url)) {
			url = info.url.replace(/\/+$/, "") + "/plugins#health";
		}
	} catch { /* 引擎侧路由不可用（旧版/headless）：回退默认启动器端口 */ }
	return url;
}

/** 救援面板：诊断 → 隔离/卸载问题插件 → 修复/重启引擎 → 自动隔离配置 → 启动前自检 → 下载目录。 */
function RescuePanel({ diagnose, quarantine, repairHarness, restartHarness, uninstallPackages, uninstallPreview, modUninstallRehearse, modUninstallRehearseStatus, getRescueConfig, setRescueConfig, getDownloadConfig, checkDownloads, verifyProfile, fixProfile, managed, t, hostForm, delegated = false, capabilities = null }) {
	// 1.3.0：桌面形态（页面协议 dsh-app: 或宿主 hostForm==="desktop"，与 shouldTakeOverPluginPage 同口径）
	// 不启动 3081 体检页：隐藏「🩺 mod 体检」按钮与说明，文案改为提示用启动前自检/诊断。
	const desktopHost = hostForm === "desktop"
		|| (typeof window !== "undefined" && window.location !== undefined && String(window.location.protocol ?? "") === "dsh-app:");
	// 1.3.2-rc.2（reviewer）：委托模式下按 capability 收窄动作 —— rescue=off / packages=off 时 policy.mode 仍可能是
	// delegated，但对应能力 allow=false，按钮点了必被宿主拒 disabled，所以直接隐藏。非 delegated（网页版）完全不看这些
	// flag，旧行为保持不变；capabilities 为 null（旧调用方/旧快照未传）时按「显示」兜底。
	const canRepairAction = !delegated || capabilities === null || capabilities?.repair?.allow === true;
	const canQuarantineAction = !delegated || capabilities === null || capabilities?.quarantine?.allow === true;
	const canUninstallAction = !delegated || capabilities === null || capabilities?.delegate?.allow === true;
	const [issues, setIssues] = useState(null);
	const [busy, setBusy] = useState(false);
	const [feedback, setFeedback] = useState(null);
	const [auto, setAuto] = useState(false);
	const [dlDir, setDlDir] = useState(null);
	const [verify, setVerify] = useState(null);
	const [uninstallTarget, setUninstallTarget] = useState(null);

	useEffect(() => {
		let current = true;
		// 1.3.2：桌面委托模式下 getRescueConfig / getDownloadConfig 不在委托清单（自动隔离开关与下载目录未开放），
		// 不发起注定被拒的调用；自动隔离复选框与下载目录区隐藏。1.3.2-rc.2 起安全救援（修复 / 重启指引 / 隔离失败条目）
		// 已开放，是否可点由 capabilities 决定（见上方的 canRepairAction / canQuarantineAction / canUninstallAction）。
		if (!delegated) {
			getRescueConfig().then((config) => {
				if (current) setAuto(config.autoQuarantine === true);
			}, () => {});
			getDownloadConfig().then((config) => {
				if (current) setDlDir(config.dir ?? null);
			}, () => {});
		}
		runDiagnose();
		return () => {
			current = false;
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	// mod 体检入口：体检数据来自启动器的 /plugins/api/health —— 与兜底页共用同一份只读体检 API；
	// 启动器端口可能被 --port / DSH_LAUNCHER_PORT 改到任意端口，因此走 resolveLauncherHealthUrl 动态解析。
	const openLauncherHealth = async () => {
		const url = await resolveLauncherHealthUrl();
		window.open(url, "_blank", "noopener,noreferrer");
	};

	const runDiagnose = async () => {
		setBusy(true);
		setFeedback(null);
		try {
			const result = await diagnose();
			setIssues(result.issues ?? []);
		} catch (error) {
			setFeedback({ severity: "error", message: error instanceof Error ? error.message : String(error) });
		} finally {
			setBusy(false);
		}
	};

	const runQuarantine = async (entryId) => {
		setBusy(true);
		try {
			const result = await quarantine([entryId]);
			const item = result.items?.[0];
			runDiagnose();
			// 先重新诊断（其开头会清空 feedback），再把本次结果放回去，避免结果被立刻擦掉。
			setFeedback({ severity: item?.status === "disabled" ? "success" : "warning", message: item ? `${item.status}${item.message ? `：${item.message}` : ""}` : "完成" });
		} catch (error) {
			setFeedback({ severity: "error", message: error instanceof Error ? error.message : String(error) });
		} finally {
			setBusy(false);
		}
	};

	// 1.3.2-rc.2（C2-UI）：委托模式下的安全救援 —— 确认文案与完成回执都按桌面口径（不承诺自动重启）。
	const runRepair = async () => {
		if (!window.confirm(t(delegated ? "rescueRepairConfirmDelegated" : "rescueRepairConfirm"))) return;
		setBusy(true);
		try {
			const result = await repairHarness();
			const lines = (result.actions ?? []).map((a) => `· ${a.action}: ${a.detail}`).join("\n");
			const message = delegated
				? [t("rescueRepairDone"), lines, result.restartCommand ? `${t("rescueRestartHintDelegated")} ${result.restartCommand}` : ""].filter((part) => part !== "").join("\n")
				: `${t("rescueRepairDone")}\n${lines}\n${t("rescueRestartHint")} ${result.restartCommand}`;
			runDiagnose();
			// 同上：先让 runDiagnose 清空旧反馈，再写回本次修复结果（含 actions 与重启指引）。
			setFeedback({ severity: "success", message });
		} catch (error) {
			setFeedback({ severity: "error", message: error instanceof Error ? error.message : String(error) });
		} finally {
			setBusy(false);
		}
	};

	const runRestart = async () => {
		if (!window.confirm(t(delegated ? "rescueRestartConfirmDelegated" : "rescueRestartConfirm"))) return;
		try {
			const result = await restartHarness();
			setFeedback({ severity: "warning", message: result.message });
		} catch (error) {
			setFeedback({ severity: "error", message: error instanceof Error ? error.message : String(error) });
		}
	};

	const runUninstall = async (packageName) => {
		// 事务化卸载：先展示影响预览（依赖/条目/开关行），用户确认后执行
		setUninstallTarget(packageName);
	};

	const saveAuto = async (enabled) => {
		setBusy(true);
		try {
			await setRescueConfig({ autoQuarantine: enabled });
			setAuto(enabled);
			setFeedback({ severity: "success", message: t("rescueAutoSaved") });
		} catch (error) {
			setFeedback({ severity: "error", message: error instanceof Error ? error.message : String(error) });
		} finally {
			setBusy(false);
		}
	};

	const runVerify = async () => {
		setBusy(true);
		try {
			const result = await verifyProfile();
			setVerify(result);
			setFeedback(result.ok
				? { severity: "success", message: t("verifyOk") }
				: { severity: "error", message: `${t("verifyBad")} ${(result.issues ?? []).map((i) => `${i.name}: ${i.reason}`).join("；")}` });
		} catch (error) {
			setFeedback({ severity: "error", message: error instanceof Error ? error.message : String(error) });
		} finally {
			setBusy(false);
		}
	};

	const runFixProfile = async () => {
		if (!window.confirm(t(delegated ? "fixProfileConfirmDelegated" : "fixProfileConfirm"))) return;
		setBusy(true);
		try {
			const result = await fixProfile();
			setFeedback({ severity: result.ok ? "success" : "error", message: `${result.message ?? ""} ${(result.actions ?? []).map((a) => `${a.action}: ${a.detail}`).join("；")}` });
			// 重新自检只更新 verify 状态；不再用「自检通过」覆盖修复结果（安全修复要让人看到动作与指引）。
			try {
				const verified = await verifyProfile();
				setVerify(verified);
			} catch { /* 自检失败不覆盖修复结果 */ }
		} catch (error) {
			setFeedback({ severity: "error", message: error instanceof Error ? error.message : String(error) });
		} finally {
			setBusy(false);
		}
	};

	const runCheckDownloads = async () => {
		setBusy(true);
		try {
			const result = await checkDownloads();
			const parts = [];
			if ((result.installed ?? []).length > 0) parts.push(`${t("dlInstalled")} ${result.installed.join(", ")}`);
			if ((result.failed ?? []).length > 0) parts.push(`${t("dlFailed")} ${result.failed.map((f) => `${f.name}: ${f.message}`).join("；")}`);
			setFeedback({ severity: parts.length === 0 ? "success" : (result.failed?.length > 0 ? "warning" : "success"), message: parts.join("；") || t("dlEmpty") });
		} catch (error) {
			setFeedback({ severity: "error", message: error instanceof Error ? error.message : String(error) });
		} finally {
			setBusy(false);
		}
	};

	return (
		<div style={{
			border: "1px solid var(--dsw-alias-state-error-primary)",
			background: "color-mix(in srgb, var(--dsw-alias-state-error-primary) 6%, transparent)",
			borderRadius: 8,
			padding: "10px 12px",
			display: "flex",
			flexDirection: "column",
			gap: 8
		}}>
			<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 6 }}>
				<span style={{ fontSize: 13, fontWeight: 600, color: "var(--dsw-alias-state-error-primary)" }}>🛟 {t("rescueTitle")}</span>
				<span style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
					{desktopHost ? null : <button type="button" onClick={openLauncherHealth} disabled={busy} style={buttonStyle}>{t("rescueModHealth")}</button>}
					<button type="button" onClick={runDiagnose} disabled={busy} style={buttonStyle}>{t("rescueDiagnose")}</button>
				</span>
			</div>
			{desktopHost ? null : <p style={{ margin: 0, fontSize: 12, color: "var(--dsw-alias-label-tertiary)", lineHeight: "18px" }}>{t("rescueModHealthHint")}</p>}
			{delegated ? (
				<p style={{ margin: 0, fontSize: 12, color: "var(--dsw-alias-label-tertiary)", lineHeight: "18px" }}>{t("rescueHintDelegated")}</p>
			) : <p style={{ margin: 0, fontSize: 12, color: "var(--dsw-alias-label-tertiary)", lineHeight: "18px" }}>{t(desktopHost ? "rescueHintDesktop" : "rescueHint")}</p>}

			{uninstallTarget !== null ? (
				<UninstallFlow
					packageName={uninstallTarget}
					preview={uninstallPreview}
					uninstall={uninstallPackages}
					rehearse={modUninstallRehearse}
					rehearseStatus={modUninstallRehearseStatus}
					t={t}
					onDone={(changed) => {
						setUninstallTarget(null);
						if (changed) runDiagnose();
					}}
				/>
			) : null}

			{issues === null ? null : issues.length === 0 ? (
				<p className="ok-note" style={{ margin: 0, fontSize: 12, color: "var(--dsw-alias-state-success-primary, #22c55e)" }}>{t("rescueClean")}</p>
			) : (
				<div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
					{issues.map((issue) => (
						<div key={issue.entryId} style={{ border: "1px solid var(--dsw-alias-border-l2)", background: "var(--dsw-alias-bg-layer-1)", borderRadius: 8, padding: "8px 10px" }}>
							<div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
								<b style={{ fontSize: 13, color: "var(--dsw-alias-state-error-primary)" }}>{issue.configId}</b>
								<span style={{ fontSize: 11, color: "var(--dsw-alias-label-tertiary)" }}>{issue.moduleName} · {issue.phase}</span>
								<span style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
									{issue.suggestion === "disable" ? (canQuarantineAction ? (
										delegated && typeof issue.entryId === "string" && issue.entryId.startsWith("mkt-") ? (
											<span title={t("delegatedMarketManagedHint")} style={{ fontSize: 11, color: "var(--dsw-alias-label-tertiary)" }}>{t("delegatedMarketManaged")}</span>
										) : (
										<button type="button" onClick={() => runQuarantine(issue.entryId)} disabled={busy}
											style={{ ...buttonStyle, color: "var(--dsw-alias-state-error-primary)", borderColor: "var(--dsw-alias-state-error-primary)" }}>
											{t("rescueDisable")}
										</button>
										)
									) : null) : <span style={{ fontSize: 11, color: "var(--dsw-alias-label-tertiary)" }}>{t("rescueProtected")}</span>}
									{issue.canUninstall && canUninstallAction ? (
										<button type="button" onClick={() => runUninstall(issue.moduleName)} disabled={busy} style={buttonStyle}>{t("rescueUninstall")}</button>
									) : null}
								</span>
							</div>
							{issue.error ? <pre style={{ margin: "6px 0 0", fontSize: 11, color: "var(--dsw-alias-label-secondary)", whiteSpace: "pre-wrap", wordBreak: "break-all", maxHeight: 80, overflow: "auto" }}>{issue.error}</pre> : null}
							{delegated && issue.suggestion === "disable" && typeof issue.entryId === "string" && issue.entryId.startsWith("mkt-") ? (
								<p data-rescue-market-managed={issue.entryId} style={{ margin: "6px 0 0", fontSize: 11, color: "var(--dsw-alias-label-tertiary)" }}>{t("delegatedMarketManagedHint")}</p>
							) : null}
						</div>
					))}
				</div>
			)}

			{/* 1.3.2-rc.2（C2-UI）：委托模式下开放安全救援动作；自动隔离开关（setRescueConfig）仍隐藏。 */}
			{canRepairAction || !delegated ? (
				<div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
					{canRepairAction ? (
						<>
							<button type="button" data-rescue-repair="1" onClick={runRepair} disabled={busy} style={{ ...buttonStyle, background: "var(--dsw-alias-state-error-primary)", color: "#fff", fontWeight: 600 }}>{t(delegated ? "rescueRepairDelegated" : "rescueRepair")}</button>
							<button type="button" data-rescue-restart="1" onClick={runRestart} disabled={busy} style={{ ...buttonStyle, color: "var(--dsw-alias-state-error-primary)", borderColor: "var(--dsw-alias-state-error-primary)" }}>{t(delegated ? "rescueRestartDelegated" : "rescueRestart")}</button>
						</>
					) : null}
					{delegated ? null : (
						<label style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 12, cursor: "pointer", marginLeft: 8 }}>
							<input type="checkbox" checked={auto} disabled={busy} onChange={(e) => saveAuto(e.currentTarget.checked)} />
							{t("rescueAuto")}
						</label>
					)}
				</div>
			) : null}

			{/* 启动前自检（坏 bundle 会让引擎起不来 —— 自动化救援） */}
			<div style={{ borderTop: "1px solid var(--dsw-alias-border-l2)", paddingTop: 8, display: "flex", flexDirection: "column", gap: 6 }}>
				<div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
					<span style={{ fontSize: 12, fontWeight: 600 }}>{t("verifyTitle")}</span>
					<button type="button" onClick={runVerify} disabled={busy} style={buttonStyle}>{t("verifyRun")}</button>
					{canRepairAction ? <button type="button" data-fix-profile="1" onClick={runFixProfile} disabled={busy} style={{ ...buttonStyle, color: "var(--dsw-alias-state-error-primary)", borderColor: "var(--dsw-alias-state-error-primary)" }}>{t(delegated ? "fixProfileDelegated" : "fixProfile")}</button> : null}
				</div>
				{verify !== null && !verify.ok ? (
					<div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
						{(verify.issues ?? []).map((issue, i) => (
							<p key={i} style={{ margin: 0, fontSize: 12, color: "var(--dsw-alias-state-error-primary)" }}>
								⚠ {issue.name}: {issue.reason}
							</p>
						))}
					</div>
				) : null}
				<p style={{ margin: 0, fontSize: 11, color: "var(--dsw-alias-label-tertiary)", lineHeight: "16px" }}>{t("verifyHint")}</p>
			</div>

			{/* 下载目录（浏览器/NDM/aria2 下载到该目录后自动安装） */}
			{delegated ? null : (<div style={{ borderTop: "1px solid var(--dsw-alias-border-l2)", paddingTop: 8, display: "flex", flexDirection: "column", gap: 6 }}>
				<div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
					<span style={{ fontSize: 12, fontWeight: 600 }}>{t("dlTitle")}</span>
					<button type="button" onClick={runCheckDownloads} disabled={busy} style={buttonStyle}>{t("dlCheck")}</button>
				</div>
				<p style={{ margin: 0, fontSize: 12, color: "var(--dsw-alias-label-secondary)" }}>
					{t("dlDir")}: <code style={{ fontFamily: "var(--ds-font-family-code)", fontSize: 11 }}>{dlDir ?? "…"}</code>
				</p>
				<p style={{ margin: 0, fontSize: 11, color: "var(--dsw-alias-label-tertiary)", lineHeight: "16px" }}>{t("dlHint")}</p>
			</div>)}

			{managed.length > 0 && canUninstallAction ? (
				<div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
					<span style={{ fontSize: 12, color: "var(--dsw-alias-label-tertiary)" }}>{t("rescueUninstallList")}</span>
					<div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
						{managed.map((entry) => (
							<span key={entry.packageName} style={{ display: "inline-flex", alignItems: "center", gap: 6, border: "1px solid var(--dsw-alias-border-l2)", borderRadius: 999, padding: "2px 8px", fontSize: 11 }}>
								{entry.configId}
								<button type="button" onClick={() => runUninstall(entry.packageName)} disabled={busy} style={linkButtonStyle}>{t("rescueUninstall")}</button>
							</span>
						))}
					</div>
				</div>
			) : null}

			{feedback ? (
				<p role="alert" style={{ margin: 0, fontSize: 12, whiteSpace: "pre-wrap", color: feedback.severity === "error" ? "var(--dsw-alias-state-error-primary)" : feedback.severity === "warning" ? "var(--dsw-alias-state-warning-primary, #f59e0b)" : "var(--dsw-alias-state-success-primary, #22c55e)" }}>{feedback.message}</p>
			) : null}
		</div>
	);
}

/** P1-4 体检结论样式（safe=绿 / caution=黄 / risky=红）。 */
const VERDICT_META = {
	safe: { key: "uninstallVerdictSafe", color: "var(--dsw-alias-state-success-primary, #22c55e)" },
	caution: { key: "uninstallVerdictCaution", color: "var(--dsw-alias-state-warning-primary, #f59e0b)" },
	risky: { key: "uninstallVerdictRisky", color: "var(--dsw-alias-state-error-primary)" }
};
/** P1-4 体检条目分级样式（high=高风险 / warning=提示 / info=信息）。 */
const CHECK_SEVERITY_META = {
	high: { key: "uninstallCheckHigh", color: "var(--dsw-alias-state-error-primary)" },
	warning: { key: "uninstallCheckWarning", color: "var(--dsw-alias-state-warning-primary, #f59e0b)" },
	info: { key: "uninstallCheckInfo", color: "var(--dsw-alias-label-secondary)" }
};
/** L9 开机自启清理结果文案。 */
const AUTOSTART_META = {
	cleaned: { key: "uninstallAutostartCleaned", color: "var(--dsw-alias-state-success-primary, #22c55e)" },
	skipped: { key: "uninstallAutostartSkipped", color: "var(--dsw-alias-label-secondary)" },
	failed: { key: "uninstallAutostartFailed", color: "var(--dsw-alias-state-warning-primary, #f59e0b)" },
	timeout: { key: "uninstallAutostartTimeout", color: "var(--dsw-alias-state-warning-primary, #f59e0b)" }
};

/** 事务化卸载流程：影响预览 + 隔离卸载预演（通过才允许确认） → 确认（可选级联） → 执行 → 卸载报告（自主校验 + 残留）。 */
function UninstallFlow({ packageName, preview, uninstall, rehearse, rehearseStatus, t, onDone }) {
	const [data, setData] = useState(null);
	const [loadError, setLoadError] = useState(null);
	const [cascade, setCascade] = useState(false);
	const [busy, setBusy] = useState(false);
	const [report, setReport] = useState(null);
	// 1.3.2（用户 2026-12-31）：把隔离预演推广到卸载 —— 真正卸载前必须先「预演卸载」并拿到 pass。
	// - 预演结果带「目标 + cascade」签名：cascade/packageName 一变，旧 pass 立即作废（需要重新预演）；
	// - 宿主没有 modUninstallRehearse / modUninstallRehearseStatus（旧宿主）：禁用最终确认并明示不支持，
	//   绝不静默跳过预演直卸（真撤前 host 侧也有一道同口径闸门）。
	const [rehearsal, setRehearsal] = useState({ phase: "none", result: null, message: null, error: null, startedAt: null });
	const [elapsedTick, setElapsedTick] = useState(0);
	const flowAlive = useRef(true);
	const runIdRef = useRef(0);
	const rootRef = useRef(null);
	const rehearseTarget = `${packageName}\u0000${cascade ? "1" : "0"}`;

	useEffect(() => {
		flowAlive.current = true;
		return () => { flowAlive.current = false; };
	}, []);

	// 1.3.0 打磨（用户 15:16）：卸载按钮在长列表里，确认卡片渲染在列表上方 —— 卡片出现即自动滚到可见处，
	// 不让用户点完「卸载」后还要手动往回翻。只在挂载时滚一次（换包名重新挂载由 React 处理或再次 scroll）。
	useEffect(() => {
		const node = rootRef.current;
		if (node && typeof node.scrollIntoView === "function") {
			try { node.scrollIntoView({ block: "start", behavior: "smooth" }); } catch { /* 不可滚动环境（测试桩）忽略 */ }
		}
	}, [packageName]);

	useEffect(() => {
		let current = true;
		preview([packageName]).then((result) => {
			if (current) setData(result.packages?.[0] ?? null);
		}, (error) => {
			if (current) setLoadError(error instanceof Error ? error.message : String(error));
		});
		return () => {
			current = false;
		};
	}, [preview, packageName]);

	// 预演目标（packageName / cascade 勾选）变化 → 作废旧的预演通过状态（含在途请求的结果：runId 递增）。
	useEffect(() => {
		runIdRef.current += 1;
		setRehearsal({ phase: "none", result: null, message: null, error: null, startedAt: null });
	}, [rehearseTarget]);

	// 预演进行中：每 500ms 让「已用 Ns」文案刷新（不向宿主发请求；真正的状态轮询在 doRehearse 的循环里）。
	useEffect(() => {
		if (rehearsal.phase !== "running") return undefined;
		const timer = setTimeout(() => setElapsedTick((value) => value + 1), 500);
		return () => clearTimeout(timer);
	}, [rehearsal.phase, elapsedTick]);

	const hasRehearseApi = typeof rehearse === "function" && typeof rehearseStatus === "function";
	const pass = rehearsal.phase === "pass";
	const running = rehearsal.phase === "running";

	const doRehearse = async () => {
		if (running) return;
		if (!hasRehearseApi) {
			setRehearsal({ phase: "unsupported", result: null, message: null, error: t("uninstallRehearseUnsupported"), startedAt: null });
			return;
		}
		const myRun = runIdRef.current + 1;
		runIdRef.current = myRun;
		// 预算从点击这一刻按真实时间计（不是「可见时间」，也不是启动 RPC 返回后才起算）。
		const startedAt = Date.now();
		const deadline = startedAt + 360000;
		setRehearsal({ phase: "running", result: { state: "running", phase: "prepare", steps: [], logs: [], logTail: "" }, message: null, error: null, startedAt });
		setElapsedTick(0);
		const alive = () => flowAlive.current && runIdRef.current === myRun;
		try {
			let current = await rehearse(packageName, { cascade });
			if (!alive()) return;
			setRehearsal((prev) => (prev.phase !== "running" ? prev : { ...prev, result: current }));
			// 与 ShadowUpdateDialog 同口径的轮询：1.5s 一拍，单拍带退避重试，最多 6 分钟（宿主侧默认 6 分钟预算）。
			while (current?.state === "running" && Date.now() < deadline && alive()) {
				// 隐藏页不能被 sleepVisible 无限冻结：按真实 deadline 等待，恢复可见立刻补拍。
				await sleepRehearsalPoll(Math.min(1500, Math.max(0, deadline - Date.now())), { get current() { return alive(); } });
				if (!alive()) return;
				current = await pollRpcWithRetry(() => rehearseStatus(packageName), { get current() { return alive(); } }, sleepRehearsalPoll);
				if (!alive()) return;
				setRehearsal((prev) => (prev.phase !== "running" ? prev : { ...prev, result: current }));
			}
			if (!alive()) return;
			if (current?.state === "running") {
				setRehearsal((prev) => ({ ...prev, phase: "fail", result: { ...current, reason: t("uninstallRehearseTimeout") }, error: null }));
				return;
			}
			if (current?.state === "pass") {
				setRehearsal((prev) => ({ ...prev, phase: "pass", result: current, error: null }));
			} else {
				setRehearsal((prev) => ({ ...prev, phase: "fail", result: current, error: null }));
			}
		} catch (error) {
			if (!alive()) return;
			setRehearsal((prev) => ({ ...prev, phase: "fail", result: { ...(prev.result ?? {}), state: "fail", reason: String(error?.message ?? error) }, error: String(error?.message ?? error) }));
		}
	};

	const doUninstall = async () => {
		if (busy || !pass) return;
		setBusy(true);
		setReport(null);
		try {
			const result = await uninstall([packageName], { cascade });
			setReport(result.items?.[0] ?? null);
		} catch (error) {
			setReport({ status: "failed", message: error instanceof Error ? error.message : String(error) });
		} finally {
			setBusy(false);
		}
	};

	// 老宿主（无体检字段）也要能渲染：全部走 ?? 兜底
	const checks = data?.checks ?? [];
	const verdict = VERDICT_META[data?.verdict ?? "safe"] ?? VERDICT_META.safe;
	const autostart = report?.autostartCleanup ?? null;
	const autostartMeta = autostart === null ? null : AUTOSTART_META[autostart.status] ?? AUTOSTART_META.failed;
	const rehearsalResult = rehearsal.result;
	const rehearsalSteps = Array.isArray(rehearsalResult?.steps) ? rehearsalResult.steps : [];
	const rehearsalLogs = typeof rehearsalResult?.logTail === "string" && rehearsalResult.logTail !== ""
		? rehearsalResult.logTail
		: Array.isArray(rehearsalResult?.logs) ? rehearsalResult.logs.join("\n") : "";
	const REHEARSAL_PHASES = [
		["prepare", "selfUpdatePhasePrepare"],
		["install", "selfUpdatePhaseInstall"],
		["uninstall", "uninstallRehearsePhaseUninstall"],
		["stop", "selfUpdatePhaseStop"],
		["cleanup", "selfUpdatePhaseCleanup"]
	];
	const rehearsalCurrentPhase = typeof rehearsalResult?.phase === "string" ? rehearsalResult.phase : "prepare";
	const rehearsalReason = rehearsalResult?.reason ?? rehearsal.message;
	const elapsedSec = rehearsal.startedAt ? Math.max(0, Math.round((Date.now() - rehearsal.startedAt) / 1000)) : 0;
	// 未通过预演时「确认卸载」的禁用原因（与 data-mod-rehearse-gate 机器可读值一致）：
	//   unsupported（宿主缺 RPC） / none（尚未预演） / running（预演中） / fail（预演未通过）
	const gateState = !hasRehearseApi ? "unsupported" : running ? "running" : pass ? "pass" : rehearsal.phase === "fail" ? "fail" : "none";
	const gateReasonKey = gateState === "unsupported" ? "uninstallRehearseUnsupported" : gateState === "fail" ? "uninstallRehearseFailed" : "uninstallRehearseNotRun";

	return (
		<div ref={rootRef} data-uninstall-flow="1" data-mod-rehearse-gate={gateState} style={{ border: "1px solid var(--dsw-alias-state-warning-primary, #f59e0b)", background: "color-mix(in srgb, var(--dsw-alias-state-warning-primary, #f59e0b) 8%, transparent)", borderRadius: 8, padding: "10px 12px", display: "flex", flexDirection: "column", gap: 8 }}>
			<div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
				<span style={{ fontSize: 13, fontWeight: 600, color: "var(--dsw-alias-state-warning-primary, #f59e0b)" }}>{t("uninstallTitle")}: {packageName}</span>
				<button type="button" onClick={() => onDone(false)} disabled={busy} style={linkButtonStyle}>{t("cancel")}</button>
			</div>
			{loadError ? <p role="alert" style={{ margin: 0, fontSize: 12, color: "var(--dsw-alias-state-error-primary)" }}>{t("uninstallPreviewFail")}: {loadError}</p> : null}
			{data === null && !loadError ? <p style={{ margin: 0, fontSize: 12, color: "var(--dsw-alias-label-tertiary)" }}>{t("uninstallPreviewLoading")}</p> : null}
			{data !== null && !report ? (
				<>
					{!data.canUninstall ? (
						<p role="alert" style={{ margin: 0, fontSize: 12, color: "var(--dsw-alias-state-error-primary)" }}>{data.spec === null ? t("uninstallNotManaged") : t("uninstallLocalBlocked")}</p>
					) : (
						<>
							{/* P1-4 结论行：本次卸载：安全 / 需注意 / 有风险 + 一句理由 */}
							<div data-check-verdict={data.verdict ?? "safe"} style={{ border: `1px solid ${verdict.color}`, borderRadius: 6, padding: "6px 8px", display: "flex", flexDirection: "column", gap: 2 }}>
								<span style={{ fontSize: 12.5, fontWeight: 600, color: verdict.color }}>{t("uninstallVerdictLine")}：{t(verdict.key)}</span>
								<span style={{ fontSize: 11.5, color: "var(--dsw-alias-label-secondary)", lineHeight: "16px" }} data-check-reason="1">{data.verdictReason ?? ""}</span>
							</div>
							<p style={{ margin: 0, fontSize: 12, color: "var(--dsw-alias-label-secondary)", lineHeight: "18px" }}>{t("uninstallPreviewHint")}</p>
							<div style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
								{data.affectedEntries.length > 0 ? (
									<p style={{ margin: 0 }}>
										{t("uninstallAffectedEntries")}: <code style={{ fontFamily: "var(--ds-font-family-code)", fontSize: 11 }}>{data.affectedEntries.map((e) => e.configId).join(", ")}</code>
									</p>
								) : (
									<p style={{ margin: 0, color: "var(--dsw-alias-label-tertiary)" }}>{t("uninstallNoEntries")}</p>
								)}
								{data.inBundles ? <p style={{ margin: 0 }}>{t("uninstallBundleRow")}</p> : null}
								{data.patchRows > 0 ? <p style={{ margin: 0 }}>{t("uninstallPatchRows")}: {data.patchRows}</p> : null}
								{/* P1-4 三类检查明细（只读，不改动任何 profile 文件） */}
								<div data-check-list="1" style={{ borderTop: "1px solid var(--dsw-alias-border-l2)", paddingTop: 6, display: "flex", flexDirection: "column", gap: 3 }}>
									<p style={{ margin: 0, fontWeight: 600 }}>{t("uninstallCheckTitle")} <span style={{ fontWeight: 400, color: "var(--dsw-alias-label-tertiary)", fontSize: 11 }}>{t("uninstallCheckHint")}</span></p>
									{checks.length === 0 ? (
										<p data-check-empty="1" style={{ margin: 0, fontSize: 11.5, color: "var(--dsw-alias-label-tertiary)" }}>{t("uninstallCheckEmpty")}</p>
									) : (
										checks.map((check, i) => {
											const meta = CHECK_SEVERITY_META[check.severity] ?? CHECK_SEVERITY_META.info;
											return (
												<p key={`${check.id}-${i}`} data-check-id={check.id} data-check-severity={check.severity} style={{ margin: 0, fontSize: 11.5, lineHeight: "17px" }}>
													<span style={{ color: meta.color, fontWeight: 600 }}>[{t(meta.key)}]</span>{" "}
													<span style={{ fontWeight: 600 }}>{check.title}</span>{" "}
													<span style={{ color: "var(--dsw-alias-label-tertiary)" }}>—— {check.detail}</span>
												</p>
											);
										})
									)}
								</div>
								{data.dependents.length > 0 ? (
									<div style={{ border: "1px solid var(--dsw-alias-state-warning-primary, #f59e0b)", borderRadius: 6, padding: "6px 8px", display: "flex", flexDirection: "column", gap: 4 }}>
										<p style={{ margin: 0, fontWeight: 600, color: "var(--dsw-alias-state-warning-primary, #f59e0b)" }}>⚠ {t("uninstallDependents")}:</p>
										{data.dependents.map((d, i) => (
											<p key={i} style={{ margin: 0, fontSize: 11.5 }}>
												<code style={{ fontFamily: "var(--ds-font-family-code)", fontSize: 11 }}>{d.packageName}</code>
												<span style={{ color: "var(--dsw-alias-label-tertiary)" }}> ({d.type}: {d.spec})</span>
											</p>
										))}
										<label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12, cursor: "pointer" }}>
											<input type="checkbox" data-uninstall-cascade="1" checked={cascade} disabled={busy || running} onChange={(e) => setCascade(e.currentTarget.checked)} />
											{t("uninstallCascade")}（{data.dependents.filter((d) => true).length}）
										</label>
									</div>
								) : null}
							</div>
							{/* L9：管理器自身卸载前会先清理开机自启 */}
							{data.isSelf === true ? (
								<p data-self-hint="1" style={{ margin: 0, fontSize: 11.5, lineHeight: "17px", color: "var(--dsw-alias-state-warning-primary, #f59e0b)" }}>{t("uninstallSelfHint")}</p>
							) : null}
							{/* 1.3.2：隔离卸载预演区块 —— 位于影响预览（verdict/checks/dependents/级联复选框）下方、最终确认上方。 */}
							<div data-mod-rehearse={rehearsal.phase} style={{ borderTop: "1px solid var(--dsw-alias-border-l2)", paddingTop: 8, display: "flex", flexDirection: "column", gap: 6 }}>
								<div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
									<span style={{ fontSize: 12.5, fontWeight: 600, color: "var(--dsw-alias-label-primary)" }}>{t("uninstallRehearseTitle")}</span>
									{pass ? <span data-mod-rehearse-result="pass" style={{ fontSize: 12, fontWeight: 600, color: "var(--dsw-alias-state-success-primary, #22c55e)" }}>✓ {t("uninstallRehearsePassed")}</span> : null}
									{running ? <span data-mod-rehearse-result="running" style={{ fontSize: 12, fontWeight: 600, color: "var(--dsw-alias-state-business-primary, #4f8cff)" }}>{t("uninstallRehearseRunning")}（{t("uninstallRehearseElapsed")} {elapsedSec}s）</span> : null}
									{rehearsal.phase === "fail" ? <span data-mod-rehearse-result="fail" role="alert" style={{ fontSize: 12, fontWeight: 600, color: "var(--dsw-alias-state-error-primary)" }}>✕ {t("uninstallRehearseFailed")}</span> : null}
								</div>
								<p style={{ margin: 0, fontSize: 11.5, lineHeight: "17px", color: "var(--dsw-alias-label-tertiary)" }}>{t("uninstallRehearseIntro")}</p>
								{!hasRehearseApi ? (
									<p data-mod-rehearse-unsupported="1" role="alert" style={{ margin: 0, fontSize: 12, lineHeight: "18px", color: "var(--dsw-alias-state-error-primary)" }}>{t("uninstallRehearseUnsupported")}</p>
								) : null}
								<div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
									{hasRehearseApi ? (
										<button type="button" data-mod-rehearse-start onClick={() => void doRehearse()} disabled={running || busy}
											title={t("uninstallRehearseIntro")}
											style={{ ...buttonStyle, fontWeight: 600, color: "var(--dsw-alias-state-business-primary, #4f8cff)", borderColor: "var(--dsw-alias-state-business-primary, #4f8cff)", whiteSpace: "nowrap" }}>
											{running ? t("uninstallRehearseRunning") : pass || rehearsal.phase === "fail" ? t("uninstallRehearseRetry") : t("uninstallRehearseStart")}
										</button>
									) : null}
									{rehearsal.phase === "none" || rehearsal.phase === "stale" ? (
										<span data-mod-rehearse-hint="1" style={{ fontSize: 11.5, color: "var(--dsw-alias-label-tertiary)", lineHeight: "17px" }}>{hasRehearseApi ? t("uninstallRehearseNotRun") : null}</span>
									) : null}
									{pass ? <span data-mod-rehearse-hint="1" style={{ fontSize: 11.5, color: "var(--dsw-alias-state-success-primary, #22c55e)", lineHeight: "17px" }}>{t("uninstallRehearsePassHint")}</span> : null}
								</div>
								{running || rehearsal.phase === "fail" ? (
									<div data-mod-rehearse-phases="1" style={{ display: "flex", flexDirection: "column", gap: 3 }}>
										{REHEARSAL_PHASES.map(([id, labelKey], index) => {
											const step = rehearsalSteps.find((item) => item?.phase === id) ?? null;
											const done = step?.ok === true || (pass && index < REHEARSAL_PHASES.length);
											const active = running && id === rehearsalCurrentPhase;
											const failed = rehearsal.phase === "fail" && id === rehearsalCurrentPhase;
											return (
												<div key={id} data-mod-rehearse-step={id} data-mod-rehearse-step-state={failed ? "fail" : done ? "ok" : active ? "running" : "pending"} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: failed ? "var(--dsw-alias-state-error-primary)" : done ? "var(--dsw-alias-label-primary)" : "var(--dsw-alias-label-tertiary)" }}>
													<span aria-hidden="true" style={{ width: 14, textAlign: "center" }}>{failed ? "✕" : done ? "✓" : active ? "◐" : "○"}</span>
													<span>{id === "uninstall" ? t(labelKey) : t(labelKey)}</span>
													{active ? <span style={{ color: "var(--dsw-alias-label-tertiary)" }}>{t("selfUpdateRunningNow")}</span> : null}
													{step !== null && Number.isFinite(step.ms) ? <span style={{ color: "var(--dsw-alias-label-tertiary)", marginLeft: "auto" }}>{Math.round(step.ms / 100) / 10}s</span> : null}
												</div>
											);
										})}
									</div>
								) : null}
								{rehearsalReason && (rehearsal.phase === "fail" || rehearsal.phase === "unsupported") ? (
									<p data-mod-rehearse-reason="1" role="alert" style={{ margin: 0, fontSize: 12, lineHeight: "18px", color: "var(--dsw-alias-state-error-primary)", whiteSpace: "pre-wrap", wordBreak: "break-word", maxHeight: 140, overflowY: "auto" }}>{rehearsalReason}</p>
								) : null}
								{rehearsalLogs !== "" ? (
									<details data-mod-rehearse-log="1">
										<summary style={{ cursor: "pointer", fontSize: 11.5, color: "var(--dsw-alias-label-tertiary)" }}>{t("uninstallRehearseLog")}</summary>
										<pre style={{ margin: "4px 0 0", maxHeight: 140, overflow: "auto", fontSize: 11, whiteSpace: "pre-wrap", fontFamily: "var(--ds-font-family-code)" }}>{rehearsalLogs}</pre>
									</details>
								) : null}
							</div>
							<div style={{ display: "flex", gap: 8, alignItems: "center", justifyContent: "flex-end", flexWrap: "wrap" }}>
								{!pass ? (
									<span data-mod-rehearse-gate-reason="1" style={{ fontSize: 11.5, color: gateState === "unsupported" ? "var(--dsw-alias-state-error-primary)" : "var(--dsw-alias-label-tertiary)", lineHeight: "17px", flex: "1 1 auto" }}>
										{gateState === "running" ? t("uninstallRehearseRunning") : t(gateReasonKey)}
									</span>
								) : null}
								<button type="button" data-uninstall-confirm onClick={doUninstall} disabled={busy || !pass}
									title={pass ? t("uninstallConfirm") : t(gateReasonKey)}
									style={{ ...buttonStyle, background: pass ? "var(--dsw-alias-state-error-primary)" : "var(--dsw-alias-border-l2)", borderColor: pass ? "var(--dsw-alias-state-error-primary)" : "var(--dsw-alias-border-l2)", color: "#fff", fontWeight: 600, opacity: pass ? 1 : 0.55, cursor: pass ? "pointer" : "not-allowed", whiteSpace: "nowrap" }}>
									{busy ? t("uninstalling") : t("uninstallConfirm")}
								</button>
							</div>
						</>
					)}
				</>
			) : null}
			{report !== null ? (
				<div style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
					<p style={{ margin: 0, color: report.status === "removed" ? "var(--dsw-alias-state-success-primary, #22c55e)" : "var(--dsw-alias-state-error-primary)" }}>
						{report.status === "removed" ? "✓ " : report.status === "rolled-back" ? "↩ " : "✗ "}
						{t(`uninstallStatus${report.status}`)}: {report.message}
					</p>
					{report.status === "removed" ? (
						<>
							{report.verifyOk === true ? <p style={{ margin: 0, color: "var(--dsw-alias-state-success-primary, #22c55e)" }}>✓ {t("uninstallVerifyOk")}</p> : null}
							{report.removedPatchRows > 0 ? <p style={{ margin: 0 }}>{t("uninstallReportRows")}: {report.removedPatchRows}</p> : null}
							{report.dependentPackages.length > 0 ? <p style={{ margin: 0 }}>{t("uninstallReportCascade")}: {report.dependentPackages.join(", ")}</p> : null}
							{report.residuals.length > 0 ? <p style={{ margin: 0, color: "var(--dsw-alias-state-warning-primary, #f59e0b)" }}>{t("uninstallResiduals")}: {report.residuals.join(", ")}</p> : null}
						</>
					) : null}
					{/* 1.3.2：宿主闸门拒绝（rehearsal-required）时如实展示，并提示重新预演（不假装已卸载）。 */}
					{report.status === "rehearsal-required" ? (
						<p data-uninstall-rehearsal-required="1" style={{ margin: 0, color: "var(--dsw-alias-state-error-primary)", lineHeight: "17px" }}>{report.message ?? ""}</p>
					) : null}
					{/* L9：开机自启清理结果（仅卸载管理器自身时出现；失败/超时也如实展示） */}
					{autostartMeta !== null && autostart !== null ? (
						<p data-autostart-cleanup={autostart.status} style={{ margin: 0, color: autostartMeta.color, lineHeight: "17px" }}>
							{t("uninstallAutostartTitle")}: {t(autostartMeta.key)} —— {autostart.message}
						</p>
					) : null}
					{report.isSelf === true && report.status === "removed" ? (
						<p data-self-uninstalled="1" style={{ margin: 0, color: "var(--dsw-alias-state-warning-primary, #f59e0b)", lineHeight: "17px" }}>{t("uninstallSelfReport")}</p>
					) : null}
					<div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
						<button type="button" onClick={() => onDone(report.status === "removed")} style={buttonStyle}>{t("done")}</button>
					</div>
				</div>
			) : null}
		</div>
	);
}

/** 操作历史：最近 20 次操作，支持一键撤销。 */
function HistoryPanel({ operationHistory, undoOperation, onSnapshot, t, canUndo = true }) {
	const [operations, setOperations] = useState(null);
	const [busy, setBusy] = useState(null);
	const [feedback, setFeedback] = useState(null);
	const [tick, setTick] = useState(0);

	useEffect(() => {
		let current = true;
		operationHistory().then((result) => {
			if (current) setOperations(result.operations ?? []);
		}, (error) => {
			if (current) setFeedback({ severity: "error", message: error instanceof Error ? error.message : String(error) });
		});
		return () => {
			current = false;
		};
	}, [operationHistory, tick]);

	const doUndo = async (id) => {
		if (canUndo === false) return;
		setBusy(id);
		setFeedback(null);
		try {
			const result = await undoOperation(id);
			setFeedback({ severity: result.ok ? "success" : "warning", message: result.message });
			if (result.snapshot) onSnapshot(result.snapshot);
			setTick((v) => v + 1);
		} catch (error) {
			setFeedback({ severity: "error", message: error instanceof Error ? error.message : String(error) });
		} finally {
			setBusy(null);
		}
	};

	return (
		<div style={{ border: "1px solid var(--dsw-alias-border-l2)", background: "var(--dsw-alias-bg-layer-2)", borderRadius: 8, padding: "10px 12px", display: "flex", flexDirection: "column", gap: 8 }}>
			<div style={{ display: "flex", alignItems: "center", gap: 8 }}>
				<span style={{ fontSize: 13, fontWeight: 600 }}>{t("historyTitle")}</span>
				<span style={{ fontSize: 11, color: "var(--dsw-alias-label-tertiary)" }}>{t("historyHint")}</span>
				<button type="button" onClick={() => setTick((v) => v + 1)} disabled={busy !== null} style={linkButtonStyle}>{t("refresh")}</button>
			</div>
			{feedback ? <p role="alert" style={{ margin: 0, fontSize: 12, color: feedback.severity === "error" ? "var(--dsw-alias-state-error-primary)" : feedback.severity === "warning" ? "var(--dsw-alias-state-warning-primary, #f59e0b)" : "var(--dsw-alias-state-success-primary, #22c55e)" }}>{feedback.message}</p> : null}
			{operations === null ? <p style={{ margin: 0, fontSize: 12, color: "var(--dsw-alias-label-tertiary)" }}>{t("loading")}</p> : operations.length === 0 ? (
				<p style={{ margin: 0, fontSize: 12, color: "var(--dsw-alias-label-tertiary)" }}>{t("historyEmpty")}</p>
			) : (
				<ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 4, maxHeight: 320, overflow: "auto" }}>
					{operations.map((op) => (
						<li key={op.id} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, border: "1px solid var(--dsw-alias-border-l2)", background: "var(--dsw-alias-bg-layer-1)", borderRadius: 6, padding: "6px 8px" }}>
							<span style={{ flex: "1 1 auto", minWidth: 0 }}>
								<span style={{ fontWeight: 600 }}>{op.label}</span>
								{op.detail ? <span style={{ color: "var(--dsw-alias-label-tertiary)", marginLeft: 6 }}>{op.detail}</span> : null}
								<span style={{ display: "block", fontSize: 10.5, color: "var(--dsw-alias-label-tertiary)" }}>
									{op.at.slice(0, 16).replace("T", " ")} · {op.action}{op.undone ? ` · ${t("historyUndone")}` : ""}
								</span>
							</span>
							{canUndo !== false && op.undo && !op.undone ? (
								<button type="button" onClick={() => doUndo(op.id)} disabled={busy !== null}
									style={{ ...buttonStyle, flex: "none", color: "var(--dsw-alias-state-business-primary, #4f8cff)", borderColor: "var(--dsw-alias-state-business-primary, #4f8cff)" }}>
									{busy === op.id ? "…" : t("historyUndo")}
								</button>
							) : null}
						</li>
					))}
				</ul>
			)}
		</div>
	);
}

/** 场景方案：保存当前插件组合为命名场景，一键应用（应用前展示变更预览）。 */
function ScenarioPanel({ scenarioList, scenarioSave, scenarioUpdate, scenarioDelete, scenarioApply, onSnapshot, t, canWrite = true }) {
	const [scenarios, setScenarios] = useState(null);
	const [name, setName] = useState("");
	const [busy, setBusy] = useState(null);
	const [feedback, setFeedback] = useState(null);
	const [preview, setPreview] = useState(null);
	const [previewFor, setPreviewFor] = useState(null);
	const [applying, setApplying] = useState(null);

	const reload = () => scenarioList().then((result) => setScenarios(result.scenarios ?? []), (error) => setFeedback({ severity: "error", message: error instanceof Error ? error.message : String(error) }));

	useEffect(() => {
		reload();
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	const doSave = async () => {
		if (canWrite === false) return;
		setBusy("save");
		setFeedback(null);
		try {
			const result = await scenarioSave(name.trim());
			setScenarios(result.scenarios ?? []);
			setName("");
			setFeedback({ severity: "success", message: t("scenarioSaved") });
		} catch (error) {
			setFeedback({ severity: "error", message: error instanceof Error ? error.message : String(error) });
		} finally {
			setBusy(null);
		}
	};

	const applyPreview = async (scenario) => {
		if (canWrite === false) return;
		setBusy(`preview:${scenario.id}`);
		setFeedback(null);
		setPreviewFor(scenario.id);
		try {
			const result = await scenarioApply(scenario.id, true);
			const changed = (result.items ?? []).filter((i) => i.changed);
			setPreview(changed.length > 0 ? { scenario: result.scenarios?.find((s) => s.id === scenario.id) ?? scenario, items: changed } : null);
		} catch (error) {
			setFeedback({ severity: "error", message: error instanceof Error ? error.message : String(error) });
		} finally {
			setBusy(null);
		}
	};

	const doApply = async (scenario) => {
		if (canWrite === false) return;
		setApplying(scenario.id);
		setFeedback(null);
		try {
			const result = await scenarioApply(scenario.id, false);
			const changed = (result.items ?? []).filter((i) => i.status === "changed").length;
			const skipped = (result.items ?? []).filter((i) => i.status === "skipped").length;
			setScenarios(result.scenarios ?? []);
			if (result.snapshot) onSnapshot(result.snapshot);
			setPreview(null);
			setPreviewFor(null);
			setFeedback({ severity: changed > 0 ? "success" : "warning", message: `${t("scenarioApplied")}：${changed} 项切换${skipped > 0 ? `，${skipped} 项被保护跳过` : ""}。${changed > 0 ? t("restartHint") : ""}` });
		} catch (error) {
			setFeedback({ severity: "error", message: error instanceof Error ? error.message : String(error) });
		} finally {
			setApplying(null);
		}
	};

	const doDelete = async (scenario) => {
		if (canWrite === false) return;
		if (!window.confirm(`${t("scenarioDeleteConfirm")} ${scenario.name}？`)) return;
		setBusy(`delete:${scenario.id}`);
		try {
			const result = await scenarioDelete(scenario.id);
			setScenarios(result.scenarios ?? []);
		} catch (error) {
			setFeedback({ severity: "error", message: error instanceof Error ? error.message : String(error) });
		} finally {
			setBusy(null);
		}
	};

	return (
		<div style={{ border: "1px solid var(--dsw-alias-border-l2)", background: "var(--dsw-alias-bg-layer-2)", borderRadius: 8, padding: "10px 12px", display: "flex", flexDirection: "column", gap: 8 }}>
			<div style={{ display: "flex", alignItems: "center", gap: 8 }}>
				<span style={{ fontSize: 13, fontWeight: 600 }}>{t("scenarioTitle")}</span>
				<span style={{ fontSize: 11, color: "var(--dsw-alias-label-tertiary)" }}>{t("scenarioHint")}</span>
			</div>
			{canWrite !== false ? (
				<div style={{ display: "flex", gap: 6, alignItems: "center" }}>
					<input data-scenario-name-input="1" value={name} placeholder={t("scenarioName")} onChange={(e) => setName(e.currentTarget.value)} style={{ ...inputStyle, flex: "1 1 160px" }} />
					<button type="button" data-scenario-save="1" onClick={doSave} disabled={busy !== null || name.trim() === ""} style={buttonStyle}>{t("scenarioSave")}</button>
				</div>
			) : null}
			{feedback ? <p role="alert" style={{ margin: 0, fontSize: 12, color: feedback.severity === "error" ? "var(--dsw-alias-state-error-primary)" : feedback.severity === "warning" ? "var(--dsw-alias-state-warning-primary, #f59e0b)" : "var(--dsw-alias-state-success-primary, #22c55e)" }}>{feedback.message}</p> : null}
			{scenarios === null ? <p style={{ margin: 0, fontSize: 12, color: "var(--dsw-alias-label-tertiary)" }}>{t("loading")}</p> : scenarios.length === 0 ? (
				<p style={{ margin: 0, fontSize: 12, color: "var(--dsw-alias-label-tertiary)" }}>{t("scenarioEmpty")}</p>
			) : (
				<ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 6 }}>
					{scenarios.map((scenario) => (
						<li key={scenario.id} style={{ border: "1px solid var(--dsw-alias-border-l2)", background: "var(--dsw-alias-bg-layer-1)", borderRadius: 8, padding: "8px 10px", display: "flex", flexDirection: "column", gap: 6 }}>
							<div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
								<b style={{ fontSize: 13 }}>{scenario.name}</b>
								<span style={{ fontSize: 11, color: "var(--dsw-alias-label-tertiary)" }}>
									{t("scenarioCounts")}: {scenario.counts?.enabled ?? 0}/{scenario.counts?.disabled ?? 0} · {scenario.updatedAt.slice(0, 10)}
								</span>
								<span style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
									{canWrite !== false ? (
										<>
											{previewFor === scenario.id && preview === null && busy === `preview:${scenario.id}` ? (
												<span style={{ fontSize: 11, color: "var(--dsw-alias-label-tertiary)" }}>{t("scenarioCalculating")}</span>
											) : (
												<button type="button" data-scenario-apply={scenario.id} onClick={() => applyPreview(scenario)} disabled={busy !== null} style={buttonStyle}>{t("scenarioApply")}</button>
											)}
											<button type="button" data-scenario-update={scenario.id} onClick={() => scenarioUpdate(scenario.id).then((r) => setScenarios(r.scenarios ?? [])).catch((e) => setFeedback({ severity: "error", message: e.message }))} disabled={busy !== null}
												title={t("scenarioUpdateHint")} style={buttonStyle}>{t("scenarioUpdate")}</button>
											<button type="button" data-scenario-delete={scenario.id} onClick={() => doDelete(scenario)} disabled={busy !== null} style={{ ...buttonStyle, color: "var(--dsw-alias-state-error-primary)", borderColor: "var(--dsw-alias-state-error-primary)" }}>{t("scenarioDelete")}</button>
										</>
									) : null}
								</span>
							</div>
							{canWrite !== false && previewFor === scenario.id && preview !== null ? (
								<div data-scenario-preview={scenario.id} style={{ border: "1px dashed var(--dsw-alias-state-warning-primary, #f59e0b)", borderRadius: 6, padding: "6px 8px", display: "flex", flexDirection: "column", gap: 4 }}>
									<p style={{ margin: 0, fontSize: 11.5, fontWeight: 600, color: "var(--dsw-alias-state-warning-primary, #f59e0b)" }}>{t("scenarioPreviewTitle")}</p>
									{preview.items.map((item) => (
										<p key={item.configId} style={{ margin: 0, fontSize: 11.5 }}>
											<code style={{ fontFamily: "var(--ds-font-family-code)", fontSize: 11 }}>{item.configId}</code>
											{" "}{item.current ? t("statusEnabled") : t("statusDisabled")} → {item.enabled ? t("statusEnabled") : t("statusDisabled")}
											{item.protected ? <span style={{ color: "var(--dsw-alias-label-tertiary)", marginLeft: 6 }}>🔒 {item.reason ?? ""}</span> : null}
										</p>
									))}
									<div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
										<button type="button" data-scenario-apply-confirm={scenario.id} onClick={() => doApply(scenario)} disabled={applying !== null}
											// 填充式警告按钮：0.1.7 没有 warning 的「填充色」令牌，用更深的琥珀兜底，
										// 保证白字对比度（#b45309 on #fff ≈ 5.0:1），否则会退化成白字透明底
										style={{ ...buttonStyle, background: "var(--dsw-alias-state-warning-primary, #b45309)", color: "#fff", fontWeight: 600 }}>
											{applying === scenario.id ? t("scenarioApplying") : t("scenarioApplyConfirm")}
										</button>
										<button type="button" data-scenario-preview-cancel={scenario.id} onClick={() => { setPreview(null); setPreviewFor(null); }} disabled={applying !== null} style={buttonStyle}>{t("cancel")}</button>
									</div>
								</div>
							) : null}
						</li>
					))}
				</ul>
			)}
		</div>
	);
}

/** 市场每页条数（「加载更多」按这个步长累加）。 */
const MARKET_PAGE_SIZE = 20;
/** 管理器自身的 npm 包名（市场空态不给「从 npm 直装」自己：那等于把管理器换回 registry 旧版）。 */
const SELF_PACKAGE_NAME = "dsh-drydock";
/** 合法 npm 包名（与宿主 marketInstall 的 npm 校验同款语法）；市场空态直装兜底用。 */
const marketNpmNameRe = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

/**
 * W13（1.2.4）：自荐提示条「不再提示」的本地持久化。
 * 用 try/catch 包住：隐私模式 / localStorage 被禁用时降级为仅本次隐藏，不抛错。
 */
function readMarketPromoDismissed() {
	try {
		return typeof window !== "undefined" && window.localStorage?.getItem(MARKET_PROMO_STORAGE_KEY) === MARKET_PROMO_DISMISSED;
	} catch {
		return false;
	}
}

function persistMarketPromoDismissed() {
	try {
		if (typeof window !== "undefined" && window.localStorage) window.localStorage.setItem(MARKET_PROMO_STORAGE_KEY, MARKET_PROMO_DISMISSED);
	} catch {
		// 忽略：降级为仅本次隐藏
	}
}

/**
 * C-09：版本信息缺失时按宿主给的 reason 说清原因 ——
 * 「网络不可达，可重试」与「源里没有此插件/无更新」不能共用一句「版本未知」。
 */
function versionHint(t, entry) {
	if (entry.needsUpdate !== null || !entry.installedVersion) return "";
	if (entry.updateReason === "network" || entry.updateReason === "timeout") return ` (${t("versionNetworkError")})`;
	if (entry.updateReason === "not-found") return ` (${t("versionNotFound")})`;
	if (entry.updateReason === "backoff") return ` (${t("versionBackoff")})`;
	return ` (${t("versionUnknown")})`;
}

/** 条目是否已安装：npm 包名 / 目录名 / 仓库名 任一命中 profile 依赖或本次会话刚装。 */
function entryInstalled(item, installedNames, justInstalled) {
	if (justInstalled.has(item.name)) return true;
	if (typeof item.npm === "string" && (installedNames.has(item.npm) || justInstalled.has(item.npm))) return true;
	if (installedNames.has(item.name)) return true;
	const repo = /^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\/tree\/.+)?\/?$/.exec(item.url || "");
	if (repo !== null && installedNames.has(repo[1].split("/")[1])) return true;
	return false;
}

/**
 * 插件市场面板（1.1.6 重构）：**搜索栏 + 结果**，不再预加载「精选目录」。
 *
 * 目录只覆盖一个子集（管理器自身都不在里头）、还要一次拉全量；而 DSH 插件基本都在 npm 上并统一打
 * `dsh-plugin` 关键词 —— 所以改成输入即搜（宿主 `marketSearch` 查 registry 搜索 API），结果分页加载。
 */
// 1.2.5（P2-10 C6）：memo 化 —— 父组件进度 tick 重渲染时，只要 props 引用没变就不重跑市场列表。
// 1.2.5（P2-10）：内层 memo 化，外层保留普通函数导出（测试/element 校验要求 typeof MarketPanel === "function"，
// React.memo 返回的是对象；外层包装只做一次浅 props 转发，内层按浅比较跳过重渲染）。
const MarketPanelInner = React.memo(function MarketPanelInner({ marketSearch, marketInstall, marketRehearse, marketRehearseStatus, marketCommitInstall, marketRehearseSupport, busy, t, entries, initialQuery = "", restartHarness, addActionsToggle = null, addActionsPanel = null }) {
	const [query, setQuery] = useState(initialQuery);
	const [debounced, setDebounced] = useState(initialQuery.trim());
	const [result, setResult] = useState({ items: [], hasMore: false, source: null, notice: null });
	const [loadError, setLoadError] = useState(null);
	const [loading, setLoading] = useState(false);
	// 刷新按钮反馈：搜索完成后的耗时/条数提示（与插件页「检查更新完成」同风格）。
	const [searchFeedback, setSearchFeedback] = useState(null);
	const [confirmEntry, setConfirmEntry] = useState(null);
	const [installing, setInstalling] = useState(null);
	// W14（1.2.4）：市场安装预演对话框 —— 目标与「预演中」名字（卡片禁用并显示「预演中…」）。
	const [rehearseTarget, setRehearseTarget] = useState(null);
	const [rehearsingName, setRehearsingName] = useState(null);
	const rehearsalSupport = typeof marketRehearseSupport === "function" ? marketRehearseSupport() : null;
	const canRehearse = typeof marketRehearse === "function"
		&& typeof marketRehearseStatus === "function"
		&& typeof marketCommitInstall === "function"
		&& (rehearsalSupport === null || rehearsalSupport.available !== false);
	const rehearsalUnavailableReason = rehearsalSupport?.available === false ? rehearsalSupport.reason : null;
	const [justInstalled, setJustInstalled] = useState(() => new Set());
	const [feedback, setFeedback] = useState(null);
	const reqId = useRef(0);
	// 卸载守护：面板用 key 重挂载很频繁，卸载后不再 setState（避免无意义的重渲染/告警）
	const alive = useRef(true);
	useEffect(() => () => { alive.current = false; }, []);
	// W13（1.2.4）：自荐/求 Star 提示条 —— ✕ 仅本次隐藏；「不再提示」写 localStorage 持久隐藏。
	const [promoSessionHidden, setPromoSessionHidden] = useState(false);
	const [promoDismissed, setPromoDismissed] = useState(() => readMarketPromoDismissed());
	const showPromo = !promoSessionHidden && !promoDismissed;

	const installedNames = useMemo(() => {
		const names = new Set();
		for (const entry of entries || []) {
			if (entry.packageName) names.add(entry.packageName);
		}
		return names;
	}, [entries]);

	// 输入防抖 300ms：按键时不打网络，停手才搜（与列表搜索同一手感）。
	useEffect(() => {
		const timer = setTimeout(() => setDebounced(query.trim()), 300);
		return () => clearTimeout(timer);
	}, [query]);
	// 1.2.5（P2-10 C6）：面板 key 改为稳定值后，外部「查看市场」带新关键词进来要同步到输入框。
	const appliedInitialQueryRef = useRef(initialQuery);
	useEffect(() => {
		if (appliedInitialQueryRef.current === initialQuery) return;
		appliedInitialQueryRef.current = initialQuery;
		setQuery(initialQuery);
		setDebounced(initialQuery.trim());
	}, [initialQuery]);

	const runSearch = async (text, from = 0) => {
		const q = text.trim();
		if (q === "") {
			setResult({ items: [], hasMore: false, source: null, notice: null });
			setLoadError(null);
			setLoading(false);
			setSearchFeedback(null);
			return;
		}
		if (typeof marketSearch !== "function") {
			setLoadError(t("marketUnavailable"));
			return;
		}
		const id = ++reqId.current;
		const startedAt = Date.now();
		setLoading(true);
		setLoadError(null);
		setSearchFeedback(null);
		try {
			const hit = await marketSearch(q, { size: MARKET_PAGE_SIZE, from });
			if (id !== reqId.current || !alive.current) return; // 已有更新的查询 / 组件已卸载 → 丢弃
			const items = Array.isArray(hit?.items) ? hit.items : [];
			if (from === 0) {
				const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
				setSearchFeedback({ severity: "success", message: `${t("marketSearchDone")}（${seconds}s，${items.length}）` });
			}
			setResult((prev) => {
				// 追加时按包名去重（兜底源没有 offset，重复拉同一批时不至于刷出一屏重复行）
				const merged = from === 0 ? items : [...prev.items];
				if (from !== 0) {
					const seen = new Set(merged.map((item) => item.name));
					for (const item of items) {
						const key = item?.name ?? "";
						if (key !== "" && seen.has(key)) continue;
						seen.add(key);
						merged.push(item);
					}
				}
				return {
					source: hit?.source ?? null,
					// notice 保留首个非空的那条（第一页的降级提示不该被后续页覆盖掉）
					notice: hit?.notice ?? prev.notice ?? null,
					hasMore: hit?.hasMore === true,
					items: merged
				};
			});
		} catch (error) {
			if (id !== reqId.current || !alive.current) return;
			setLoadError(error instanceof Error ? error.message : String(error));
		} finally {
			if (id === reqId.current && alive.current) setLoading(false);
		}
	};

	useEffect(() => {
		void runSearch(debounced, 0);
		// 只有防抖后的关键词变化才重搜
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [debounced]);

	const hasMore = result.hasMore;

	// 1.1.6 修复：registry 上搜不到的 npm 包（如未收录的插件）给「npm 直装」兜底——
	// marketInstall 本就接受任意合法 npm 名，装后仍过 dsh 清单校验（非插件自动移除）。
	const installDirectNpm = async () => {
		const name = query.trim();
		if (canRehearse) {
			// 新宿主：走安装预演（隔离装起一次 → 通过后才提交同一份制品）。
			setConfirmEntry(null);
			setFeedback(null);
			setRehearseTarget({ name, npm: name, url: "" });
			return;
		}
		// 旧宿主：没有预演 RPC，明确提示后回退直装，不假装预演。
		setInstalling(name);
		setFeedback(null);
		try {
			const hit = await marketInstall({ name, npm: name, url: "" }, false);
			const severity = hit.status === "installed" ? "success" : hit.status === "already-installed" ? "warning" : "error";
			const base = hit.message ?? hit.status;
			setFeedback({ severity, message: rehearsalUnavailableReason ? `${rehearsalUnavailableReason}\n${base}` : base });
			if (hit.status === "installed") {
				setJustInstalled((prev) => {
					const next = new Set(prev);
					next.add(hit.packageName ?? name);
					return next;
				});
			}
		} catch (error) {
			setFeedback({ severity: "error", message: error instanceof Error ? error.message : String(error) });
		} finally {
			setInstalling(null);
		}
	};

	const install = async (item) => {
		if (canRehearse) {
			// 新宿主：打开安装预演对话框（确认安装之后）。
			setConfirmEntry(null);
			setFeedback(null);
			setRehearseTarget({ name: item.name, npm: item.npm, url: item.repository ?? item.homepage ?? "" });
			return;
		}
		// 旧宿主：没有预演 RPC，明确提示后回退直装。
		setInstalling(item.name);
		setFeedback(null);
		try {
			const hit = await marketInstall({ name: item.name, npm: item.npm, url: item.repository ?? item.homepage ?? "" }, false);
			const severity = hit.status === "installed" ? "success" : hit.status === "already-installed" ? "warning" : "error";
			const base = hit.message ?? hit.status;
			setFeedback({ severity, message: rehearsalUnavailableReason ? `${rehearsalUnavailableReason}\n${base}` : base });
			if (hit.status === "installed") {
				setJustInstalled((prev) => {
					const next = new Set(prev);
					next.add(hit.packageName ?? item.name);
					next.add(item.name);
					return next;
				});
				setConfirmEntry(null);
			}
		} catch (error) {
			setFeedback({ severity: "error", message: error instanceof Error ? error.message : String(error) });
		} finally {
			setInstalling(null);
		}
	};

	return (
		<div style={{
			border: "1px solid var(--dsw-alias-border-l2)",
			background: "var(--dsw-alias-bg-layer-2)",
			borderRadius: 8,
			padding: "10px 12px",
			display: "flex",
			flexDirection: "column",
			gap: 8
		}}>
			{showPromo ? (
				<div data-market-promo role="note" style={{
					display: "flex",
					alignItems: "center",
					gap: 8,
					flexWrap: "wrap",
					border: "1px solid var(--dsw-alias-border-l2)",
					background: "var(--dsw-alias-bg-layer-1)",
					borderRadius: 8,
					padding: "6px 10px"
				}}>
					<span style={{ flex: "1 1 200px", minWidth: 0, fontSize: 11.5, color: "var(--dsw-alias-label-secondary, var(--dsw-alias-label-primary))" }}>{t("marketPromoText")}</span>
					<a href={DRYDOCK_README_URL} target="_blank" rel="noopener noreferrer"
						style={{ fontSize: 11, flex: "none", color: "var(--dsw-alias-state-business-primary, #4f8cff)" }}>{t("marketPromoReadme")}</a>
					<a href={DRYDOCK_REPO_URL} target="_blank" rel="noopener noreferrer"
						style={{ fontSize: 11, flex: "none", color: "var(--dsw-alias-state-business-primary, #4f8cff)" }}>{t("marketPromoGithub")}</a>
					<button type="button" onClick={() => { persistMarketPromoDismissed(); setPromoDismissed(true); }}
						style={{ ...buttonStyle, flex: "none", fontSize: 11, height: 24 }}>{t("marketPromoDismissForever")}</button>
					<button type="button" aria-label={t("marketPromoDismissSession")} title={t("marketPromoDismissSession")}
						onClick={() => setPromoSessionHidden(true)}
						style={{ ...buttonStyle, flex: "none", width: 24, height: 24, padding: 0, display: "grid", placeItems: "center" }}>✕</button>
				</div>
			) : null}
			<div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
				<span style={{ fontSize: 13, fontWeight: 600 }}>{t("marketTitle")}</span>
				<input
					type="search"
					value={query}
					placeholder={t("marketSearch")}
					onChange={(e) => setQuery(e.currentTarget.value)}
					style={{
						boxSizing: "border-box",
						flex: "1 1 240px",
						height: 30,
						border: "1px solid var(--dsw-alias-border-l2)",
						background: "var(--dsw-alias-bg-layer-1)",
						color: "var(--dsw-alias-label-primary)",
						borderRadius: 6,
						padding: "0 10px",
						fontSize: 12,
						font: "inherit"
					}}
				/>
				<button type="button" data-market-refresh onClick={() => void runSearch(query, 0)} disabled={busy || loading}
					title={loading ? t("marketLoading") : t("marketSearchRun")} style={{ ...buttonStyle, height: 30, display: "grid", placeItems: "center" }}>{loading ? "…" : "↻"}</button>
				{/* 1.3.0（用户 16:xx 拍板）：0.3 的 plugins.add.actions 从「全部插件」工具条挪到「获取插件」页签，
				   折叠按钮与市场搜索同一行，展开卡片在提示行下方。 */}
				{addActionsToggle}
			</div>
			<p className="muted" style={{ margin: 0, fontSize: 11, color: "var(--dsw-alias-label-tertiary)" }}>{t("marketHint")}</p>
			{addActionsPanel}
			{feedback ? <p role="alert" style={{ margin: 0, fontSize: 12, whiteSpace: "pre-wrap", color: feedback.severity === "error" ? "var(--dsw-alias-state-error-primary)" : feedback.severity === "warning" ? "var(--dsw-alias-state-warning-primary, #f59e0b)" : "var(--dsw-alias-state-success-primary, #22c55e)" }}>{feedback.message}</p> : null}
			{searchFeedback !== null ? (
				<p data-market-refresh-feedback role="status" style={{ margin: 0, fontSize: 12, color: searchFeedback.severity === "error" ? "var(--dsw-alias-state-error-primary)" : "var(--dsw-alias-state-success-primary, #22c55e)" }}>{searchFeedback.message}</p>
			) : null}
			{loadError ? (
				<p style={{ margin: 0, fontSize: 12, color: "var(--dsw-alias-state-error-primary)" }}>
					{t("marketLoadFail")}: {loadError}
					<button type="button" onClick={() => void runSearch(query, 0)} style={{ ...buttonStyle, marginLeft: 8 }}>{t("marketRetry")}</button>
				</p>
			) : null}
			{result.notice ? <p style={{ margin: 0, fontSize: 11.5, color: "var(--dsw-alias-state-warning-primary, #f59e0b)" }}>{result.notice}</p> : null}
			{loading && !loadError ? (
				<p data-market-loading style={{ margin: 0, fontSize: 12, color: "var(--dsw-alias-label-tertiary)" }}>
					{debounced !== "" ? t("marketLoadingFor").replace("{q}", debounced) : t("marketLoading")}
				</p>
			) : null}
			{!loading && debounced === "" && !loadError ? (
				<p style={{ margin: 0, fontSize: 12, color: "var(--dsw-alias-label-tertiary)" }}>{t("marketIdle")}</p>
			) : null}
			{!loading && debounced !== "" && result.items.length === 0 && !loadError ? (
				<div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
					<p style={{ margin: 0, fontSize: 12, color: "var(--dsw-alias-label-tertiary)" }}>{t("marketEmpty")}</p>
					{installedNames.has(debounced) ? (
						<p data-market-installed-hint style={{ margin: 0, fontSize: 12, color: "var(--dsw-alias-label-tertiary)" }}>
							{t("marketEmptyInstalled").replace("{q}", debounced)}
						</p>
					) : null}
					{/* 已装的包仍给「从 npm 直装」（重装/换版是合理诉求）；只有管理器自身例外 ——
					    从 npm 装 dsh-drydock 等于把管理器换回 registry 上的旧版。 */}
					{debounced !== SELF_PACKAGE_NAME && marketNpmNameRe.test(debounced) ? (
						<div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
							<span style={{ fontSize: 12, color: "var(--dsw-alias-label-secondary, var(--dsw-alias-label-primary))" }}>
								{t("marketDirectNpmHint")} <code style={{ font: "inherit" }}>{debounced}</code>
							</span>
							<button type="button" onClick={installDirectNpm} disabled={busy || installing !== null || rehearseTarget !== null}
								style={{ ...buttonStyle, fontWeight: 600 }}>
								{rehearsingName === debounced ? t("marketRehearsing") : installing === debounced ? "…" : t("marketDirectNpm")}
							</button>
						</div>
					) : null}
				</div>
			) : null}
			{result.items.length > 0 ? (
				<div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 440, overflow: "auto" }}>
					{result.items.map((item) => {
						const installed = entryInstalled(item, installedNames, justInstalled);
						const confirming = confirmEntry === item.name && installing !== item.name;
						const link = marketLinkForItem(item);
						return (
							<div key={item.name} style={{ display: "flex", alignItems: "center", gap: 10, border: "1px solid var(--dsw-alias-border-l2)", background: "var(--dsw-alias-bg-layer-1)", borderRadius: 8, padding: "8px 10px" }}>
								<div style={{ flex: "1 1 auto", minWidth: 0 }}>
									<span style={{ display: "flex", alignItems: "baseline", gap: 6, flexWrap: "wrap" }}>
										<strong style={{ fontSize: 12.5 }}>{item.name}</strong>
										{item.version ? <span style={{ fontSize: 11, color: "var(--dsw-alias-label-tertiary)" }}>v{item.version}</span> : null}
										{item.publisher ? <span style={{ fontSize: 11, color: "var(--dsw-alias-label-tertiary)" }}>@{item.publisher}</span> : null}
										{item.stars !== null && item.stars !== undefined ? <span style={{ fontSize: 11, color: "var(--dsw-alias-label-tertiary)" }}>★ {item.stars}</span> : null}
										{item.updatedAt ? <span style={{ fontSize: 11, color: "var(--dsw-alias-label-tertiary)" }}>{t("marketUpdated")} {item.updatedAt}</span> : null}
									</span>
									{item.description ? <p style={{ margin: "2px 0 0", fontSize: 12, color: "var(--dsw-alias-label-secondary)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{item.description}</p> : null}
									{Array.isArray(item.keywords) && item.keywords.length > 0 ? (
										<p style={{ margin: "2px 0 0", fontSize: 10.5, color: "var(--dsw-alias-label-tertiary)" }}>{item.keywords.slice(0, 4).join(" · ")}</p>
									) : null}
								</div>
								{link !== null ? (
									<a href={link.href} target="_blank" rel="noopener noreferrer"
										data-market-link={link.labelKind} data-market-link-source={link.source}
										title={t("marketLinkSource").replace("{source}", link.source)}
										style={{ fontSize: 11, color: "var(--dsw-alias-state-business-primary, #4f8cff)", flex: "none", whiteSpace: "nowrap" }}>
										{t(link.labelKind === "github" ? "marketReadme" : link.labelKind === "repo" ? "marketRepo" : link.labelKind === "homepage" ? "marketHomepage" : "marketNpmPage")}
									</a>
								) : null}
								{installed ? (
									<span style={{ fontSize: 11, color: "var(--dsw-alias-state-success-primary, #22c55e)", flex: "none", whiteSpace: "nowrap" }}>✓ {t("marketInstalledBadge")}</span>
								) : rehearsingName === item.name ? (
									<button type="button" disabled style={{ ...buttonStyle, flex: "none", fontWeight: 600, opacity: 0.6 }}>{t("marketRehearsing")}</button>
								) : installing === item.name ? (
									<button type="button" disabled style={{ ...buttonStyle, flex: "none", fontWeight: 600, opacity: 0.6 }}>{t("marketInstalling")}</button>
								) : confirming ? (
									<button type="button" onClick={() => install(item)} disabled={busy || installing !== null || rehearseTarget !== null}
										style={{ ...buttonStyle, flex: "none", fontWeight: 700, color: "#fff", background: "var(--dsw-alias-state-error-primary, #d64541)", borderColor: "var(--dsw-alias-state-error-primary, #d64541)" }}>
										{t("marketConfirmInstall")}
									</button>
								) : (
									<button type="button" onClick={() => setConfirmEntry(item.name)} disabled={busy || installing !== null || rehearseTarget !== null}
										style={{ ...buttonStyle, flex: "none", fontWeight: 600, color: "var(--dsw-alias-state-business-primary, #4f8cff)", borderColor: "var(--dsw-alias-state-business-primary, #4f8cff)" }}>
										{t("marketInstall")}
									</button>
								)}
							</div>
						);
					})}
				</div>
			) : null}
			{hasMore && !loading ? (
				<button type="button" onClick={() => void runSearch(debounced, result.items.length)} disabled={busy}
					style={{ ...buttonStyle, alignSelf: "center" }}>
					{t("marketMore")}
				</button>
			) : null}
			{rehearseTarget !== null ? (
				<ShadowUpdateDialog
					mode="install"
					target={rehearseTarget}
					t={t}
					marketRehearse={marketRehearse}
					marketRehearseStatus={marketRehearseStatus}
					marketCommitInstall={marketCommitInstall}
					restartHarness={restartHarness}
					onPhaseChange={(phase) => { setRehearsingName(phase === "shadow" ? rehearseTarget.name : null); }}
					onClose={() => { setRehearsingName(null); setRehearseTarget(null); }}
					onInstalled={(hit) => {
						setFeedback({ severity: hit.status === "installed" ? "success" : "warning", message: hit.message ?? hit.status });
						setJustInstalled((prev) => {
							const next = new Set(prev);
							next.add(hit.packageName ?? rehearseTarget.name);
							next.add(rehearseTarget.name);
							return next;
						});
						// 不自动关窗：done 阶段还要展示「重启引擎生效」入口（W14 改造）。
					}}
				/>
			) : null}
		</div>
	);
});

function MarketPanel(props) {
	return <MarketPanelInner {...props} />;
}

const chipStyle = {
	height: 26,
	fontSize: 11.5,
	borderRadius: 999,
	border: "1px solid var(--dsw-alias-border-l2)",
	background: "var(--dsw-alias-bg-layer-1)",
	color: "var(--dsw-alias-label-secondary)",
	padding: "0 12px",
	cursor: "pointer"
};
const chipOnStyle = {
	borderColor: "var(--dsw-alias-state-business-primary, #4f8cff)",
	color: "var(--dsw-alias-state-business-primary, #4f8cff)",
	fontWeight: 600
};

/** 更新源管理面板。 */
function SourcesPanel({ sources, save, busy, t }) {
	const [draft, setDraft] = useState(sources);
	const [newName, setNewName] = useState("");
	const [newUrl, setNewUrl] = useState("");

	useEffect(() => {
		setDraft(sources);
	}, [sources]);

	const setEnabled = (index, enabled) => {
		setDraft((current) => current.map((s, i) => (i === index ? { ...s, enabled } : s)));
	};
	// 1.0.3 A 报告 S1：信任升级必须是显式动作 —— 「权威」「允许明文」两个勾选只作用于自定义源；
	// 服务端仍会按 URL 白名单重算（内置源恒为权威），这里只是把用户意图提交上去。
	const setAuthoritative = (index, authoritative) => {
		setDraft((current) => current.map((s, i) => (i === index ? { ...s, authoritative } : s)));
	};
	const setAllowInsecure = (index, allowInsecure) => {
		setDraft((current) => current.map((s, i) => (i === index ? { ...s, allowInsecure } : s)));
	};
	const removeAt = (index) => {
		setDraft((current) => current.filter((_, i) => i !== index));
	};
	const addSource = () => {
		const url = newUrl.trim();
		if (!url || !/^https?:\/\//.test(url)) return;
		let type = "registry";
		if (/^https?:\/\/github\.com\//.test(url)) type = "github";
		setDraft((current) => [...current, { name: newName.trim() || url, url, enabled: true, official: false, authoritative: false, allowInsecure: false, type }]);
		setNewName("");
		setNewUrl("");
	};
	const resetDefaults = () => {
		// 1.0.2 起默认源不再包含 dshfind —— 它用"搜索 GitHub topic 的第一个同名仓库"决定来源，
		// 是累积性供应链风险（CWE-494），已从宿主实现中移除；这里同步去掉，避免"恢复了但少一项"。
		setDraft([
			{ name: "官方源 (npm)", url: "https://registry.npmjs.org", enabled: true, official: true, authoritative: true, type: "registry" },
			{ name: "GitHub 官方仓库", url: "https://github.com/deepseek-ai/deepseek-harness", enabled: false, official: false, authoritative: false, type: "github" },
			{ name: "npmmirror 镜像", url: "https://registry.npmmirror.com", enabled: false, official: true, authoritative: true, type: "registry" }
		]);
	};

	return (
		<div style={{
			border: "1px solid var(--dsw-alias-border-l2)",
			background: "var(--dsw-alias-bg-layer-2)",
			borderRadius: 8,
			padding: "10px 12px",
			display: "flex",
			flexDirection: "column",
			gap: 8
		}}>
			<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
				<span style={{ fontSize: 13, fontWeight: 600 }}>{t("sourcesTitle")}</span>
				<button type="button" onClick={resetDefaults} style={linkButtonStyle}>{t("resetSources")}</button>
			</div>
			<p style={{ margin: 0, fontSize: 12, color: "var(--dsw-alias-label-tertiary)", lineHeight: "18px" }}>{t("sourcesHint")}</p>
			{draft.length === 0 ? <p style={{ margin: 0, fontSize: 12, color: "var(--dsw-alias-state-error-primary)" }}>{t("noSources")}</p> : null}
			<ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 4 }}>
				{draft.map((source, index) => (
					<li key={index} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12 }}>
						<label style={{ display: "inline-flex", alignItems: "center", gap: 4, flex: "none", cursor: "pointer" }}>
							<input type="checkbox" checked={source.enabled} onChange={(e) => setEnabled(index, e.currentTarget.checked)} />
							{t("enabled")}
						</label>
						<span style={{ fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", maxWidth: 180 }} title={source.name}>
							{source.name}
							{source.official ? <em style={{ fontStyle: "normal", fontSize: 10, color: "var(--dsw-alias-state-business-primary, #4f8cff)", marginLeft: 4 }}>{t("official")}</em> : null}
							{!source.official && source.authoritative ? <em style={{ fontStyle: "normal", fontSize: 10, color: "var(--dsw-alias-state-business-primary, #4f8cff)", marginLeft: 4 }}>{t("authoritative")}</em> : null}
							{source.insecure ? <em title={source.note ?? t("plaintextFallbackHint")} style={{ fontStyle: "normal", fontSize: 10, color: "var(--dsw-alias-state-warning-primary, #b8860b)", marginLeft: 4 }}>{source.official || source.authoritative ? t("plaintextAuthoritative") : t("plaintextFallback")}</em> : null}
							{source.type === "github" ? <em style={{ fontStyle: "normal", fontSize: 10, color: "var(--dsw-alias-label-tertiary)", marginLeft: 4 }}>GitHub</em> : null}
						</span>
						<code style={{ flex: "1 1 auto", fontFamily: "var(--ds-font-family-code)", fontSize: 11, color: "var(--dsw-alias-label-secondary)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{source.url}</code>
						{!source.official ? (
							<label title={t("authoritativeHint")} style={{ display: "inline-flex", alignItems: "center", gap: 4, flex: "none", cursor: "pointer", fontSize: 11 }}>
								<input type="checkbox" checked={source.authoritative === true} onChange={(e) => setAuthoritative(index, e.currentTarget.checked)} />
								{t("authoritative")}
							</label>
						) : null}
						{!source.official && source.insecure ? (
							<label title={t("allowInsecureHint")} style={{ display: "inline-flex", alignItems: "center", gap: 4, flex: "none", cursor: "pointer", fontSize: 11 }}>
								<input type="checkbox" checked={source.allowInsecure === true} onChange={(e) => setAllowInsecure(index, e.currentTarget.checked)} />
								{t("allowInsecure")}
							</label>
						) : null}
						<button type="button" onClick={() => removeAt(index)} style={linkButtonStyle} disabled={busy}>{t("remove")}</button>
					</li>
				))}
			</ul>
			<div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
				<input value={newName} placeholder={t("sourceName")} onChange={(e) => setNewName(e.currentTarget.value)}
					style={inputStyle} />
				<input value={newUrl} placeholder={t("sourceUrl")} onChange={(e) => setNewUrl(e.currentTarget.value)}
					style={{ ...inputStyle, flex: "1 1 220px" }} />
				<button type="button" onClick={addSource} style={buttonStyle}>{t("addSource")}</button>
			</div>
			<div style={{ display: "flex", justifyContent: "flex-end" }}>
				<button type="button" onClick={() => save(draft)} disabled={busy}
					style={{ ...buttonStyle, background: "var(--dsw-alias-state-business-primary, #4f8cff)", color: "#fff", fontWeight: 600 }}>
					{t("saveSources")}
				</button>
			</div>
		</div>
	);
}

/**
 * 1.2.0（B2）：把自更新回执压成一行人话。
 * 字段全部按「有就显示、没有就跳过」处理：宿主可能来自旧版本（旧宿主根本没有 receipt 字段），
 * 也可能回执是旧 schema（字段不全）。这里**不抛**，缺字段只影响那一句。
 */
function selfUpdateReceiptText(receipt, t) {
	if (!receipt || typeof receipt !== "object") return "";
	const from = typeof receipt.from === "string" ? receipt.from : "?";
	const to = typeof receipt.to === "string" ? receipt.to : "?";
	const parts = [t("selfUpdateReceiptLine").replace("{from}", from).replace("{to}", to)];
	if (typeof receipt.downtimeMs === "number" && Number.isFinite(receipt.downtimeMs)) {
		parts.push(t("selfUpdateReceiptDowntime").replace("{s}", (receipt.downtimeMs / 1000).toFixed(1)));
	}
	const rollback = receipt.rollback && typeof receipt.rollback === "object" ? receipt.rollback : null;
	if (rollback && rollback.applied === true) parts.push(t("selfUpdateReceiptRolledBack").replace("{to}", String(rollback.to ?? from)));
	else parts.push(t("selfUpdateReceiptRollbackPoint").replace("{v}", from));
	if (receipt.shadow && typeof receipt.shadow === "object") {
		if (receipt.shadow.cleanup === "skipped") parts.push(t("selfUpdateReceiptShadowSkipped"));
		else if (receipt.shadow.ok === true) parts.push(t("selfUpdateReceiptShadowPassed"));
		else if (receipt.shadow.ok === false) parts.push(t("selfUpdateReceiptShadowFailed"));
	}
	if (typeof receipt.bypass === "string" && receipt.bypass !== "") parts.push(t("selfUpdateReceiptBypass").replace("{why}", receipt.bypass));
	return parts.join(" · ");
}

const buttonStyle = {
	border: "1px solid var(--dsw-alias-border-l2)",
	color: "var(--dsw-alias-label-primary)",
	font: "inherit",
	cursor: "pointer",
	background: "transparent",
	borderRadius: 6,
	padding: "4px 10px",
	fontSize: 12
};

const linkButtonStyle = {
	border: "none",
	background: "none",
	color: "var(--dsw-alias-state-business-primary, #4f8cff)",
	font: "inherit",
	fontSize: 12,
	cursor: "pointer",
	// 2026-12-10 体检：原 padding 2px 4px 让「全部展开/全部收起」实际只有 20px 高，低于 24px 点击区。
	padding: "5px 8px"
};

const inputStyle = {
	boxSizing: "border-box",
	height: 30,
	border: "1px solid var(--dsw-alias-border-l2)",
	background: "var(--dsw-alias-bg-layer-1)",
	color: "var(--dsw-alias-label-primary)",
	borderRadius: 6,
	padding: "0 10px",
	fontSize: 12,
	font: "inherit",
	flex: "1 1 140px"
};

/**
 * drydock 品牌 mark（素材源 docs/images/logo-mark.svg）：鲸形 + 货箱全部 currentColor，
 * 内联时跟随文字色 / CSS 变量主题自适应（眼睛是路径镂空，透页面背景）。
 * 注意：不要引入第三种颜色；favicon 用徽章版（currentColor 在 favicon 里会解析成黑色）。
 */
function DrydockLogoMark({ size = 18 }) {
	const whalePath = "M23.748 4.651c-.254-.124-.364.113-.512.233-.051.04-.094.09-.137.137-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.155-.708-.311-.955-.65-.172-.24-.219-.509-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.094.172.187.129.323-.082.28-.18.553-.266.833-.055.179-.137.218-.328.14a5.5 5.5 0 0 1-1.737-1.179c-.857-.828-1.631-1.743-2.597-2.46a12 12 0 0 0-.689-.47c-.985-.957.13-1.743.387-1.836.27-.098.094-.433-.778-.428-.872.003-1.67.295-2.687.685a3 3 0 0 1-.465.136 9.6 9.6 0 0 0-2.883-.101c-1.885.21-3.39 1.1-4.497 2.622C.082 8.776-.231 10.854.152 13.02c.403 2.284 1.568 4.175 3.36 5.653 1.857 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.132-.284 4.994-1.86.47.234.962.328 1.78.398.629.058 1.235-.031 1.705-.129.735-.155.684-.836.418-.961-2.155-1.004-1.682-.595-2.112-.926 1.095-1.295 2.768-3.598 3.284-6.733.05-.346.115-.834.108-1.114-.004-.171.035-.238.23-.257a4.2 4.2 0 0 0 1.545-.475c1.397-.763 1.96-2.016 2.093-3.517.02-.23-.004-.467-.247-.588M11.58 18.168c-2.088-1.642-3.101-2.183-3.52-2.16-.39.024-.32.472-.234.763.09.288.207.487.371.74.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.168-1.361-.801-2.5-1.86-3.301-3.306-.775-1.393-1.225-2.888-1.299-4.482-.02-.385.094-.522.477-.592a4.7 4.7 0 0 1 1.53-.038c2.131.311 3.946 1.264 5.467 2.774.868.86 1.525 1.887 2.202 2.89.72 1.066 1.494 2.082 2.48 2.915.348.291.626.513.892.677-.802.09-2.14.109-3.055-.615zm1.001-6.44a.306.306 0 0 1 .415-.287.3.3 0 0 1 .113.074.3.3 0 0 1 .086.214c0 .17-.136.307-.308.307a.303.303 0 0 1-.306-.307m3.11 1.596c-.2.081-.4.151-.591.16a1.25 1.25 0 0 1-.798-.254c-.274-.23-.47-.358-.551-.758a1.7 1.7 0 0 1 .015-.588c.07-.327-.007-.537-.238-.727-.188-.156-.426-.199-.689-.199a.6.6 0 0 1-.254-.078.253.253 0 0 1-.114-.358 1 1 0 0 1 .192-.21c.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.392.451.462.576.685.915.176.264.336.536.446.848.066.194-.02.353-.25.45";
	return (
		<svg className="drydock-logo-mark" width={size} height={size} viewBox="0 0 64 64" fill="currentColor" role="img" aria-label="drydock logo" style={{ flex: "none", verticalAlign: "-0.15em" }}>
			<g transform="translate(9.5,14) scale(1.85)">
				<path d={whalePath} />
			</g>
			<g>
				<rect x="19" y="16.5" width="6.2" height="5.5" rx="0.5" />
				<rect x="26.4" y="16.5" width="6.2" height="5.5" rx="0.5" />
				<rect x="19" y="9.8" width="6.2" height="5.5" rx="0.5" />
			</g>
		</svg>
	);
}

/** 本地化文案。 */
/** 侧边栏标签图标（框架传 { size, active }）。 */
function PanelIcon(props) {
	const size = (props && props.size) || 18;
	return (
		<svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
			<rect x="3.5" y="3.5" width="7" height="7" rx="1.6" />
			<rect x="13.5" y="3.5" width="7" height="7" rx="1.6" />
			<rect x="3.5" y="13.5" width="7" height="7" rx="1.6" />
			<rect x="13.5" y="13.5" width="7" height="7" rx="1.6" />
		</svg>
	);
}

/** 官方内置可选插件：引擎自带、默认未启用的组合包（OPTIONAL_BUNDLES）+ 自带配置页的官方插件 + 版本豁免。 */
const OFFICIAL_OPTIONAL_LABEL = {
	"@deepseek-ai/dsh-experimental-agent-team-profile": { name: "Agent Team 组合包", note: "多智能体团队协作：成员、任务看板、消息", glyph: "👥" },
	"@deepseek-ai/dsh-experimental-voice-input-bundle": { name: "语音输入", note: "本地语音转写，输入框麦克风入口", glyph: "🎙" },
	"@deepseek-ai/dsh-experimental-auto-review": { name: "自动审阅", note: "高风险操作先自动审阅再执行", glyph: "🛡" }
};

/** 引擎 remote 返回 { ok, value, error }；这里做与 unwrap 同义的宽松解包。 */
function unwrapEngine(result) {
	if (result && typeof result === "object" && "ok" in result) {
		if (result.ok === true) return result.value;
		const error = result.error ?? {};
		throw new Error(`${error.code ?? "remote"}: ${error.message ?? "调用失败"}`);
	}
	return result;
}

function OfficialPluginsPanel({ officialApi, hostApi, itemsSource, renderSlot, modernSlots = false, allowThirdPartySlots = true, focusItem = null, t, readOnly = false, readOnlyReason = null, onOpenOfficialItem = null }) {
	const [state, setState] = useState({ status: "loading" });
	const [busy, setBusy] = useState(null);
	const [feedback, setFeedback] = useState(null);
	const [openItem, setOpenItem] = useState(null);
	const [request, setRequest] = useState(0);
	// W4：0.3 pluginNavigation.openItem(id) 到达时自动展开对应条目（列表就绪后也生效）
	useEffect(() => {
		if (typeof focusItem === "string" && focusItem !== "") setOpenItem(focusItem);
	}, [focusItem]);
	/** 1.1.5：数据来源与新鲜度（host=宿主缓存 / official=引擎 remote 直连）。 */
	const [meta, setMeta] = useState(null);

	// C6：官方插件清单按「plugins.item 槽位版本 + 语言版本」做响应式投影（内置页同样跟随 ledger 与 locale），
	// 因此运行时切换界面语言、后台新注册的条目都会实时反映，而不是首帧一次性快照。
	const items = useSyncExternalStore(
		(itemsSource ?? EMPTY_ITEMS_SOURCE).subscribe,
		(itemsSource ?? EMPTY_ITEMS_SOURCE).getSnapshot,
		(itemsSource ?? EMPTY_ITEMS_SOURCE).getSnapshot
	);

	// 1.1.5：官方清单优先走宿主缓存（`officialBundles`，命中 ~0.2ms；引擎直连每次 ~650ms）。
	// 拿不到（旧宿主 / plugin-manager 被禁用 / RPC 不存在）才回落引擎的 official remote——行为与 1.1.4 一致。
	// 只取函数引用（不拿整个 props 对象）：页面每次渲染都会新建 props，若把它放进 deps 会触发无限重渲染。
	const hostList = hostApi !== null && hostApi !== void 0 && typeof hostApi.officialBundles === "function" ? hostApi.officialBundles : null;
	const hostRefresh = hostApi !== null && hostApi !== void 0 && typeof hostApi.officialBundlesRefresh === "function" ? hostApi.officialBundlesRefresh : null;
	const hostSetEnabled = hostApi !== null && hostApi !== void 0 && typeof hostApi.officialSetBundleEnabled === "function" ? hostApi.officialSetBundleEnabled : null;
	const hostRevokeExemption = hostApi !== null && hostApi !== void 0 && typeof hostApi.officialSetVersionExemption === "function" ? hostApi.officialSetVersionExemption : null;

	useEffect(() => {
		let alive = true;
		const settle = (next, info) => {
			if (!alive) return;
			setState(next);
			setMeta(info ?? null);
		};
		const loadDirect = () => {
			if (!officialApi || typeof officialApi.listBundles !== "function") {
				settle({ status: "unavailable" });
				return Promise.resolve();
			}
			return Promise.all([
				officialApi.listBundles().then(unwrapEngine),
				typeof officialApi.listVersionExemptions === "function"
					? officialApi.listVersionExemptions().then(unwrapEngine).catch(() => ({ exemptions: {} }))
					: Promise.resolve({ exemptions: {} })
			]).then(([bundles, exemptions]) => {
				settle(
					{
						status: "ready",
						bundles: Array.isArray(bundles) ? bundles : [],
						exemptions: exemptions && exemptions.exemptions ? exemptions.exemptions : {}
					},
					{ from: "official" }
				);
			}, (error) => {
				settle({ status: "error", message: error instanceof Error ? error.message : String(error) });
			});
		};
		const load = async () => {
			if (hostList !== null) {
				try {
					const result = await hostList();
					if (!alive) return;
					if (result !== null && result !== void 0 && result.available === true) {
						settle(
							{
								status: "ready",
								bundles: Array.isArray(result.bundles) ? result.bundles : [],
								exemptions: result.exemptions && typeof result.exemptions === "object" ? result.exemptions : {}
							},
							{
								from: "host",
								cachedAt: result.cachedAt ?? null,
								stale: result.stale === true,
								degraded: result.degraded === true,
								reason: result.reason ?? null,
								calls: result.calls ?? 0,
								ms: result.ms ?? 0
							}
						);
						return;
					}
					// available=false：这台宿主没有官方服务 → 交回直连路径给出原有提示
				} catch {
					/* RPC 失败也回落直连，不在 UI 上双重报错 */
				}
			}
			await loadDirect();
		};
		load();
		return () => {
			alive = false;
		};
	}, [officialApi, hostList, request]);

	const optional = state.status === "ready"
		? state.bundles.filter((bundle) => bundle.optional === true || OFFICIAL_OPTIONAL_LABEL[bundle.name] !== undefined)
		: [];

	const toggle = async (bundle, enabled) => {
		if (busy !== null) return;
		setBusy(bundle.name);
		setFeedback(null);
		try {
			// 官方可选包由引擎安装自带，启用 = 把它接入当前 profile。
			// 1.1.5：优先走宿主代理（宿主写完后会让它自己的清单缓存失效，避免"改了还显示旧状态"）；
			// 拿不到代理时回落到引擎 remote（与 1.1.4 同一条路径）。
			if (hostSetEnabled !== null) {
				const result = await hostSetEnabled(bundle.name, enabled);
				if (result === null || result === void 0 || result.ok !== true) {
					throw new Error((result && result.message) || "切换失败");
				}
			} else {
				await officialApi.setBundleEnabled(bundle.name, enabled).then(unwrapEngine);
			}
			setFeedback({ severity: "status", message: `${bundle.name}：已${enabled ? "启用" : "停用"}（刷新页面后生效）。` });
			setRequest((value) => value + 1);
		} catch (error) {
			setFeedback({ severity: "error", message: `${bundle.name}：${error instanceof Error ? error.message : String(error)}` });
		} finally {
			setBusy(null);
		}
	};

	const revoke = async (packageVersion, runtimeVersion) => {
		if (busy !== null) return;
		setBusy(packageVersion);
		try {
			if (hostRevokeExemption !== null) {
				const result = await hostRevokeExemption(packageVersion, runtimeVersion);
				if (result === null || result === void 0 || result.ok !== true) {
					throw new Error((result && result.message) || "撤销失败");
				}
			} else {
				await officialApi.setVersionExemption(packageVersion, runtimeVersion, false, true).then(unwrapEngine);
			}
			setFeedback({ severity: "status", message: `${packageVersion}：已撤销 ${runtimeVersion} 的豁免。` });
			setRequest((value) => value + 1);
		} catch (error) {
			setFeedback({ severity: "error", message: String(error instanceof Error ? error.message : error) });
		} finally {
			setBusy(null);
		}
	};

	/** 1.1.5：手动刷新——宿主有强制刷新就绕过 TTL，否则重挂载直连路径。 */
	const refreshNow = async () => {
		if (busy !== null) return;
		if (hostRefresh === null) {
			setRequest((value) => value + 1);
			return;
		}
		setBusy("__refresh__");
		setFeedback(null);
		try {
			const result = await hostRefresh();
			if (result === null || result === void 0 || result.available !== true) {
				throw new Error((result && result.reason) || "官方清单不可用");
			}
			setState({
				status: "ready",
				bundles: Array.isArray(result.bundles) ? result.bundles : [],
				exemptions: result.exemptions && typeof result.exemptions === "object" ? result.exemptions : {}
			});
			setMeta({
				from: "host",
				cachedAt: result.cachedAt ?? null,
				stale: result.stale === true,
				degraded: result.degraded === true,
				reason: result.reason ?? null,
				calls: result.calls ?? 0,
				ms: result.ms ?? 0
			});
		} catch (error) {
			setFeedback({ severity: "error", message: `刷新失败：${error instanceof Error ? error.message : String(error)}` });
		} finally {
			setBusy(null);
		}
	};

	/**
	 * 1.3.2-rc.3 修订：桌面官方页由官方插件管理器托管。drydock 的委托面板拿不到
	 * plugins.item 的 renderSlot，不能在本页内渲染官方配置页；拿到官方导航服务时，
	 * 直接请它打开对应条目的详情（pluginNavigation.openItem），避免给错「插件管理」指引。
	 */
	const openOfficialConfig = (item) => {
		if (typeof onOpenOfficialItem !== "function") return;
		let opened = false;
		try {
			opened = onOpenOfficialItem(item?.id) !== false;
		} catch (error) {
			setFeedback({ severity: "error", message: `${t("officialOpenConfigFailed")}${error instanceof Error && error.message ? `（${error.message}）` : ""}` });
			return;
		}
		if (!opened) {
			setFeedback({ severity: "error", message: t("officialOpenConfigFailed") });
			return;
		}
		setFeedback(null);
	};

	/** ISO → 本地 HH:MM:SS（缓存时间提示用；解析失败返回空串，绝不显示 Invalid Date）。 */
	const formatClock = (iso) => {
		if (typeof iso !== "string" || iso === "") return "";
		const stamp = Date.parse(iso);
		if (!Number.isFinite(stamp)) return "";
		const date = new Date(stamp);
		const pad = (n) => String(n).padStart(2, "0");
		return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
	};

	const cardStyle = { display: "flex", alignItems: "center", gap: 12, border: "1px solid var(--dsw-alias-border-l2)", background: "var(--dsw-alias-bg-layer-1)", borderRadius: 10, padding: "12px 14px" };
	const tileStyle = { width: 38, height: 38, flex: "0 0 auto", borderRadius: 9, background: "var(--dsw-alias-bg-layer-3)", display: "grid", placeItems: "center", fontSize: 17 };
	const tagStyle = (color) => ({ border: `1px solid ${color ?? "var(--dsw-alias-border-l2)"}`, color: color ?? "var(--dsw-alias-label-tertiary)", borderRadius: 999, padding: "1px 7px", fontSize: 11, whiteSpace: "nowrap" });
	const exemptionEntries = Object.entries(state.exemptions ?? {});
	const canOpenOfficialConfig = typeof onOpenOfficialItem === "function";

	if (state.status === "unavailable") {
		return <p style={{ margin: 0, fontSize: 13, color: "var(--dsw-alias-label-tertiary)" }}>{t("officialUnavailable")}</p>;
	}
	if (state.status === "loading") {
		return <p style={{ margin: 0, fontSize: 13, color: "var(--dsw-alias-label-tertiary)" }}>{t("loading")}</p>;
	}
	if (state.status === "error") {
		return (
			<div role="alert" style={{ display: "flex", gap: 10, alignItems: "center", fontSize: 13, color: "var(--dsw-alias-state-error-primary)" }}>
				<span>{state.message}</span>
				<button type="button" onClick={() => setRequest((value) => value + 1)} style={buttonStyle}>{t("retry")}</button>
			</div>
		);
	}

	return (
		<div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
			<p style={{ margin: 0, fontSize: 12.5, color: "var(--dsw-alias-label-tertiary)" }}>{t("officialIntro")}</p>
			{readOnly === true ? (
				<p data-official-readonly="1" role="status" style={{ margin: 0, fontSize: 12, color: "var(--dsw-alias-label-tertiary)", lineHeight: "18px" }}>
					{typeof readOnlyReason === "string" && readOnlyReason !== "" ? readOnlyReason : t("delegatedReadOnlyHint")}
				</p>
			) : null}
			{/* 1.1.5：数据来源与新鲜度（宿主缓存 = 不再每次付 ~650ms；可手动强制刷新） */}
			<div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11.5, color: "var(--dsw-alias-label-tertiary)", minHeight: 20 }}>
				{meta?.from === "host" ? (
					<span>
						{t("officialCacheHint")}
						{formatClock(meta.cachedAt) === "" ? "" : ` · ${formatClock(meta.cachedAt)}`}
						{meta.stale === true ? ` · ${t("officialStaleHint")}` : ""}
					</span>
				) : null}
				<button
					type="button"
					disabled={busy !== null}
					onClick={() => void refreshNow()}
					style={{ ...buttonStyle, marginLeft: "auto", ...(busy !== null ? { opacity: 0.6, cursor: "default" } : null) }}
				>
					{busy === "__refresh__" ? t("officialRefreshing") : t("officialRefresh")}
				</button>
			</div>
			{meta?.degraded === true && typeof meta.reason === "string" && meta.reason !== "" ? (
				<p role="status" style={{ margin: 0, fontSize: 12, color: "var(--dsw-alias-state-error-primary)" }}>{t("officialDegraded")}{meta.reason}</p>
			) : null}
			{feedback ? (
				<p role={feedback.severity === "error" ? "alert" : "status"} style={{ margin: 0, fontSize: 12, color: feedback.severity === "error" ? "var(--dsw-alias-state-error-primary)" : "var(--dsw-alias-label-tertiary)" }}>{feedback.message}</p>
			) : null}

			<div style={{ display: "flex", alignItems: "baseline", gap: 8, fontSize: 13, fontWeight: 600 }}>
				{t("officialTitle")}
				<span style={{ color: "var(--dsw-alias-label-tertiary)", fontWeight: 400, fontSize: 12 }}>({optional.length})</span>
			</div>
			{optional.length === 0 ? (
				<p style={{ margin: 0, fontSize: 13, color: "var(--dsw-alias-label-tertiary)" }}>{t("officialEmpty")}</p>
			) : (
				<ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 8 }}>
					{optional.map((bundle) => {
						const label = OFFICIAL_OPTIONAL_LABEL[bundle.name] ?? { name: bundle.name, note: bundle.description ?? "", glyph: "📦" };
						const installing = busy === bundle.name;
						return (
							<li key={bundle.name} style={{ display: "block" }}>
								<div style={cardStyle}>
									<div style={tileStyle}>{label.glyph}</div>
									<div style={{ minWidth: 0, flex: "1 1 auto" }}>
										<div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
											<span style={{ fontSize: 14, fontWeight: 600 }}>{label.name}</span>
											{bundle.version ? <span style={{ fontSize: 11.5, color: "var(--dsw-alias-label-tertiary)" }}>v{bundle.version}</span> : null}
											<span style={tagStyle()}>{t("officialOptional")}</span>
											<span style={tagStyle(bundle.enabled ? "var(--dsw-alias-state-success-primary, #22c55e)" : "var(--dsw-alias-state-warning-primary, #f59e0b)")}>
												{bundle.enabled ? t("officialEnabled") : t("officialNotEnabled")}
											</span>
											{bundle.installed ? <span style={tagStyle()}>{t("officialInstalled")}</span> : null}
											{bundle.error ? <span style={tagStyle("var(--dsw-alias-state-error-primary)")}>{String(bundle.error.code ?? "错误")}</span> : null}
										</div>
										<div style={{ fontSize: 12.5, color: "var(--dsw-alias-label-tertiary)", marginTop: 3 }}>{label.note || bundle.name}</div>
										<div style={{ fontSize: 11, color: "var(--dsw-alias-label-tertiary)", marginTop: 2, fontFamily: "var(--ds-font-family-code)" }}>{bundle.name}</div>
									</div>
									<div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 8, flex: "0 0 auto" }}>
										{readOnly !== true ? (
											bundle.enabled ? (
												<button type="button" data-official-toggle={bundle.name} disabled={busy !== null} onClick={() => toggle(bundle, false)}
													style={{ ...buttonStyle, ...(busy !== null ? { opacity: 0.6, cursor: "default" } : null) }}>
													{t("officialDisable")}
												</button>
											) : (
												<button type="button" data-official-toggle={bundle.name} disabled={busy !== null} onClick={() => toggle(bundle, true)}
													style={{ ...buttonStyle, background: "var(--dsw-alias-state-business-primary, #4f8cff)", borderColor: "transparent", color: "#fff", fontWeight: 600, ...(busy !== null ? { opacity: 0.6, cursor: "default" } : null) }}>
													{installing ? t("officialInstalling") : t("officialInstall")}
												</button>
											)
										) : null}
									</div>
								</div>
								{!bundle.installed ? (
									<div style={{ marginLeft: 50, marginTop: 4, fontSize: 11.5, color: "var(--dsw-alias-label-tertiary)" }}>{t("installHint")}</div>
								) : null}
							</li>
						);
					})}
				</ul>
			)}

			{items.length > 0 ? (
				<>
					<div style={{ display: "flex", alignItems: "baseline", gap: 8, fontSize: 13, fontWeight: 600, marginTop: 6 }}>
						{t("officialItems")}
						<span style={{ color: "var(--dsw-alias-label-tertiary)", fontWeight: 400, fontSize: 12 }}>({items.length})</span>
					</div>
					<ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 8 }}>
						{items.map((item) => {
							const expanded = openItem === item.id;
							// C4：只有拿到框架的 renderSlot（= 声明了 plugins.* children 的那条 main 注册）才能渲染配置页；
							// 设置页 tab 的注册没有 children → 不给死按钮，改为指向侧边栏页面的提示。
							const canOpen = typeof renderSlot === "function";
							return (
								<li key={item.id} style={{ display: "block" }}>
									<div style={cardStyle}>
										<div style={tileStyle}>🧩</div>
										<div style={{ minWidth: 0, flex: "1 1 auto" }}>
											<div style={{ fontSize: 14, fontWeight: 600 }}>{item.label}</div>
											<div style={{ fontSize: 11, color: "var(--dsw-alias-label-tertiary)", fontFamily: "var(--ds-font-family-code)" }}>{item.id}</div>
											{/* C5：契约里 view:'summary' 就是卡片的一行说明（内置页同样请求它） */}
											{canOpen ? (
												<div style={{ marginTop: 3, fontSize: 12, lineHeight: "18px", color: "var(--dsw-alias-label-secondary)" }}>
													{renderSlot("plugins.item", { view: "summary" }, { only: item.id })}
												</div>
											) : (
												<div data-official-config-hint={canOpenOfficialConfig ? "official" : "main"} style={{ marginTop: 3, fontSize: 11.5, color: "var(--dsw-alias-label-tertiary)" }}>
													{canOpenOfficialConfig ? t("configOfficialPageHint") : t("configMainPageHint")}
												</div>
											)}
										</div>
										{/* W4（1.3.0）：0.3 新增 plugins.item.control（条目卡片上的第三方控制出口） */}
										{modernSlots === true && allowThirdPartySlots === true ? (
											<div data-plugin-slot="plugins.item.control">
												{safeRenderSlot(renderSlot, "plugins.item.control", {}, { entryKey: item.id })}
											</div>
										) : null}
										{canOpen ? (
											<button type="button" onClick={() => setOpenItem(expanded ? null : item.id)} style={buttonStyle}>
												{expanded ? t("officialClose") : t("officialOpen")}
											</button>
										) : canOpenOfficialConfig ? (
											<button type="button" data-official-open-item={item.id} aria-label={`${t("officialOpen")}: ${item.label}`} onClick={() => openOfficialConfig(item)} style={buttonStyle}>
												{t("officialOpen")}
											</button>
										) : null}
									</div>
									{expanded && canOpen ? (
										<div style={{ marginTop: 8, marginLeft: 50, border: "1px solid var(--dsw-alias-border-l2)", borderRadius: 10, padding: "12px 14px", background: "var(--dsw-alias-bg-layer-1)" }}>
											{renderSlot("plugins.item", { view: "page" }, { only: item.id })}
										</div>
									) : null}
								</li>
							);
						})}
					</ul>
				</>
			) : null}

			<div style={{ display: "flex", alignItems: "baseline", gap: 8, fontSize: 13, fontWeight: 600, marginTop: 6 }}>
				{t("exemptions")}
				<span style={{ color: "var(--dsw-alias-label-tertiary)", fontWeight: 400, fontSize: 12 }}>({exemptionEntries.length})</span>
			</div>
			{exemptionEntries.length === 0 ? (
				<p style={{ margin: 0, fontSize: 12.5, color: "var(--dsw-alias-label-tertiary)" }}>{t("exemptionsEmpty")}</p>
			) : (
				<ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 6 }}>
					{exemptionEntries.flatMap(([packageVersion, runtimes]) => (Array.isArray(runtimes) ? runtimes : []).map((runtimeVersion) => (
						<li key={`${packageVersion}@${runtimeVersion}`} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5, color: "var(--dsw-alias-label-secondary, var(--dsw-alias-label-tertiary))" }}>
							<code style={{ fontFamily: "var(--ds-font-family-code)" }}>{packageVersion}</code>
							<span style={{ color: "var(--dsw-alias-label-tertiary)" }}>←</span>
							<code style={{ fontFamily: "var(--ds-font-family-code)" }}>{runtimeVersion}</code>
							{readOnly !== true ? (
								<button type="button" data-official-revoke={packageVersion} data-official-revoke-runtime={runtimeVersion} disabled={busy !== null} onClick={() => revoke(packageVersion, runtimeVersion)} style={{ ...buttonStyle, marginLeft: "auto" }}>
									{t("exemptionRevoke")}
								</button>
							) : null}
						</li>
					)))}
				</ul>
			)}
		</div>
	);
}

/**
 * 页面外壳：把原来挤在列表工具栏里的二级面板拉平成一级 tab，只有一层导航。
 * 官方内置（可选） / 插件列表 / 插件市场 / 操作与场景 / 维护（更新源·救援中心）
 */
/**
 * 设置页「内置插件 → 插件管理」这个 tab 的**入口卡片**（1.1.5）。
 *
 * 为什么不再直接渲染整个管理器：官方「设置 → 内置插件」是一个弹窗里的窄面板，
 * 我们的完整页面（自己还有 6 个页签 + 官方内置子页）嵌进去会变成"多层嵌套的超 mini 管理器"
 * （1.1.5 装机复测时用户实测确认）。这里只留一句定位说明 + 一个跳到侧边栏的按钮：
 * 完整管理能力仍然在侧边栏「插件管理」（同一份代码，只是不挤在弹窗里）。
 */
function SettingsEntryPanel({ t, openSidebar }) {
	const canJump = typeof openSidebar === "function";
	return (
		<div translate="no" className="notranslate" style={{ display: "flex", flexDirection: "column", gap: 10, maxWidth: 560 }}>
			<div style={{ fontSize: 14, fontWeight: 600 }}>{t("settingsEntryTitle")}</div>
			<p style={{ margin: 0, fontSize: 12.5, color: "var(--dsw-alias-label-tertiary)", lineHeight: "19px" }}>
				{t("settingsEntryBody")}
			</p>
			<div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
				<button type="button" onClick={() => canJump && openSidebar()} disabled={!canJump}
					style={{ ...buttonStyle, fontWeight: 600, background: "var(--dsw-alias-state-business-primary, #4f8cff)", borderColor: "transparent", color: "#fff", ...(canJump ? null : { opacity: 0.6, cursor: "default" }) }}>
					{t("settingsEntryOpen")}
				</button>
				<span style={{ fontSize: 11.5, color: "var(--dsw-alias-label-tertiary)" }}>{t("settingsEntryHint")}</span>
			</div>
		</div>
	);
}

/**
 * 自更新弹窗（1.1.5 起点评后的形态）：**预演通过才允许安装**。
 *
 * 为什么是弹窗而不是在卡片里再加一行：1.1.5 首次装机时把结果做成 banner 里的一行小字，
 * 用户实测"呈现不完全"（阶段/原因/日志挤在一行里，失败时看不到全貌）。这里改成独立弹窗：
 *   · 左侧/主体是 6 个阶段的进度（prepare → install → start → ready → stop → cleanup），带耗时与当前阶段；
 *   · 通过 → 底部出现可用的「安装并重启」（走 prepare → decide('now') 两条既有链路）；
 *   · 不通过 → 只给原因 + 重试 + 日志，**不出现安装按钮**；
 *   · 桌面形态且不能委托（canApply=false）→ 不给安装按钮并显示原因；
 *     1.3.2-rc.2 起桌面 delegated 由宿主返回 canApply=true（经官方插件管理器执行），按钮照常出现。
 */
/**
 * 1.1.6：预演并更新向导（行内「预演并更新」与批量「预演并更新所选」共用）。
 * UI 骨架与 SelfUpdateDialog 同形（用户明确要求复用自更新弹窗）：打开即自动隔离预演，
 * 阶段步骤条（prepare→…→cleanup）实时推进；预演**通过后才出现「立即更新」**，
 * 点击后执行真正的更新（单包 updateOne / 批量 updateAll），进度与逐包结果走列表上方的进度块。
 * targets：[{ packageName, version?, latestVersion? }]（单包 1 项 / 批量 ≤20 项）。
 *
 * 1.1.7：按用户设置的策略选择预演方式（`mode`）：
 *   · `single`：逐个独立预演 —— 每次隔离环境只装该包的目标版本，逐包记结果；只更新通过的包；
 *   · `combined`：本批待更新包放进同一个隔离环境组合预演（原 1.1.6 行为）；
 *   · `full`：全环境预演 —— 宿主把整份 profile 依赖集 + 本批目标版本一起装、一起起（键 `__full__`）。
 * 通过才出现「立即更新」；部分通过（single）时只更新通过项，失败项列出原因可重试。
 */
function ShadowUpdateDialog({ t, targets = [], mode = "combined", modShadowTest, modShadowTestStatus, runUpdate, onClose, target = null, marketRehearse, marketRehearseStatus, marketCommitInstall, onInstalled, onPhaseChange, restartHarness, doneHint = null }) {
	const installMode = mode === "install";
	const [phase, setPhase] = useState("shadow"); // shadow | pass | partial | fail | updating | done | error
	const [test, setTest] = useState(null);
	const [message, setMessage] = useState(null);
	const [restarting, setRestarting] = useState(false);
	// 1.2.5（P2-10 C8）：秒数拆到 <Elapsed> 子组件，弹窗主体不再每 500ms 整体重渲染。
	const [startedAt, setStartedAt] = useState(() => Date.now());
	// single 模式：逐包结果（Map<packageName, {packageName, ok, reason}>）；1.2.5（C11）由数组改为 Map，
	// 渲染时 O(1) 查结果，不再每行 results.find。
	const [results, setResults] = useState(() => new Map());
	// 1.2.5（P2-10 C11）：full 最多 200 行目标列表渐进渲染，首屏复用 VISIBLE_ROWS_INITIAL。
	const [visibleRows, setVisibleRows] = useState(VISIBLE_ROWS_INITIAL);
	const alive = useRef(true);
	// 1.2.5（P1-8）：重试时优先 attach 宿主仍在跑的 key —— 把本次启动过的 key / 已通过结果放 ref。
	const runRef = useRef({ shadowKey: "", singleKeys: new Set() });
	const lastPassedRef = useRef(new Map());
	// 1.2.5（P3 C7）：提交/重试的同步重入守卫（render 闭包里的 phase 可能滞后于两次快速点击）。
	const submittingRef = useRef(false);
	useEffect(() => () => {
		alive.current = false;
	}, []);
	// 把当前阶段回传给宿主面板（市场安装卡片的「预演中…」按钮状态）。
	useEffect(() => {
		if (typeof onPhaseChange === "function") onPhaseChange(phase);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [phase]);
	useEffect(() => {
		setVisibleRows(VISIBLE_ROWS_INITIAL);
	}, [targets.length]);

	const isSingle = !installMode && mode === "single";
	const isFull = !installMode && mode === "full";
	const names = installMode ? [] : targets.map((entry) => entry.packageName);
	/** 一次请求/轮询用的槽位键（宿主侧：单包=包名 / 组合=__combined__ / 全环境=__full__）。 */
	const shadowKey = installMode ? null : isFull ? "__full__" : targets.length === 1 ? targets[0].packageName : "__combined__";

	/**
	 * 1.1.6（复核修复 H1）：宿主对组合预演只保留一个 `__combined__` 槽。
	 * 如果上一批组合预演还在跑（用户取消弹窗后宿主不中断），这一批拿到的可能是**上一批**的
	 * running/pass —— 于是从没预演过的包也能拿到「通过」并直接更新（击穿「绝不盲更」）。
	 * 这里拿到 pass 后先核对宿主张贴的 spec 是否覆盖本批每个目标；覆盖不了就判失败，让用户重试。
	 * （全环境预演的 spec 是整份依赖集汇总，不做逐包覆盖核对——宿主侧按目标组做单飞保护。）
	 */
	/**
	 * 1.2.5（P1-9 / C10）：组合预演含 link:/workspace: 包时，宿主会跳过本地依赖并在 spec 里追加
	 * 「（已跳过本地依赖：a、b）」后缀（lib/index.js:4945），targets 仍含这些请求名。
	 * 覆盖判定优先级：宿主显式 covered → 宿主 targets（1.2.5 宿主已改为实际覆盖集）→ 旧宿主只给 spec 时
	 * 再解析后缀（全环境后缀为「已跳过本地/非 registry 依赖」）。后端点名覆盖的包仍按 name@ 核对。
	 */
	const parseSkippedSuffix = (spec) => {
		const match = typeof spec === "string" ? spec.match(/（已跳过[^）]*：([^）]*)）/u) : null;
		if (!match) return [];
		return match[1].split(/[、,，]/u).map((name) => name.trim()).filter(Boolean);
	};
	const specCoversTargets = (current, wanted = targets) => {
		if (isFull) return true;
		const wantedNames = wanted.map((entry) => entry.packageName);
		const toNameList = (value) => {
			if (!Array.isArray(value)) return null;
			const names = value.map((item) => (typeof item === "string" ? item : item?.packageName)).filter((name) => typeof name === "string" && name !== "");
			return names.length > 0 ? names : null;
		};
		const skipped = parseSkippedSuffix(current?.spec);
		// 1) 宿主显式给出实际覆盖集（1.2.5 约定；字段缺失时退回后面的判定）
		const covered = toNameList(current?.covered);
		if (covered !== null) return wantedNames.every((name) => covered.includes(name) || skipped.includes(name));
		// 2) 宿主 targets：1.2.5 宿主改为只列实际覆盖/可预演的包名，优先于解析 spec 文本
		const hostTargets = toNameList(current?.targets);
		if (hostTargets !== null) {
			// 兼容 1.2.4 宿主：targets 仍含被跳过的请求名 → 用 spec 后缀剔除被跳过项后再核对；
			// 已通过的单包/组合必须有 name@ 出现在 spec 里，避免旧批次 pass 蒙混过关。
			const spec = typeof current?.spec === "string" ? current.spec : "";
			if (spec === "") return wantedNames.every((name) => hostTargets.includes(name) || skipped.includes(name));
			const effective = skipped.length > 0 ? hostTargets.filter((name) => !skipped.includes(name)) : hostTargets;
			return wantedNames.every((name) => skipped.includes(name) || (effective.includes(name) && spec.includes(`${name}@`)));
		}
		const spec = typeof current?.spec === "string" ? current.spec : "";
		if (spec === "") return true; // 宿主没贴 spec（老版本）——不阻断，交给宿主的单飞保护
		const base = spec.replace(/（已跳过[^）]*）/gu, "");
		return wantedNames.every((name) => skipped.includes(name) || base.includes(`${name}@`));
	};

	/** 轮询一个已启动的预演直到离开 running（或超时）。1.2.5（P1-8）：可中断等待 + 单拍 RPC 退避重试。 */
	const waitShadow = async (key, initial, budgetMs) => {
		let current = initial;
		const deadline = Date.now() + budgetMs;
		while (current?.state === "running" && Date.now() < deadline && alive.current) {
			await sleepVisible(1500, alive);
			if (!alive.current) return current;
			current = await pollRpcWithRetry(() => modShadowTestStatus(key), alive);
			if (alive.current) setTest(current);
		}
		return current;
	};

	/** single 模式：逐个包独立预演（每包一个隔离环境），逐包记录通过/失败。 */
	const runSingleTargets = async () => {
		const collected = [];
		// 1.2.5（P1-8）：重试时沿用上一次已通过的包，不重跑；宿主仍在跑的包优先 attach 状态轮询。
		for (const entry of targets) {
			if (lastPassedRef.current.has(entry.packageName)) collected.push({ packageName: entry.packageName, ok: true, reason: null });
		}
		for (let i = 0; i < targets.length; i += 1) {
			if (!alive.current) return;
			const entry = targets[i];
			if (lastPassedRef.current.has(entry.packageName)) continue;
			setMessage(t("shadowUpdateSingleProgress").replace("{i}", String(i + 1)).replace("{n}", String(targets.length)).replace("{pkg}", entry.packageName));
			let current = null;
			try {
				if (runRef.current.singleKeys.has(entry.packageName)) {
					// 重试：先看宿主是否仍在跑同一 key / 已有通过结论，能续就续，不重开一场
					try {
						const existing = await pollRpcWithRetry(() => modShadowTestStatus(entry.packageName), alive);
						if (existing?.state === "running") current = existing;
						else if (existing?.state === "pass" && specCoversTargets(existing, [entry])) current = existing;
					} catch { /* 查不到状态就重新发起 */ }
				}
				if (current === null) {
					runRef.current.singleKeys.add(entry.packageName);
					// 恒传第二个参数（null）：宿主 remote 描述符要求 2 个参数，少传会被 arity 校验拒掉
					current = await modShadowTest(entry.packageName, null);
				}
			} catch (error) {
				current = { state: "fail", reason: String(error?.message ?? error) };
			}
			if (!alive.current) return;
			setTest(current);
			try {
				current = await waitShadow(entry.packageName, current, 240000);
			} catch (error) {
				current = { state: "fail", reason: String(error?.message ?? error) };
			}
			if (!alive.current) return;
			// 同样的 H1 保护：pass 必须覆盖本包目标版本，否则是上一场的过期结果
			const stale = current?.state === "pass" && !specCoversTargets(current, [entry]);
			const ok = current?.state === "pass" && !stale;
			const reason = ok ? null
				: stale ? t("shadowUpdateStaleSpec")
					: current?.state === "running" ? t("shadowTestTimeout") : (current?.reason ?? t("selfUpdateTestFailed"));
			collected.push({ packageName: entry.packageName, ok, reason });
			if (ok) lastPassedRef.current.set(entry.packageName, true);
			setResults(new Map(collected.map((item) => [item.packageName, item])));
			if (stale) setTest({ ...current, reason: t("shadowUpdateStaleSpec") });
			if (!ok) {
				// 1.2.5（P2-2 C12）：single 中途失败早停 —— 不再把剩余包逐个跑满 240s；
				// 未预演的包明确标注跳过，不参与「更新通过的包」。
				const remaining = targets.slice(i + 1).filter((item) => !lastPassedRef.current.has(item.packageName));
				for (const rest of remaining) collected.push({ packageName: rest.packageName, ok: false, reason: t("shadowUpdateSkippedAfterFailure") });
				if (remaining.length > 0) setResults(new Map(collected.map((item) => [item.packageName, item])));
				break;
			}
		}
		if (!alive.current) return;
		setMessage(null);
		const passed = collected.filter((item) => item.ok).length;
		setPhase(passed === collected.length && collected.length === targets.length ? "pass" : passed > 0 ? "partial" : "fail");
	};

	/**
	 * 1.2.4（W14）市场安装预演：开始预演 → 轮询状态 → 通过才允许「立即安装」。
	 * 1.2.5（P1-8）：重试先按 ref 里的 key attach 宿主仍在跑的预演，不再盲调 marketRehearse 撞 rehearsal-busy；
	 * 等待可中断、单拍 RPC 退避重试、超时给明确失败原因。
	 */
	const runRehearse = async () => {
		if (typeof marketRehearse !== "function" || typeof marketRehearseStatus !== "function") {
			setPhase("error");
			setMessage(t("marketRehearseUnavailable"));
			return;
		}
		setStartedAt(Date.now());
		setPhase("shadow");
		setMessage(null);
		setTest(null);
		setResults(new Map());
		try {
			let current = null;
			const priorKey = typeof runRef.current.marketKey === "string" ? runRef.current.marketKey : "";
			if (priorKey !== "") {
				try {
					const existing = await pollRpcWithRetry(() => marketRehearseStatus(priorKey), alive);
					if (existing?.state === "running" || existing?.state === "pass") current = existing;
				} catch { /* 原 key 已不可查 → 重新发起 */ }
			}
			if (current === null) {
				current = await marketRehearse(target);
				if (!alive.current) return;
				const freshKey = typeof current?.key === "string" ? current.key : "";
				if (freshKey !== "") runRef.current.marketKey = freshKey;
			}
			if (!alive.current) return;
			setTest(current);
			const key = typeof current?.key === "string" && current.key !== "" ? current.key : priorKey;
			const deadline = Date.now() + 240000;
			while (current?.state === "running" && Date.now() < deadline && key !== "" && alive.current) {
				await sleepVisible(1500, alive);
				if (!alive.current) return;
				current = await pollRpcWithRetry(() => marketRehearseStatus(key), alive);
				if (alive.current) setTest(current);
			}
			if (!alive.current) return;
			if (current?.state === "running") {
				setPhase("fail");
				setTest({ ...current, reason: t("marketRehearseTimeout") });
				return;
			}
			setPhase(current?.state === "pass" ? "pass" : "fail");
		} catch (error) {
			if (!alive.current) return;
			setPhase("error");
			setMessage(String(error?.message ?? error));
		}
	};

	// 1.2.5（P1-8）：重试/双击的同步在途守卫 —— 上一场 runShadow 还没 await 完时不再发起第二场。
	const runInFlightRef = useRef(false);
	const runShadow = async () => {
		if (runInFlightRef.current) return;
		runInFlightRef.current = true;
		try {
			if (installMode) {
				await runRehearse();
				return;
			}
			if (typeof modShadowTest !== "function" || typeof modShadowTestStatus !== "function") {
				setPhase("error");
				setMessage(t("selfUpdateUnavailable"));
				return;
			}
			setStartedAt(Date.now());
			setPhase("shadow");
			setMessage(null);
			setTest(null);
			setResults(new Map());
			try {
				if (isSingle) {
					await runSingleTargets();
					return;
				}
				const request = targets.length === 1 && !isFull ? names[0] : names;
				const options = isFull ? { mode: "full" } : null;
				let current = null;
				// 重试优先 attach 上一次的 key：宿主仍在跑就续轮询，已通过且覆盖本批就直接用，不重开
				if (runRef.current.shadowKey === shadowKey) {
					try {
						const existing = await pollRpcWithRetry(() => modShadowTestStatus(shadowKey), alive);
						if (!alive.current) return;
						if (existing?.state === "running" || (existing?.state === "pass" && specCoversTargets(existing))) {
							current = existing;
							setTest(existing);
						}
					} catch { /* 查不到就重新发起 */ }
				}
				if (current === null) {
					runRef.current.shadowKey = shadowKey;
					current = await modShadowTest(request, options);
					if (!alive.current) return;
					setTest(current);
				}
				// 全环境首次装整份依赖集可能要几分钟 → 预算放宽到 7 分钟（宿主侧默认 6 分钟）
				current = await waitShadow(shadowKey, current, isFull ? 420000 : 360000);
				if (!alive.current) return;
				if (current?.state === "running") {
					setPhase("fail");
					setTest({ ...current, reason: t("shadowTestTimeout") });
					return;
				}
				if (current?.state === "pass" && !specCoversTargets(current)) {
					setPhase("fail");
					setTest({ ...current, reason: t("shadowUpdateStaleSpec") });
					return;
				}
				setPhase(current?.state === "pass" ? "pass" : "fail");
			} catch (error) {
				if (!alive.current) return;
				setPhase("error");
				setMessage(String(error?.message ?? error));
			}
		} finally {
			runInFlightRef.current = false;
		}
	};

	useEffect(() => {
		void runShadow();
		// 只在打开时自动跑一次；重试走按钮
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	/** 本次允许更新的包：single 模式只含通过的包；其余模式整批。 */
	const passedNames = () => (isSingle ? Array.from(results.values()).filter((item) => item.ok).map((item) => item.packageName) : names);

	const confirmUpdate = async (namesOverride) => {
		// 1.2.5（P3 C7）：同步 ref 重入守卫 —— render 闭包里的 phase 可能滞后于快速双击/并发调用。
		if (submittingRef.current || phase === "updating") return;
		submittingRef.current = true;
		try {
			if (installMode) {
				// 提交安装：沿用同一份预演制品（宿主侧按 key 取回并校验是否过期/变更）。
				const key = typeof test?.key === "string" ? test.key : "";
				if (key === "") {
					setPhase("error");
					setMessage(t("marketRehearseStale"));
					return;
				}
				setPhase("updating");
				setMessage(t("marketRehearseInstalling"));
				try {
					const outcome = await marketCommitInstall(key);
					if (!alive.current) return;
					if (outcome && (outcome.status === "installed" || outcome.status === "already-installed")) {
						setPhase("done");
						setMessage(outcome.message ?? t("shadowUpdateDoneHint"));
						if (typeof onInstalled === "function") onInstalled(outcome);
						return;
					}
					setPhase("error");
					setMessage(outcome?.message || t("marketRehearseCommitFailed"));
				} catch (error) {
					if (!alive.current) return;
					setPhase("error");
					setMessage(String(error?.message ?? error));
				}
				return;
			}
			const wanted = Array.isArray(namesOverride) && namesOverride.length > 0 ? namesOverride : passedNames();
			if (wanted.length === 0) return;
			setPhase("updating");
			setMessage(t("shadowUpdateUpdating"));
			try {
				const outcome = await runUpdate(wanted);
				if (!alive.current) return;
				// 1.1.6（复核修复 M2）：更新本身失败要说出来 —— 之前无论成败都显示「已更新」。
				if (outcome && outcome.ok === false) {
					setPhase("error");
					setMessage(outcome.message || t("shadowUpdateUpdateFailed"));
					return;
				}
				setPhase("done");
				// 1.3.2-rc.2（delegated 预演）：桌面委托可传自己的完成提示（没有网页版的进度块；重启需手动）。
				setMessage(doneHint ?? t("shadowUpdateDoneHint"));
			} catch (error) {
				if (!alive.current) return;
				setPhase("error");
				setMessage(String(error?.message ?? error));
			}
		} finally {
			submittingRef.current = false;
		}
	};

	/**
	 * 更新/安装完成后的引擎热重启（显式按钮，不自动触发）：
	 * 宿主 restartHarness 没有活跃 turn 门禁（自更新的 --now 才有），
	 * 自动重启会直接打断正在进行的会话，所以这里只给用户一键入口。
	 */
	const restartEngine = async () => {
		if (restarting || typeof restartHarness !== "function") return;
		setRestarting(true);
		setMessage(t("shadowUpdateRestarting"));
		try {
			const result = await restartHarness();
			if (!alive.current) return;
			setMessage(result?.message || t("shadowUpdateRestartQueued"));
		} catch (error) {
			if (!alive.current) return;
			setMessage(String(error?.message ?? error));
		} finally {
			if (alive.current) setRestarting(false);
		}
	};

	const PHASES = [
		["prepare", "selfUpdatePhasePrepare"],
		["install", "selfUpdatePhaseInstall"],
		["start", "selfUpdatePhaseStart"],
		["ready", "selfUpdatePhaseReady"],
		["stop", "selfUpdatePhaseStop"],
		["cleanup", "selfUpdatePhaseCleanup"]
	];
	const steps = Array.isArray(test?.steps) ? test.steps : [];
	const phaseOf = (id) => steps.find((step) => step.phase === id) ?? null;
	const currentPhase = typeof test?.phase === "string" ? test.phase : "prepare";
	const pass = phase === "pass";
	const partial = phase === "partial";
	const busyTesting = phase === "shadow";
	const closed = phase === "done" || phase === "error";

	const stateColor = pass || partial ? "var(--dsw-alias-state-success-primary, #22c55e)" : phase === "fail" || phase === "error" ? "var(--dsw-alias-state-error-primary)" : "var(--dsw-alias-state-business-primary, #4f8cff)";
	const modeLabel = isSingle
		? t("shadowUpdateModeSingle").replace("{n}", String(targets.length))
		: isFull
			? t("shadowUpdateModeFull").replace("{n}", String(targets.length))
			: t("shadowUpdateModeCombined").replace("{n}", String(targets.length));

	return (
		<div data-shadow-update-dialog data-shadow-update-mode={mode} style={{ position: "fixed", inset: 0, zIndex: 60, background: "rgba(0,0,0,0.45)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
			<div role="dialog" aria-modal="true" aria-label={installMode ? t("marketRehearseDialogTitle") : t("shadowUpdateDialogTitle")} style={{ width: "min(680px, 96vw)", maxHeight: "86vh", overflow: "auto", borderRadius: 12, border: "1px solid var(--dsw-alias-border-l2)", background: "var(--dsw-alias-bg-layer-0, var(--dsw-alias-bg-layer-1))", color: "var(--dsw-alias-label-primary)", padding: "16px 18px", display: "flex", flexDirection: "column", gap: 12, boxShadow: "0 18px 60px rgba(0,0,0,0.45)" }}>
				<div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
					<h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>{installMode ? t("marketRehearseDialogTitle") : t("shadowUpdateDialogTitle")}</h3>
					<span data-shadow-update-targets style={{ fontSize: 12, color: "var(--dsw-alias-label-tertiary)" }}>
						<span data-shadow-update-mode-label>{installMode ? t("marketRehearseMode") : modeLabel}</span>
						{installMode ? (
							<>
								{" · "}
								<code style={{ fontFamily: "var(--ds-font-family-code)" }}>{target?.name ?? test?.packageName ?? "?"}</code>
								{test?.version ? ` v${test.version}` : ""}
							</>
						) : targets.length === 1 ? (
							<>
								{" · "}
								<code style={{ fontFamily: "var(--ds-font-family-code)" }}>{targets[0].packageName}</code>
								{" "}{targets[0].installedVersion ?? "?"} → {targets[0].latestVersion ?? "?"}
							</>
						) : isFull ? null : (
							<>
								{" · "}
								{t("shadowUpdateCombinedCount").replace("{n}", String(targets.length))}
							</>
						)}
					</span>
					<span data-shadow-update-dialog-state style={{ marginLeft: "auto", fontSize: 12, fontWeight: 600, color: stateColor }}>
						{busyTesting ? (
							<Elapsed active startedAt={startedAt} label={installMode ? t("marketRehearseTesting") : t("selfUpdateTesting")} />
						) : pass ? t("selfUpdateTestPassed") : partial ? t("shadowUpdatePartial") : phase === "fail" ? t("selfUpdateTestFailed") : phase === "updating" ? (installMode ? t("marketRehearseInstallingShort") : t("shadowUpdateUpdating")) : phase === "done" ? t("shadowUpdateDone") : t("selfUpdateErrorShort")}
					</span>
				</div>

				{/* 1.2.5（P2-2 C12 / P2-10 C11）：场次预估 + 目标列表渐进渲染（首屏 VISIBLE_ROWS_INITIAL 行）。 */}
				{!installMode ? (
					<div data-shadow-session-estimate style={{ fontSize: 11.5, color: "var(--dsw-alias-label-tertiary)" }}>
						{t("shadowUpdateSessionEstimate").replace("{n}", String(isSingle ? targets.length : 1)).replace("{min}", String(isFull ? 7 : 4))}
					</div>
				) : null}
				{!installMode && targets.length > 1 ? (
					<>
						<ul style={{ margin: 0, padding: 0, listStyle: "none", display: "flex", flexDirection: "column", gap: 2, maxHeight: 132, overflowY: "auto" }}>
							{targets.slice(0, visibleRows).map((entry) => {
								const result = results.get(entry.packageName);
								return (
									<li key={entry.packageName} style={{ fontSize: 11.5, color: result !== undefined && !result.ok ? "var(--dsw-alias-state-error-primary)" : "var(--dsw-alias-label-secondary)" }}>
										{isSingle && result !== undefined ? <span aria-hidden="true" style={{ marginRight: 4 }}>{result.ok ? "✓" : "✕"}</span> : null}
										<code style={{ fontFamily: "var(--ds-font-family-code)" }}>{entry.packageName}</code> {entry.installedVersion ?? "?"} → {entry.latestVersion ?? "?"}
										{result !== undefined && !result.ok && result.reason ? <span style={{ marginLeft: 4, color: "var(--dsw-alias-state-error-primary)" }}>（{result.reason}）</span> : null}
									</li>
								);
							})}
						</ul>
						{targets.length > visibleRows ? (
							<button type="button" data-shadow-target-more onClick={() => setVisibleRows((current) => current + VISIBLE_ROWS_STEP)}
								style={{ ...buttonStyle, alignSelf: "flex-start", fontSize: 11.5 }}>
								{t("showMoreRows").replace("{n}", String(targets.length - visibleRows))}
							</button>
						) : null}
					</>
				) : null}

				<div data-shadow-update-phases style={{ display: "flex", flexDirection: "column", gap: 6 }}>
					{PHASES.map(([id, labelKey], index) => {
						const step = phaseOf(id);
						const done = step?.ok === true || (pass && index < 6);
						const active = busyTesting && id === currentPhase;
						const failed = (phase === "fail" || phase === "error") && id === currentPhase;
						return (
							<div key={id} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5, color: failed ? "var(--dsw-alias-state-error-primary)" : done ? "var(--dsw-alias-label-primary)" : "var(--dsw-alias-label-tertiary)" }}>
								<span aria-hidden="true" style={{ width: 16, textAlign: "center" }}>{failed ? "✕" : done ? "✓" : active ? "◐" : "○"}</span>
								<span style={{ minWidth: 72 }}>{t(labelKey)}</span>
								{active ? <span style={{ color: "var(--dsw-alias-label-tertiary)" }}>{t("selfUpdateRunningNow")}</span> : null}
								{step !== null && Number.isFinite(step.ms) ? <span style={{ color: "var(--dsw-alias-label-tertiary)", marginLeft: "auto" }}>{Math.round(step.ms / 100) / 10}s</span> : null}
							</div>
						);
					})}
				</div>

				{test?.reason && phase !== "pass" ? (
					// 失败原因可能是一整段 npm/安装器输出：限制高度并自身滚动，保证完整可读且不挤掉底部按钮
					<div data-shadow-update-reason role="alert" style={{ maxHeight: 160, overflowY: "auto", margin: 0, padding: "8px 10px", borderRadius: 8, border: "1px solid var(--dsw-alias-border-l2)", background: "var(--dsw-alias-bg-layer-1)", fontSize: 12.5, lineHeight: 1.5, color: "var(--dsw-alias-state-error-primary)", whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{test.reason}</div>
				) : null}
				{message !== null ? <p role="status" style={{ margin: 0, fontSize: 12.5, color: "var(--dsw-alias-label-secondary)" }}>{message}</p> : null}
				{phase === "done" && typeof restartHarness === "function" ? (
					<p data-shadow-update-restart-hint style={{ margin: 0, fontSize: 12, color: "var(--dsw-alias-label-tertiary)" }}>{t("shadowUpdateRestartHint")}</p>
				) : null}
				{typeof test?.logTail === "string" && test.logTail !== "" ? (
					<details>
						<summary style={{ cursor: "pointer", fontSize: 12, color: "var(--dsw-alias-label-tertiary)" }}>{t("selfUpdateTestLog")}</summary>
						<pre style={{ margin: "6px 0 0", maxHeight: 180, overflow: "auto", fontSize: 11, whiteSpace: "pre-wrap", fontFamily: "var(--ds-font-family-code)" }}>{test.logTail}</pre>
					</details>
				) : null}

				<div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginTop: 4, borderTop: "1px solid var(--dsw-alias-border-l2)", paddingTop: 12 }}>
					{pass ? (
						<button type="button" data-shadow-update-now onClick={() => void confirmUpdate()} disabled={phase === "updating"}
							style={{ ...buttonStyle, fontWeight: 700, background: "var(--dsw-alias-state-business-primary, #4f8cff)", borderColor: "transparent", color: "#fff" }}>
							{installMode ? t("marketRehearseInstallNow") : t("shadowUpdateNow")}
						</button>
					) : partial ? (
						<button type="button" data-shadow-update-partial onClick={() => void confirmUpdate(passedNames())} disabled={phase === "updating"}
							style={{ ...buttonStyle, fontWeight: 700, background: "var(--dsw-alias-state-business-primary, #4f8cff)", borderColor: "transparent", color: "#fff" }}>
							{t("shadowUpdatePartialNow").replace("{n}", String(passedNames().length))}
						</button>
					) : phase === "fail" || phase === "error" ? (
						<button type="button" data-shadow-update-retry onClick={() => void runShadow()} style={buttonStyle}>{t("selfUpdateRetry")}</button>
					) : null}
					{pass ? <span style={{ fontSize: 11.5, color: "var(--dsw-alias-label-tertiary)" }}>{installMode ? t("marketRehearsePassHint") : t("shadowUpdatePassHint")}</span> : null}
					{partial ? <span style={{ fontSize: 11.5, color: "var(--dsw-alias-label-tertiary)" }}>{t("shadowUpdatePartialHint")}</span> : null}
					{/* 1.1.6（复核修复 M7）：更新中也能关 —— 之前 updating 时禁用且遮罩不可关，单包最长要卡 150s；
					    关闭只是收掉弹窗，更新/下载监视在后台继续（进度块与反馈条仍在页面上）。 */}
					{phase === "done" && typeof restartHarness === "function" ? (
						<button type="button" data-shadow-update-restart onClick={() => void restartEngine()} disabled={restarting}
							style={{ ...buttonStyle, fontWeight: 700, background: "var(--dsw-alias-state-business-primary, #4f8cff)", borderColor: "transparent", color: "#fff" }}>
							{t("shadowUpdateRestart")}
						</button>
					) : null}
					<button type="button" onClick={onClose} style={{ ...buttonStyle, marginLeft: "auto" }}
						title={phase === "updating" ? t("shadowUpdateCloseWhileUpdating") : undefined}>
						{closed ? t("selfUpdateClose") : phase === "updating" ? t("shadowUpdateKeepInBackground") : t("selfUpdateCancel")}
					</button>
				</div>
			</div>
		</div>
	);
}

function SelfUpdateDialog({ t, data, selfUpdateTest, selfUpdateTestStatus, selfUpdatePrepare, selfUpdateDecide, onClose, onAfterInstall, delegated = false }) {
	const [phase, setPhase] = useState("testing"); // testing | pass | fail | installing | done | error
	const [test, setTest] = useState(null);
	const [message, setMessage] = useState(null);
	// 1.2.5（P2-10 C8）：秒数拆到 <Elapsed> 子组件，弹窗主体不再每 500ms 整体重渲染。
	const [startedAt, setStartedAt] = useState(() => Date.now());
	const alive = useRef(true);
	// 1.2.5（P1-8 / P3 C7）：在途守卫与「已启动过预演」标记 —— 重试优先续轮询宿主仍在跑的那一场。
	const runInFlightRef = useRef(false);
	const testStartedRef = useRef(false);
	const installingRef = useRef(false);
	useEffect(() => () => {
		alive.current = false;
	}, []);

	const runTest = async () => {
		if (runInFlightRef.current) return;
		runInFlightRef.current = true;
		try {
			if (typeof selfUpdateTest !== "function" || typeof selfUpdateTestStatus !== "function") {
				setPhase("error");
				setMessage(t("selfUpdateUnavailable"));
				return;
			}
			setStartedAt(Date.now());
			setPhase("testing");
			setMessage(null);
			setTest(null);
			try {
				let current = null;
				// 1.2.5（P1-8）：重试先 attach —— 宿主仍在跑/已有通过结论就续轮询，不重开一场预演
				if (testStartedRef.current) {
					try {
						const existing = await pollRpcWithRetry(() => selfUpdateTestStatus(), alive);
						if (existing?.state === "running" || existing?.state === "pass") current = existing;
					} catch { /* 查不到就重新发起 */ }
				}
				if (current === null) {
					testStartedRef.current = true;
					current = await selfUpdateTest();
					if (!alive.current) return;
				}
				setTest(current);
				const deadline = Date.now() + 240000;
				while (current?.state === "running" && Date.now() < deadline && alive.current) {
					await sleepVisible(1200, alive);
					if (!alive.current) return;
					current = await pollRpcWithRetry(() => selfUpdateTestStatus(), alive);
					if (alive.current) setTest(current);
				}
				if (!alive.current) return;
				if (current?.state === "running") {
					setPhase("fail");
					setTest({ ...current, reason: t("selfUpdateTimeout") });
					return;
				}
				setPhase(current?.state === "pass" ? "pass" : "fail");
			} catch (error) {
				if (!alive.current) return;
				setPhase("error");
				setMessage(String(error?.message ?? error));
			}
		} finally {
			runInFlightRef.current = false;
		}
	};

	useEffect(() => {
		void runTest();
		// 只在打开时自动跑一次；重试走按钮
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	const install = async () => {
		if (installingRef.current) return;
		if (typeof selfUpdatePrepare !== "function" || typeof selfUpdateDecide !== "function") return;
		installingRef.current = true;
		setPhase("installing");
		setMessage(t("selfUpdateInstalling"));
		try {
			const prepared = await selfUpdatePrepare();
			if (!alive.current) return;
			setMessage(prepared?.message ?? t("selfUpdateStaged"));
			const decided = await selfUpdateDecide("now");
			if (!alive.current) return;
			// 1.2.0（B2）：`--now` 可能被「活跃 turn / turn 未知」拒绝（ok=false + 人话 message）。
			// 这不是装成功，不能显示「已安装」——按出错态展示原因与重试。
			setPhase(decided?.ok === false ? "error" : "done");
			setMessage(decided?.message ?? t("selfUpdateRestarting"));
			if (decided?.ok === false) return;
			if (typeof onAfterInstall === "function") onAfterInstall(decided);
		} catch (error) {
			if (!alive.current) return;
			setPhase("error");
			setMessage(String(error?.message ?? error));
		} finally {
			installingRef.current = false;
		}
	};

	const PHASES = [
		["prepare", "selfUpdatePhasePrepare"],
		["install", "selfUpdatePhaseInstall"],
		["start", "selfUpdatePhaseStart"],
		["ready", "selfUpdatePhaseReady"],
		["stop", "selfUpdatePhaseStop"],
		["cleanup", "selfUpdatePhaseCleanup"]
	];
	const steps = Array.isArray(test?.steps) ? test.steps : [];
	const phaseOf = (id) => steps.find((step) => step.phase === id) ?? null;
	const currentPhase = typeof test?.phase === "string" ? test.phase : "prepare";
	const currentIndex = Math.max(0, PHASES.findIndex(([id]) => id === currentPhase));
	const canApply = data?.canApply === true;
	const hasPending = data?.pending !== null && data?.pending !== undefined;
	const pass = phase === "pass";
	const busyTesting = phase === "testing";
	const closed = phase === "done" || phase === "error";
	// 1.2.0（B2）：`--now` 的活跃 turn 拒绝（CLI 原文含 active-turn / turn-unknown）→ 给专门的提示与出路
	const turnRejected = typeof message === "string" && /turn-unknown|active-turn|进行中的 turn|活跃 turn/i.test(message);

	const stateColor = pass ? "var(--dsw-alias-state-success-primary, #22c55e)" : phase === "fail" || phase === "error" ? "var(--dsw-alias-state-error-primary)" : "var(--dsw-alias-state-business-primary, #4f8cff)";

	return (
		<div data-self-update-dialog style={{ position: "fixed", inset: 0, zIndex: 60, background: "rgba(0,0,0,0.45)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
			<div role="dialog" aria-modal="true" aria-label={t("selfUpdateDialogTitle")} style={{ width: "min(680px, 96vw)", maxHeight: "86vh", overflow: "auto", borderRadius: 12, border: "1px solid var(--dsw-alias-border-l2)", background: "var(--dsw-alias-bg-layer-0, var(--dsw-alias-bg-layer-1))", color: "var(--dsw-alias-label-primary)", padding: "16px 18px", display: "flex", flexDirection: "column", gap: 12, boxShadow: "0 18px 60px rgba(0,0,0,0.45)" }}>
				<div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
					<h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>{t("selfUpdateDialogTitle")}</h3>
					<span style={{ fontSize: 12, color: "var(--dsw-alias-label-tertiary)" }}>
						{t("selfUpdateCurrent")} <code style={{ fontFamily: "var(--ds-font-family-code)" }}>{data?.currentVersion ?? "?"}</code>
						{hasPending ? <> → <code style={{ fontFamily: "var(--ds-font-family-code)" }}>{data.pending.targetVersion}</code></> : null}
					</span>
					<span data-self-update-dialog-state style={{ marginLeft: "auto", fontSize: 12, fontWeight: 600, color: stateColor }}>
						{busyTesting ? <Elapsed active startedAt={startedAt} label={t("selfUpdateTesting")} /> : pass ? t("selfUpdateTestPassed") : phase === "fail" ? t("selfUpdateTestFailed") : phase === "installing" ? t("selfUpdateInstallingShort") : phase === "done" ? t("selfUpdateDone") : t("selfUpdateErrorShort")}
					</span>
				</div>

				<p style={{ margin: 0, fontSize: 12.5, color: "var(--dsw-alias-label-tertiary)", lineHeight: "19px" }}>
					{t("selfUpdateDialogIntro")}
				</p>

				<div data-self-update-phases style={{ display: "flex", flexDirection: "column", gap: 6 }}>
					{PHASES.map(([id, labelKey], index) => {
						const step = phaseOf(id);
						const done = step?.ok === true || (pass && index < 6);
						const active = busyTesting && id === currentPhase;
						const failed = (phase === "fail" || phase === "error") && id === currentPhase;
						return (
							<div key={id} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5, color: failed ? "var(--dsw-alias-state-error-primary)" : done ? "var(--dsw-alias-label-primary)" : "var(--dsw-alias-label-tertiary)" }}>
								<span aria-hidden="true" style={{ width: 16, textAlign: "center" }}>{failed ? "✕" : done ? "✓" : active ? "◐" : "○"}</span>
								<span style={{ minWidth: 72 }}>{t(labelKey)}</span>
								{active ? <span style={{ color: "var(--dsw-alias-label-tertiary)" }}>{t("selfUpdateRunningNow")}</span> : null}
								{step !== null && Number.isFinite(step.ms) ? <span style={{ color: "var(--dsw-alias-label-tertiary)", marginLeft: "auto" }}>{Math.round(step.ms / 100) / 10}s</span> : null}
							</div>
						);
					})}
				</div>

				{test?.reason && phase !== "pass" ? (
					<p data-self-update-reason role="alert" style={{ margin: 0, fontSize: 12.5, color: "var(--dsw-alias-state-error-primary)", whiteSpace: "pre-wrap" }}>{test.reason}</p>
				) : null}
				{message !== null ? <p role="status" style={{ margin: 0, fontSize: 12.5, color: "var(--dsw-alias-label-secondary)" }}>{message}</p> : null}
				{/* 1.2.0（B2）：被活跃 turn 拦下时说清「不是坏了，是怕打断」+ 出路（--force-restart） */}
				{turnRejected ? (
					<p data-self-update-turn-hint role="note" style={{ margin: 0, fontSize: 12, lineHeight: "18px", color: "var(--dsw-alias-state-warning-primary, #d97706)" }}>{t("selfUpdateTurnHint")}</p>
				) : null}
				{typeof test?.logTail === "string" && test.logTail !== "" ? (
					<details>
						<summary style={{ cursor: "pointer", fontSize: 12, color: "var(--dsw-alias-label-tertiary)" }}>{t("selfUpdateTestLog")}</summary>
						<pre style={{ margin: "6px 0 0", maxHeight: 180, overflow: "auto", fontSize: 11, whiteSpace: "pre-wrap", fontFamily: "var(--ds-font-family-code)" }}>{test.logTail}</pre>
					</details>
				) : null}

				{/* 1.1.5：没有待更新时给一句预期说明 —— 否则用户点「预演当前版本」看到 registry 404 会以为坏了 */}
				{!hasPending ? (
					<p data-self-update-no-pending-hint style={{ margin: 0, fontSize: 12, color: "var(--dsw-alias-label-tertiary)", lineHeight: "18px" }}>
						{t("selfUpdateNoPendingHint")}
					</p>
				) : null}

				<div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginTop: 4, borderTop: "1px solid var(--dsw-alias-border-l2)", paddingTop: 12 }}>
					{pass && canApply && hasPending ? (
						<button type="button" data-self-update-install onClick={() => void install()} disabled={phase === "installing"}
							style={{ ...buttonStyle, fontWeight: 700, background: "var(--dsw-alias-state-business-primary, #4f8cff)", borderColor: "transparent", color: "#fff" }}>
							{t("selfUpdateInstallNow")}
						</button>
					) : pass && !hasPending ? (
						<span style={{ fontSize: 12, color: "var(--dsw-alias-label-tertiary)" }}>{t("selfUpdateNoPending")}</span>
					) : pass && !canApply ? (
						<span data-self-update-desktop style={{ fontSize: 12, color: "var(--dsw-alias-label-tertiary)" }}>{t("selfUpdateDesktopOnly")}</span>
					) : phase === "fail" || phase === "error" ? (
						<button type="button" data-self-update-retry onClick={() => void runTest()} style={buttonStyle}>{t("selfUpdateRetry")}</button>
					) : null}
					{hasPending && pass && canApply ? <span data-self-update-install-hint style={{ fontSize: 11.5, color: "var(--dsw-alias-label-tertiary)" }}>{t(delegated ? "selfUpdateInstallHintDelegated" : "selfUpdateInstallHint")}</span> : null}
					<button type="button" onClick={onClose} disabled={phase === "installing"} style={{ ...buttonStyle, marginLeft: "auto" }}>{closed ? t("selfUpdateClose") : t("selfUpdateCancel")}</button>
				</div>
			</div>
		</div>
	);
}

// 1.3.0（B/D）：是否在本页显示第三方插件注入的 0.3 槽位入口（dshmarket 等）。
// 默认显示（带来源后缀/折叠），用户可关；localStorage 持久化，读不到时安全回退为 true。
const THIRD_PARTY_SLOTS_PREF_KEY = "dsh-drydock.third-party-slots";
function readThirdPartySlotsPref() {
	try {
		const raw = window.localStorage.getItem(THIRD_PARTY_SLOTS_PREF_KEY);
		return raw === null ? true : raw !== "0";
	} catch { return true; }
}
function writeThirdPartySlotsPref(value) {
	try { window.localStorage.setItem(THIRD_PARTY_SLOTS_PREF_KEY, value ? "1" : "0"); } catch { /* 隐私模式等：只影响持久化 */ }
}

function PluginManagerProPage(props) {
	const t = props.t;
	const [tab, setTab] = useState("official");
	const [opsTab, setOpsTab] = useState("history");
	const [maintTab, setMaintTab] = useState("sources");
	const [snapshot, setSnapshot] = useState(null);
	const [busy, setBusy] = useState(null);
	// 1.1.6 修复：行内「市场详情」跳页签的种子——q=预置搜索词，n 递增让 MarketPanel 用 key 重挂载接收
	const [marketSeed, setMarketSeed] = useState({ q: "", n: 0 });
	// W4（1.3.0）：0.3 新增 plugins.tab（第三方在插件页贡献页签）+ 外部 pluginNavigation.openItem(id)
	const [focusItem, setFocusItem] = useState(null);
	// 1.3.0（B/D）：第三方插件注入本页的入口（dshmarket 的 plugins.tab / plugins.add.actions / plugins.item.control）
	// 默认显示但带归属（重名带来源、添加动作折叠）；关掉后本页只剩 drydock 自己的功能。
	const [allowThirdPartySlots, setAllowThirdPartySlots] = useState(() => readThirdPartySlotsPref());
	useEffect(() => { writeThirdPartySlotsPref(allowThirdPartySlots); }, [allowThirdPartySlots]);
	// 1.3.0（用户 2026-12-24 拍板）：「＋ 添加插件」折叠按钮与 plugins.add.actions 聚合卡片
	// 从「全部插件」工具条挪到「获取插件」页签——那里才是安装插件的地方。
	const [showAddActions, setShowAddActions] = useState(false);
	const addActionsEnabled = props.modernSlots === true && allowThirdPartySlots === true;
	// 1.3.0 打磨：更新预演策略改在「维护 → 管理器配置」里设置（不再常驻「全部插件」顶部）
	const [rehearsal, setRehearsal] = useState("combined");
	const [settingsFeedback, setSettingsFeedback] = useState(null);
	useEffect(() => {
		let alive = true;
		if (typeof props.getUpdateConfig !== "function") return undefined;
		props.getUpdateConfig().then(
			(config) => { const next = config?.rehearsal; if (alive && (next === "single" || next === "combined" || next === "full")) setRehearsal(next); },
			() => { /* 读不到就保持 combined：预演绝不跳过 */ }
		);
		return () => { alive = false; };
	}, [props.getUpdateConfig]);
	const changeRehearsal = (mode) => {
		if (mode === rehearsal) return;
		const previous = rehearsal;
		setRehearsal(mode);
		if (typeof props.setUpdateConfig !== "function") return;
		props.setUpdateConfig({ rehearsal: mode }).then(
			() => setSettingsFeedback({ severity: "success", message: t("updateRehearsalSaved") }),
			(error) => {
				setRehearsal(previous);
				setSettingsFeedback({ severity: "error", message: `${t("updateRehearsalSaveFailed")}（${String(error?.message ?? error)}）` });
			}
		);
	};
	const contributedTabs = useSyncExternalStore(
		(props.pluginTabsSource ?? EMPTY_ITEMS_SOURCE).subscribe,
		(props.pluginTabsSource ?? EMPTY_ITEMS_SOURCE).getSnapshot,
		(props.pluginTabsSource ?? EMPTY_ITEMS_SOURCE).getSnapshot
	);
	useEffect(() => {
		const consume = (id) => {
			setTab("official");
			setFocusItem(typeof id === "string" && id !== "" ? id : null);
		};
		if (pendingPluginItem !== null) {
			const id = pendingPluginItem;
			pendingPluginItem = null;
			consume(id);
		}
		const onOpen = (event) => {
			pendingPluginItem = null;
			const id = event?.detail?.id;
			consume(typeof id === "string" && id !== "" ? id : null);
		};
		if (typeof window === "undefined" || typeof window.addEventListener !== "function") return undefined;
		window.addEventListener(PLUGIN_NAV_EVENT, onOpen);
		return () => {
			try { window.removeEventListener(PLUGIN_NAV_EVENT, onOpen); } catch { /* 忽略 */ }
		};
	}, []);

	// 市场/更新源/救援需要 profile 快照：原先由内嵌列表各自持有，现在外壳统一拉取。
	// 1.3.1：策略/能力随 snapshot.policy 下发 —— 首屏（默认 official 也拉）与慢探针 pending 时都要更新。
	// 之前只在 market/maintenance 拉：pending 首屏会卡在「极简只读壳」，且没有自动补拉。
	useEffect(() => {
		let alive = true;
		let timer = null;
		const load = () => {
			if (typeof props.list !== "function") return;
			props.list().then((value) => {
				if (!alive) return;
				setSnapshot(value);
				// 后台慢探测还没结束（pending）→ 短暂轮询直到出结论；卸载/切页签时清掉定时器。
				if (value?.policy?.probe?.phase === "pending") timer = setTimeout(load, 500);
			}, () => { /* 保持空态 */ });
		};
		load();
		return () => { alive = false; if (timer !== null) clearTimeout(timer); };
	}, [tab, props.list]);

	const ownTabs = [
		{ id: "official", label: t("tabOfficial") },
		{ id: "list", label: t("tabAll") },
		{ id: "market", label: t("tabMarket") },
		{ id: "ops", label: t("tabOps") },
		{ id: "maintenance", label: t("tabMaintenance") },
	];
	// 1.3.0（B）：第三方 plugins.tab 与我们的标签重名时自动加「（来源）」（如「插件市场（dshmarket）」）；
	// 同一来源的多个 tab 重名也会被追加 id 区分。drydock 自己的市场叫「精选市场」，dshmarket 叫「插件市场」，默认不再重名。
	const usedTabLabels = new Set(ownTabs.map((item) => item.label));
	const thirdPartyTabs = allowThirdPartySlots && props.modernSlots === true
		? contributedTabs
			.filter((item) => typeof item?.id === "string" && item.id !== "")
			.map((item) => {
				const base = item.label ?? item.id;
				const label = usedTabLabels.has(base) ? `${base}${t("thirdPartyTabSuffix").replace("{id}", item.id)}` : base;
				usedTabLabels.add(label);
				return { id: `slot:${item.id}`, slotId: item.id, label };
			})
		: [];
	const tabs = [...ownTabs, ...thirdPartyTabs];
	const tabStyle = (active) => ({
		padding: "7px 11px",
		fontSize: 13,
		fontFamily: "inherit",
		cursor: "pointer",
		background: "transparent",
		border: "none",
		borderBottom: `2px solid ${active ? "var(--dsw-alias-state-business-primary, #4f8cff)" : "transparent"}`,
		color: active ? "var(--dsw-alias-label-primary)" : "var(--dsw-alias-label-tertiary)",
		fontWeight: active ? 600 : 400
	});
	const segmented = (items, active, onPick) => (
		<div style={{ display: "flex", gap: 6, marginBottom: 12, flexWrap: "wrap" }}>
			{items.map((item) => (
				<button key={item.id} type="button" onClick={() => onPick(item.id)}
					style={{
						...buttonStyle,
						fontWeight: active === item.id ? 600 : 400,
						// 注意：必须显式给出非选中态的 color/borderColor。若写 undefined，
						// React 在切换时会清掉这两个长属性，border 回退成 currentColor（近黑）
						color: active === item.id ? "var(--dsw-alias-state-business-primary, #4f8cff)" : "var(--dsw-alias-label-primary)",
						borderColor: active === item.id ? "var(--dsw-alias-state-business-primary, #4f8cff)" : "var(--dsw-alias-border-l2)"
					}}>
					{item.label}
				</button>
			))}
		</div>
	);
	const saveSources = async (sources) => {
		const risky = Array.isArray(sources) && sources.some((s) => s && s.authoritative === true && s.official !== true);
		if (risky && !window.confirm(t("sourcesAuthoritativeConfirm"))) return;
		setBusy("sources");
		try {
			const next = await props.setSources(sources, risky ? { confirm: true } : null);
			setSnapshot(next);
		} finally {
			setBusy(null);
		}
	};
	const entries = snapshot !== null ? snapshot.entries : EMPTY_ENTRIES;
	// 1.3.1：策略把写能力关掉（safe / pending / probe-failed / locked / 非 web）时只显示只读策略视图，
	// 不渲染任何写按钮。首屏 snapshot 为 null 时不走这里：等 effect 拉回带 policy 的快照再决定。
	const policy = snapshot?.policy;
	// 1.3.2-rc.1：桌面首帧 list() 还没回来时不渲染网页版管理台（它会调 props.officialApi / 子槽位，
	// 而桌面委托入口不托管 plugins.* children）。先显示加载占位，带 policy 的快照回来后再分流。
	if (snapshot === null && props.hostForm === "desktop") {
		return <p translate="no" className="notranslate" style={{ padding: 22, color: "var(--dsw-alias-label-tertiary)", fontSize: 13 }}>{t("loading")}</p>;
	}
	// 1.3.2（P7）：桌面委托模式 —— 渲染委托主页（启停/更新/卸载/安装/自更新）；市场、场景、换源、下载目录不提供。
	if (policy?.mode === "delegated") {
		return <div translate="no" className="notranslate" style={{ boxSizing: "border-box", height: "100%", overflowY: "auto", overflowX: "hidden", padding: "22px 26px 44px", color: "var(--dsw-alias-label-primary)" }}>
			<DesktopDelegatedPanel api={props} t={t} />
		</div>;
	}
	if (policy?.mode === "read-only" || (policy && !policy.capabilities.local.allow)) {
		return <div translate="no" className="notranslate" style={{ padding: 22 }}>
			<PolicyStatus policy={policy} api={props} />
			<button type="button" onClick={() => props.list().then(setSnapshot)} style={{ marginTop: 10 }}>刷新策略</button>
			{entries.map((entry) => <p key={entry.entryId}>{entry.packageName} · {entry.phase}</p>)}
		</div>;
	}
	// 1.3.0 打磨：重置开关从「全部插件」工具条挪到「维护」页签——低频、破坏性，需确认后再调宿主。
	const resetAllToggles = async () => {
		if (typeof props.resetToggles !== "function") return;
		if (!window.confirm(t("resetConfirm"))) return;
		setBusy("reset");
		try {
			const next = await props.resetToggles();
			if (next) setSnapshot(next);
		} catch {
			/* 失败时宿主会保留旧快照；刷新页面可看最新状态 */
		} finally {
			setBusy(null);
		}
	};

	return (
		// 关键：main 面板不会替本页滚动，页面自己必须是滚动容器
		// （内置页同款 height:100% + overflow:auto）；内层再限宽居中，
		// 否则内容超出视口后下面的插件永远看不到。
		<section data-plugin-panel="drydock" translate="no" className="notranslate" style={{ boxSizing: "border-box", height: "100%", overflowY: "auto", overflowX: "hidden", padding: "22px 26px 44px", color: "var(--dsw-alias-label-primary)" }}>
			<div style={{ maxWidth: 960, margin: "0 auto", display: "flex", flexDirection: "column", gap: 14 }}>
			<header data-window-drag="true">
				<div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
					<h1 style={{ margin: 0, fontSize: 20, fontWeight: 600 }}><DrydockLogoMark size={20} /> {t("title")}</h1>
					<span style={{
						fontSize: 11,
						fontWeight: 600,
						padding: "2px 9px",
						borderRadius: 999,
						background: "color-mix(in srgb, var(--dsw-alias-state-business-primary, #4f8cff) 14%, transparent)",
						color: "var(--dsw-alias-state-business-primary, #4f8cff)"
					}}>{t("managerBadge")}</span>
				</div>
				<p style={{ margin: "4px 0 0", fontSize: 12.5, color: "var(--dsw-alias-label-tertiary)" }}>{t("pageSubtitle")}</p>
			</header>
			<nav style={{ display: "flex", gap: 4, borderBottom: "1px solid var(--dsw-alias-border-l2)", flexWrap: "wrap" }}>
				{tabs.map((item) => (
					<button key={item.id} type="button" onClick={() => setTab(item.id)} style={tabStyle(tab === item.id)}>{item.label}</button>
				))}
			</nav>

			{tab === "official" ? (
				<TabBoundary>
					<OfficialPluginsPanel officialApi={props.officialApi} hostApi={props} itemsSource={props.officialItemsSource} renderSlot={props.renderSlot} modernSlots={props.modernSlots === true} allowThirdPartySlots={allowThirdPartySlots} focusItem={focusItem} t={t} />
				</TabBoundary>
			) : null}

			{tab === "list" ? <TabBoundary><PluginManagerTab {...props} embedded allowThirdPartySlots={allowThirdPartySlots} onOpenMarket={(seedQuery) => { setMarketSeed((prev) => ({ q: seedQuery, n: prev.n + 1 })); setTab("market"); }} /></TabBoundary> : null}

			{tab === "market" && policy && !policy.capabilities.market.allow ? <p>{policy.capabilities.market.reason}</p> : tab === "market" ? (
				<TabBoundary>
					<MarketPanel key="market" initialQuery={marketSeed.q} marketSearch={props.marketSearch} marketInstall={props.marketInstall} marketRehearse={props.marketRehearse} marketRehearseStatus={props.marketRehearseStatus} marketCommitInstall={props.marketCommitInstall} marketRehearseSupport={props.marketRehearseSupport} restartHarness={props.restartHarness} busy={busy !== null} t={t} entries={entries}
						addActionsToggle={addActionsEnabled ? (
							<button type="button" data-plugin-add-actions-toggle aria-expanded={showAddActions}
								onClick={() => setShowAddActions((v) => !v)} style={{ ...buttonStyle, flex: "none", height: 30 }}>
								{showAddActions ? t("addPluginCollapse") : t("addPluginToggle")}
							</button>
						) : null}
						addActionsPanel={addActionsEnabled && showAddActions ? (
							<div data-plugin-slot="plugins.add.actions" data-plugin-add-actions-panel
								style={{ padding: "8px 10px", border: "1px solid var(--dsw-alias-border-l2)", borderRadius: 8, background: "var(--dsw-alias-bg-layer-1)", display: "flex", flexDirection: "column", gap: 6 }}>
								{safeRenderSlot(props.renderSlot, "plugins.add.actions", { onDismiss: () => setShowAddActions(false) })}
							</div>
						) : null}
					/>
				</TabBoundary>
			) : null}

			{tab === "ops" ? (
				<TabBoundary>
					{segmented([{ id: "history", label: t("history") }, { id: "scenarios", label: t("scenarios") }], opsTab, setOpsTab)}
					{opsTab === "history"
						? <HistoryPanel operationHistory={props.operationHistory} undoOperation={props.undoOperation} onSnapshot={setSnapshot} t={t} />
						: policy && !policy.capabilities.scenarios.allow ? <p>{policy.capabilities.scenarios.reason}</p> : <ScenarioPanel
							scenarioList={props.scenarioList}
							scenarioSave={props.scenarioSave}
							scenarioUpdate={props.scenarioUpdate}
							scenarioDelete={props.scenarioDelete}
							scenarioApply={props.scenarioApply}
							onSnapshot={setSnapshot}
							t={t}
						/>}
				</TabBoundary>
			) : null}

			{tab === "maintenance" ? (
				<TabBoundary>
					{segmented([
						{ id: "sources", label: t("sources") },
						{ id: "rescue", label: t("rescue") },
						{ id: "settings", label: t("maintSettingsLabel") }
					], maintTab, setMaintTab)}
					{/* 1.3.0 打磨（用户 15:16）：显示偏好 + 更新预演策略放进「维护 → 管理器配置」，
					    不再常驻「全部插件」顶部/页头；重置开关同属维护区。 */}
					{maintTab === "settings" ? (
						<div data-maintenance-settings style={{ display: "flex", flexDirection: "column", gap: 10 }}>
							<section style={{ display: "flex", flexDirection: "column", gap: 8, padding: "10px 12px", border: "1px solid var(--dsw-alias-border-l2)", borderRadius: 8, background: "var(--dsw-alias-bg-layer-1)" }}>
								<span style={{ fontSize: 12.5, fontWeight: 600 }}>{t("maintSettingsDisplay")}</span>
								<label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5, color: "var(--dsw-alias-label-secondary)", cursor: "pointer" }}>
									<input type="checkbox" data-allow-third-party-slots checked={allowThirdPartySlots === true}
										onChange={(event) => setAllowThirdPartySlots(event.currentTarget.checked)} />
									{t("thirdPartySlotsToggle")}
								</label>
							</section>
							<section style={{ display: "flex", flexDirection: "column", gap: 8, padding: "10px 12px", border: "1px solid var(--dsw-alias-border-l2)", borderRadius: 8, background: "var(--dsw-alias-bg-layer-1)" }}>
								<span style={{ fontSize: 12.5, fontWeight: 600 }}>{t("updateRehearsalLabel")}</span>
								<label data-rehearsal-policy style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: 12.5, color: "var(--dsw-alias-label-secondary)" }}>
									<select value={rehearsal} onChange={(event) => changeRehearsal(event.currentTarget.value)} disabled={busy !== null}
										aria-label={t("updateRehearsalLabel")}
										style={{ fontSize: 12.5, borderRadius: 6, border: "1px solid var(--dsw-alias-border-l2)", background: "var(--dsw-alias-bg-layer-2)", color: "var(--dsw-alias-label-primary)", padding: "5px 8px", cursor: "pointer" }}>
										<option value="single">{t("updateRehearsalSingle")}</option>
										<option value="combined">{t("updateRehearsalCombined")}</option>
										<option value="full">{t("updateRehearsalFull")}</option>
									</select>
								</label>
								<p style={{ margin: 0, fontSize: 11.5, color: "var(--dsw-alias-label-tertiary)", lineHeight: "17px" }}>{t("updateRehearsalHint")}</p>
								{settingsFeedback ? (
									<p role="status" style={{ margin: 0, fontSize: 12, color: settingsFeedback.severity === "error" ? "var(--dsw-alias-state-error-primary)" : "var(--dsw-alias-state-success-primary, #22c55e)" }}>{settingsFeedback.message}</p>
								) : null}
							</section>
							{typeof props.resetToggles === "function" ? (
								<div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", padding: "10px 12px", border: "1px solid var(--dsw-alias-border-l2)", borderRadius: 8, background: "var(--dsw-alias-bg-layer-1)" }}>
									<span style={{ fontSize: 12.5, fontWeight: 600 }}>{t("maintSettingsReset")}</span>
									<button type="button" data-reset-toggles onClick={resetAllToggles} disabled={busy !== null}
										style={{ ...buttonStyle, marginLeft: "auto", color: "var(--dsw-alias-state-error-primary)", borderColor: "var(--dsw-alias-state-error-primary)" }}>
										{busy === "reset" ? "…" : t("resetToggles")}
									</button>
								</div>
							) : null}
						</div>
					) : maintTab === "sources"
						? <SourcesPanel sources={snapshot !== null ? snapshot.sources : []} save={saveSources} busy={busy !== null} t={t} />
						: policy && !policy.capabilities.repair.allow ? <PolicyStatus policy={policy} api={props}/> : <RescuePanel
							diagnose={props.diagnose}
							quarantine={props.quarantine}
							repairHarness={props.repairHarness}
							restartHarness={props.restartHarness}
							uninstallPackages={props.uninstallPackages}
							uninstallPreview={props.uninstallPreview}
							modUninstallRehearse={props.modUninstallRehearse}
							modUninstallRehearseStatus={props.modUninstallRehearseStatus}
							getRescueConfig={props.getRescueConfig}
							setRescueConfig={props.setRescueConfig}
							getDownloadConfig={props.getDownloadConfig}
							checkDownloads={props.checkDownloads}
							verifyProfile={props.verifyProfile}
							fixProfile={props.fixProfile}
							managed={entries.filter((entry) => entry.origin === "user")}
							hostForm={props.hostForm}
							capabilities={policy?.capabilities ?? null}
							t={t}
						/>}
				</TabBoundary>
			) : null}

			{typeof tab === "string" && tab.startsWith("slot:") && props.modernSlots === true ? (
				<TabBoundary>
					<div data-plugin-slot="plugins.tab">
						{safeRenderSlot(props.renderSlot, "plugins.tab", {
							install: props.marketInstall,
							update: props.update,
							openPackage: () => setTab("list"),
							page: null,
							openPage: () => {},
							closePage: () => setTab("official")
						}, { only: tab.slice(5) })}
					</div>
				</TabBoundary>
			) : null}
			</div>
		</section>
	);
}

const zh = {
	tab: "插件管理",
	tabOfficial: "官方内置（可选）",
	tabAll: "全部插件",
	tabUpdate: "可更新",
	tabMarket: "获取插件",
	// 1.3.0（B/D）：第三方插件 0.3 槽位入口的归属/开关文案
	thirdPartyTabSuffix: "（{id}）",
	thirdPartySlotsToggle: "显示第三方插件注入的入口（dshmarket 等；重名带来源）",
	addPluginToggle: "＋ 添加插件",
	addPluginCollapse: "收起添加插件",
	tabOps: "操作与场景",
	tabMaintenance: "维护",
	maintSettingsLabel: "管理器配置",
	maintSettingsDisplay: "界面显示",
	maintSettingsReset: "插件开关",
	onlyUpdatable: "仅显示可更新",
	pageSubtitle: "已接管内置插件页 · 侧边栏「插件管理」",
	// 1.1.5：设置页入口只留卡片（避免在弹窗里嵌套整个管理器）
	settingsEntryLabel: "插件管理（侧边栏）",
	settingsEntryTitle: "完整管理在侧边栏「插件管理」",
	settingsEntryBody: "这里只是官方「内置插件」清单的入口。装卸、事务化卸载与撤销、更新源与证据、救援与诊断都在侧边栏的「插件管理」里——同一个管理器，只是不挤在这个弹窗里显示。",
	settingsEntryOpen: "在侧边栏打开",
	settingsEntryHint: "也可以在左侧侧边栏直接点「插件管理」。",
	officialTitle: "官方内置可选插件",
	officialIntro: "引擎自带、默认未启用的能力包；启用后即可使用，部分插件还自带配置页。",
	officialEmpty: "没有发现官方可选插件。",
	officialUnavailable: "引擎未提供官方插件清单接口（pluginManager remote 不可用）。",
	officialRefresh: "刷新",
	officialRefreshing: "刷新中…",
	officialCacheHint: "官方清单来自宿主缓存，不再每次重查引擎",
	officialStaleHint: "旧数据，后台刷新中",
	officialDegraded: "刷新失败，当前显示上次成功的数据：",
	officialInstall: "启用",
	officialInstalling: "启用中…",
	officialDisable: "停用",
	officialInstalled: "已安装",
	officialNotInstalled: "未安装",
	officialEnabled: "已启用",
	officialNotEnabled: "未启用",
	officialOptional: "可选",
	officialItems: "自带配置页的官方插件",
	officialOpen: "打开配置页",
	officialClose: "收起",
	exemptions: "版本豁免",
	exemptionsEmpty: "暂无版本豁免记录。",
	exemptionRevoke: "撤销",
	installHint: "「启用」会通过 pnpm 安装该组合包，可能需要下载依赖。",
	title: "引擎与插件管理台",
	profile: "当前配置",
	search: "搜索插件名称/简介/包名",
	refresh: "检查更新并刷新状态",
	refreshDone: "检查更新完成",
	refreshAborted: "网络较慢：检查更新已在总预算内中止",
	refreshAbortedHint: "，结果可能不完整（失败不会被缓存），网络恢复后可直接重试。",
	loading: "正在读取插件…",
	error: "暂时无法读取插件。",
	retry: "重试",
	empty: "暂无可显示的插件。",
	emptySearch: "没有匹配的插件。",
	legendNecessity: "必要程度",
	legendStatus: "启用状态",
	legendOrigin: "来源",
	originLegend: "来源",
	originAll: "全部",
	originBuiltin: "架构自带",
	originUser: "用户安装",
	originUserHint: "用户/agent 安装：dsh plugin add 或插件市场安装",
	configEntry: "配置",
	configEntryHint: "打开该插件的自带配置面板（由插件自身提供）",
	configBundleEntry: "插件配置",
	configMainPageHint: "请在侧边栏「插件管理」页中打开该配置页。",
	configOfficialPageHint: "该配置页由官方插件提供，请到侧边栏「插件」页打开对应条目。",
	officialOpenConfigFailed: "未能打开官方配置页，请从侧边栏「插件」页手动打开对应条目。",
	necessityCore: "核心组件（引擎必需，不允许禁用）",
	badgeCore: "核心",
	necessityBuiltin: "引擎内置组件",
	badgeBuiltin: "内置",
	necessityUser: "用户插件",
	badgeUser: "用户",
	badgeSubpackage: "子包",
	modSubpackageHint: "随所属 bundle 一起安装的子包 / 组件；此处的开关只影响本条目",
	recommendedTag: "推荐",
	recommendedTagHint: "推荐加装：管理器建议安装的第三方增强插件",
	managerBadge: "管理器",
	marketDetail: "市场详情",
	marketDetailHint: "在精选市场（ADP 精选目录）中查看该插件",
	statusError: "错误/需检查",
	statusUpdate: "需更新",
	statusDisabled: "未启用",
	statusEnabled: "启用",
	enableEntry: "启用",
	disableEntry: "停用",
	versionUnknown: "版本未知",
	versionNetworkError: "网络不可达，可重试",
	versionNotFound: "更新源没有此插件/无更新",
	versionBackoff: "更新源限流冷却中，稍后自动重试",
	updateWithShadow: "预演并更新",
	updateWithShadowHint: "先在隔离环境把这个版本完整装一遍、起一遍（不动正在运行的插件），通过后再更新；失败可一键回滚",
	updateInternal: "内置",
	updateInternalHint: "跳过预演，直接用管理器内置下载器（HTTP/P2P/aria2）更新，仅作排障兜底",
	updateAll: "检查更新",
	// 1.1.6：预演并更新向导（行内单包 / 批量所选共用，UI 与自更新弹窗同形）
	shadowUpdateDialogTitle: "预演并更新",
	shadowUpdateNow: "立即更新",
	shadowUpdatePassHint: "预演通过：隔离环境装得起、起得来。更新后可在历史面板一键回滚。",
	shadowUpdateUpdating: "更新中…",
	shadowUpdateDone: "已更新",
	shadowUpdateDoneHint: "更新指令已执行：逐包结果见列表上方进度块与反馈条；若宿主仍在后台执行，进度块会继续显示直至完成。",
	shadowUpdateRestart: "重启引擎生效",
	shadowUpdateRestartHint: "重启后新版本/新插件才会生效：引擎约 2 秒后重新启动，页面可能短暂断连。",
	shadowUpdateRestarting: "正在重启引擎…",
	shadowUpdateRestartQueued: "已请求重启引擎；若页面断连，请稍后刷新。",
	shadowUpdateCombinedCount: "{n} 个包（组合预演）",
	shadowUpdateStaleSpec: "上一批预演还在跑且目标不同，本结果不可信；稍后重试。",
	shadowUpdateSkippedAfterFailure: "前一个包预演失败，已提前停止后续包。",
	shadowUpdateSessionEstimate: "预计 {n} 场预演，约 {min} 分钟起（单包预演较慢，组合/全环境更快）。",
	shadowUpdateUpdateFailed: "更新未返回结果，请看进度块后重试。",
	shadowUpdateUnavailable: "宿主没有预演 RPC，已直接更新。",
	shadowUpdateKeepInBackground: "收进后台",
	shadowUpdateCloseWhileUpdating: "更新仍在后台跑，进度见列表上方。",
	shadowTestTimeout: "预演超过 6 分钟仍未结束；可稍后重试或查看隔离日志。",
	selectAllUpdatable: "全选可更新",
	deselectAll: "取消全选",
	batchSelected: "已选",
	batchShadowUpdate: "预演并更新所选",
	batchShadowUpdateHint: "先把所选包放进同一个隔离环境组合预演（一起装一遍、起一遍），通过后一键更新",
	batchShadowUpdateLimit: "组合预演最多 {n} 个包，请减少勾选。",
	batchShadowSingleTooMany: "single（逐包）预演超过 {n} 个包会太慢，已改用全环境预演。",
	batchShadowStaleSelect: "所选包已无待更新项，勾选已清空。",
	batchCancel: "取消选择",
	// 1.1.7：批量更新统一改成「先预演后更新」+ 用户可设预演策略
	batchUpdateAll: "预演并更新全部",
	batchUpdateAllHint: "按右侧预演策略先隔离预演，通过后才真正更新（不再跳过预演直接更新）",
	updateRehearsalLabel: "预演策略",
	updateRehearsalSingle: "逐个独立",
	updateRehearsalCombined: "组合（本批）",
	updateRehearsalFull: "全环境（全部插件）",
	updateRehearsalHint: "更新前先预演：逐个独立 = 每个插件各自一个隔离环境预演；组合（本批）= 本批待更新插件放进同一个隔离环境一起预演；全环境（全部插件）= 整份插件环境（含未更新插件）一起预演，最接近真实更新",
	updateRehearsalSaved: "预演策略已保存。",
	updateRehearsalSaveFailed: "预演策略保存失败，已恢复原设置",
	shadowUpdateModeSingle: "逐个独立预演（{n} 个包）",
	shadowUpdateModeCombined: "组合预演（{n} 个包）",
	shadowUpdateModeFull: "全环境预演（整份插件环境 + {n} 个更新）",
	shadowUpdateSingleProgress: "独立预演 {i}/{n}：{pkg}",
	shadowUpdatePartial: "部分预演失败",
	shadowUpdatePartialNow: "更新通过的 {n} 个",
	shadowUpdatePartialHint: "失败项不会被更新；原因见列表，可稍后单独重试",
	progressRunning: "更新进行中",
	progressDone: "更新完成",
	progressFailed: "更新失败",
	progressDismiss: "收起（下次更新会再出现）",
	// 1.2.5（P1-8）：后台监视的明确终态文案（不再静默停表）
	backgroundUpdateDone: "后台更新已完成。",
	backgroundUpdateFailed: "后台更新失败，详见日志。",
	backgroundUpdateWatchTimeout: "后台更新监视已超过 10 分钟，已停止自动刷新；请在日志中确认更新结果。",
	backgroundDownloadWatchTimeout: "后台下载监视已超过 10 分钟，已停止；可稍后在救援面板「检查下载目录」手动查看。",
	upToDate: "已是最新版本",
	notManaged: "随安装更新",
	updateAvailable: "可更新",
	updateBarCount: "可更新 {n} 项",
	// 1.1.0：管理器自身更新
	selfUpdateTitle: "管理器自身",
	selfUpdateUpToDate: "已是最新（当前 {v}）",
	selfUpdateCheck: "检查自身更新",
	selfUpdateChecking: "检查中…（下载并校验）",
	selfUpdateNow: "现在升级",
	selfUpdateLater: "稍后",
	selfUpdateRunning: "正在升级：引擎会短暂重启，完成后刷新本页",
	selfUpdateDesktopOnly: "当前无法在应用内安装管理器自更新：桌面形态由官方插件管理器委托更新，请确认官方插件管理器可用且策略未关闭自更新，或按提示用桌面版自带 CLI 安装",
	// 1.1.5：自更新弹窗（预演通过才给安装按钮）
	selfUpdateRunDialog: "预演并更新…",
	selfUpdatePretest: "预演当前版本",
	selfUpdateDialogTitle: "自更新 · 隔离预演",
	selfUpdateCurrent: "当前",
	selfUpdateDialogIntro: "先在隔离目录与临时端口把目标版本完整装一遍、起一遍（全程不碰当前引擎）。通过后才会出现「安装并重启」；不通过只给原因与日志。",
	selfUpdatePhasePrepare: "准备",
	selfUpdatePhaseInstall: "安装",
	selfUpdatePhaseStart: "启动",
	selfUpdatePhaseReady: "就绪",
	selfUpdatePhaseStop: "停止",
	selfUpdatePhaseCleanup: "清理",
	selfUpdateRunningNow: "进行中…",
	selfUpdateInstallNow: "安装并重启",
	selfUpdateInstallHint: "会重启引擎（约 10–12 秒），完成后刷新本页。",
	selfUpdateInstallHintDelegated: "将通过官方插件管理器更新 drydock：能热应用会立即生效；需要重启时会提示你重新打开桌面应用。",
	selfUpdateNoPending: "已是最新版本，无需安装。",
	selfUpdateNoPendingHint: "当前没有待更新版本：预演会去 registry 装「当前版本」；如果这个版本还没发布，会因下载失败而报错——这是预期行为，等它发布后即可正常预演。",
	selfUpdateRetry: "重试",
	selfUpdateClose: "关闭",
	selfUpdateCancel: "取消",
	selfUpdateUnavailable: "当前宿主没有预演能力（RPC 不可用），请用 CLI：dsh-drydock-update --test",
	selfUpdateTimeout: "预演超过 4 分钟仍未返回；可稍后重试。",
	selfUpdateInstalling: "正在安装：下载 / 校验 / 暂存…",
	selfUpdateStaged: "已暂存，准备重启",
	selfUpdateRestarting: "已开始重启：引擎会短暂重启，完成后刷新本页",
	selfUpdateInstallingShort: "安装中",
	selfUpdateDone: "已安装",
	selfUpdateErrorShort: "出错",
	// 1.1.5：自更新预演（隔离环境装一遍 + 起一遍）
	selfUpdateTest: "测试（隔离预演）",
	selfUpdateTesting: "预演中…",
	selfUpdateTestPassed: "预演通过",
	selfUpdateTestFailed: "预演失败",
	selfUpdateTestPhase: "阶段",
	selfUpdateTestLog: "查看预演日志",
	selfUpdateTestNote: "在隔离目录与临时端口把目标版本完整装一遍、起一遍，跑完即清理；全程不碰当前引擎。通过只代表「能装上、能起来」，不代表升级一定无缝。",
	// 1.2.0（B2）：shadow 进正式更新流程（预演阶段）+ 回执 + 活跃 turn 提示
	selfUpdateShadowing: "预演中：新版本正在隔离环境启动，正式引擎未动",
	selfUpdateReceiptLine: "上次升级：{from} → {to}",
	selfUpdateReceiptDowntime: "停机 {s}s",
	selfUpdateReceiptRollbackPoint: "回滚点 {v}",
	selfUpdateReceiptRolledBack: "已回滚到 {to}",
	selfUpdateReceiptShadowPassed: "预演通过",
	selfUpdateReceiptShadowFailed: "预演未通过",
	selfUpdateReceiptShadowSkipped: "预演已跳过",
	selfUpdateReceiptBypass: "bypass={why}",
	selfUpdateTurnHint: "有任务正在跑（或无法确认）：默认不升级以免打断。等它结束再试；确认要打断时用 CLI 加 --force-restart（会记录 bypass）。",
	// A4：渐进渲染的「显示更多」按钮（{n} = 该分区剩余未渲染的行数）
	showMoreRows: "显示更多（剩余 {n}）",
	expandAll: "全部展开",
	collapseAll: "全部收起",
	sources: "更新源",
	sourcesTitle: "更新源配置",
	sourcesHint: "版本检查与更新从启用的源获取；官方 npm 源、npmmirror 与 GitHub 官方仓库已预填。自定义源默认只作兜底（degraded），不与官方源混比版本；要让它参与权威裁决需显式勾选「权威」。http:// 源默认标注「明文·仅兜底」，升权威还须同时勾选「允许明文」。GitHub 源适用于仓库根 package.json 的 name 匹配包名、并以 GitHub Releases 发版的插件。",
	sourcesSaved: "更新源已保存，正在重新检查版本…",
	sourcesAuthoritativeConfirm: "将把非内置源升为「权威」：版本裁决与安装来源都以它为准。确认只对可信的内网/离线镜像开启？",
	resetSources: "恢复默认源",
	authoritative: "权威",
	authoritativeHint: "把该源升为权威层：版本裁决与安装以它为准（官方源不可用时仍可用）。只对可信的内网镜像/离线源开启。",
	allowInsecure: "允许明文",
	allowInsecureHint: "该源是 http:// 明文传输，默认只作兜底；升为权威必须同时显式确认此项。",
	plaintextFallback: "明文·仅兜底",
	plaintextAuthoritative: "明文·权威",
	plaintextFallbackHint: "明文 http:// 源：内容可在传输中被篡改，默认只作 fallback 兜底，不参与权威版本裁决。",
	addSource: "添加",
	remove: "删除",
	sourceName: "源名称",
	sourceUrl: "源地址 (https://…)",
	saveSources: "保存更新源",
	official: "官方",
	enabled: "启用",
	noSources: "没有启用的更新源，版本检查不可用。",
	resetToggles: "重置开关",
	resetConfirm: "确定还原所有由管理器修改的插件开关状态？（仅清除管理器写入的行，不影响用户自定义配置）",
	resetDone: "已还原所有开关状态。",
	archived: "架构保留",
	rescue: "救援",
	rescueTitle: "救援中心",
	rescueHint: "诊断加载失败的插件并隔离/卸载；一键修复会重置开关、隔离问题插件、清空缓存。独立救援页 /rescue 仍可在地址栏直接访问；右下角 🛟 按钮打开官方右侧栏的「快速检查与修复」，右侧栏不可用时回退外部控制台。",
	rescueDockTitle: "快速检查与修复",
	rescueDockGuide: "诊断并修复问题插件，无需打开设置页",
	rescueFallbackHint: "右侧栏不可用，已尝试打开外部控制台。若没有自动弹出，请手动在浏览器访问：",
	rescueDiagnose: "运行诊断",
	rescueModHealth: "🩺 mod 体检",
	rescueModHealthHint: "mod 体检（preflight 只读校验 + 引擎日志错误聚合）由启动器兜底页提供，点击「mod 体检」在启动器兜底页查看；救援诊断与本面板共用救援球入口。",
	rescueHintDesktop: "桌面形态不启动 3081 启动器的 mod 体检页；请使用本面板的「启动前自检」或「运行诊断」等动作（诊断加载失败的插件；启动前自检校验 profile 配置）。",
	rescueHintDelegated: "桌面形态（委托模式）：可以诊断加载失败的插件、对问题条目停用、对用户插件卸载，也可执行安全救援（隔离失败条目、安全修复、重启指引）；停用、卸载与修复由官方插件管理器执行，不会直接改写 profile。自动隔离开关、下载目录、换源与市场仍未开放；重启桌面应用请从系统托盘退出后重新打开。",
	// 1.3.2（P7）：桌面委托模式主页面
	delegatedBadge: "桌面 · 委托模式",
	delegatedIntro: "桌面形态下安装、启停、更新、卸载与自更新都交给官方插件管理器执行，drydock 不直接改写 profile。这里只列出你安装的插件；官方插件页仍然可用。",
	// 1.3.2-rc.3：委托页三页签与只读提示
	delegatedTabPlugins: "插件列表",
	delegatedTabOfficial: "官方可选包",
	delegatedTabOps: "操作与场景",
	delegatedReadOnlyHint: "当前策略已关闭委托写能力：以下只显示只读列表，不提供会失败的撤销/场景操作。",
	delegatedScenariosDisabled: "当前策略未开放场景应用。",
	delegatedCheck: "检查更新",
	delegatedChecking: "检查中…",
	delegatedCount: "已安装插件包",
	delegatedEmpty: "没有发现你安装的插件包。",
	delegatedEnable: "启用",
	delegatedDisable: "停用",
	delegatedUpdateTo: "更新",
	delegatedUpdating: "更新中…",
	delegatedRehearsalUnavailable: "当前宿主没有预演 RPC（modShadowTest / modShadowTestStatus），无法先隔离预演；为安全起见已停用桌面直接更新，请升级宿主后再试。",
	delegatedUpdateDoneHint: "已交给官方插件管理器执行：逐包结果见列表上方反馈条。若提示需要重启，请从系统托盘退出后重新打开 DSH 桌面版。",
	delegatedSaved: "已保存。",
	delegatedFailed: "操作失败。",
	delegatedUpdated: "已更新。",
	delegatedNoResult: "官方插件管理器没有返回结果。",
	delegatedMarketManaged: "由插件市场托管（无官方写地址）",
	delegatedMarketManagedHint: "该条目由 dshmarket 热挂载（mkt-* 行），官方 pluginManager 没有可写的 profile 补丁目标；请在插件市场里停用或卸载。",
	delegatedHint: "本版本桌面端已开放：插件安装（检查安装源、安装、构建脚本确认、取消安装）、条目启停、插件更新（先隔离预演，通过后才经官方插件管理器更新）、卸载、管理器自更新、官方可选包管理、操作历史与撤销、场景方案（写入受策略能力控制），以及安全救援（隔离失败条目、安全修复、重启指引）。尚未开放：市场安装、自动隔离、换源与下载目录。",
	delegatedInstallTitle: "安装插件",
	delegatedInstallHint: "支持 npm 包名、本地 tgz / 目录路径与 Git 地址。先「检查」确认安装源；只有检查通过后才能安装。所有安装都由官方插件管理器执行，drydock 不直接改写 profile。",
	delegatedInstallPlaceholder: "npm 包名 / 本地 tgz 或目录路径 / Git 地址",
	delegatedInstallInspect: "检查",
	delegatedInstallInspecting: "检查中…",
	delegatedInstallInstall: "安装",
	delegatedInstallInstallingShort: "安装中…",
	delegatedInstallInstalling: "正在安装…可能需要几分钟",
	delegatedInstallCancel: "取消安装",
	delegatedInstallCancelling: "正在取消…",
	delegatedInstallNeedSpec: "请先填写要安装的插件（npm 包名、本地 tgz 或目录路径、Git 地址）。",
	delegatedInstallUnsupported: "当前宿主没有委托安装 RPC（inspectInstall / installBundle / cancelInstall），请升级宿主。",
	delegatedInstallRefused: "该安装源不能安装。",
	delegatedInstallBundleYes: "bundle 插件：可安装",
	delegatedInstallBundleNo: "非 bundle 插件：可能无法作为插件包安装",
	delegatedInstallDone: "安装完成。",
	delegatedInstallFailed: "安装失败。",
	delegatedInstallCancelled: "已取消安装。",
	delegatedInstallBuildsTitle: "需要你确认构建脚本",
	delegatedInstallBuildsHint: "该包声明了安装期构建脚本（pnpm 默认不执行）。只有你明确允许后才会执行；确认后点击「允许这些脚本并重试」，不会自动批准。",
	delegatedInstallApprove: "允许这些脚本并重试",
	delegatedInstallApproving: "正在允许并重试…",
	rescueClean: "✓ 未发现加载失败或运行期错误。",
	rescueDisable: "禁用此插件",
	rescueUninstall: "卸载",
	rescueProtected: "救援保护条目",
	rescueRepair: "一键修复引擎",
	rescueRepairConfirm: "确认执行修复？将重置管理器开关、隔离全部失败插件并清空缓存。",
	rescueRepairDelegated: "隔离失败条目",
	rescueRepairConfirmDelegated: "确认执行安全救援？将经官方插件管理器停用加载失败的条目并清空缓存；不会直接改写 profile，也不会重启应用。",
	rescueRepairDone: "✓ 修复完成",
	rescueRestartHint: "重启命令：",
	rescueRestartHintDelegated: "重启指引：",
	rescueRestart: "重启引擎",
	rescueRestartConfirm: "确认重启 dsh web 引擎？当前页面将断连，约 3-5 秒后恢复（请刷新页面）。",
	rescueRestartDelegated: "重启指引",
	rescueRestartConfirmDelegated: "查看如何重启桌面应用？drydock 不会结束或拉起桌面应用。",
	rescueAuto: "失败插件自动隔离",
	rescueAutoSaved: "自动隔离设置已保存。",
	rescueUninstallList: "可卸载的 profile 依赖：",
	rescueUninstallConfirm: "确认卸载",
	// —— 来源人工修正 ——
	sourceOverrideHint: "来源标签（自动判定，可手动覆盖并持久化）",
	sourceAuto: "自动",
	sourceNpm: "npm",
	sourceGithub: "GitHub",
	sourceLocal: "本地",
	sourceBuiltin: "内置",
	// —— 事务化卸载 ——
	uninstallTitle: "卸载影响预览",
	uninstallRowHint: "卸载该插件",
	uninstallPreviewLoading: "正在分析影响范围…",
	uninstallPreviewFail: "影响预览失败",
	uninstallPreviewHint: "将执行事务化卸载：备份配置 → 删除目标包与补丁行 → 校验 → 异常自动回滚。请确认影响范围：",
	uninstallAffectedEntries: "将移除的插件条目",
	uninstallNoEntries: "该包没有注册插件条目（仅移除依赖）。",
	uninstallBundleRow: "该包在 bundles 清单中（将移除启动声明）。",
	uninstallPatchRows: "将清理的管理器开关行",
	uninstallDependents: "以下已安装插件依赖该包，卸载会造成依赖断裂",
	uninstallCascade: "级联卸载依赖插件",
	// —— 卸载前体检（P1-4：依赖断裂 / patch 残留 / 重复 service·端口）——
	uninstallVerdictLine: "本次卸载",
	uninstallVerdictSafe: "安全",
	uninstallVerdictCaution: "需注意",
	uninstallVerdictRisky: "有风险",
	uninstallCheckTitle: "卸载前体检",
	uninstallCheckHint: "三类只读检查：依赖断裂 / patch 残留 / 重复 service·端口（不会改动任何 profile 文件）",
	uninstallCheckHigh: "高风险",
	uninstallCheckWarning: "提示",
	uninstallCheckInfo: "信息",
	uninstallCheckEmpty: "没有需要提示的体检项。",
	uninstallSelfHint: "这是管理器自身：卸载前会先执行 bin/open-boot.mjs --uninstall 清理开机自启（停本 profile 守护 → 删 DSHWeb* 自启值 → 删 .vbs → 清 pid）。失败或超时不阻断卸载，结果会写进卸载报告与操作历史。",
	uninstallSelfReport: "管理器自身已卸载：重启引擎后本页面消失；如要装回，用 dsh plugin --profile <name> add dsh-drydock。",
	uninstallAutostartTitle: "开机自启清理",
	uninstallAutostartCleaned: "已完成",
	uninstallAutostartSkipped: "已跳过（包内没有 --uninstall，旧版本）",
	uninstallAutostartFailed: "未成功（不影响卸载）",
	uninstallAutostartTimeout: "超时（不影响卸载）",
	uninstallConfirm: "确认卸载",
	uninstalling: "卸载中…",
	uninstallStatusremoved: "已卸载",
	uninstallStatusrolledback: "已回滚",
	uninstallStatusfailed: "失败",
	"uninstallStatusnot-managed": "无法卸载",
	"uninstallStatusrehearsal-required": "需先预演卸载",
	uninstallVerifyOk: "卸载后自检通过，重启 profile 后生效。",
	uninstallReportRows: "清理的开关行",
	uninstallReportCascade: "级联卸载",
	uninstallResiduals: "残留目录（下次启动自动清理）",
	uninstallNotManaged: "该包不是本 profile 的依赖，无法卸载。",
	uninstallLocalBlocked: "本地包请用 dsh plugin --profile <name> remove 卸载。",
	done: "完成",
	cancel: "取消",
	// —— 1.3.2：mod 卡片（「全部插件」页聚合折叠）——
	modCardExpand: "展开详情",
	modCardCollapse: "收起详情",
	modCardToggleHint: "展开 / 收起该插件的详情折叠菜单（同一时刻只展开一张卡片）",
	modCardChildren: "{n} 个子包",
	modCardSummary: "摘要",
	modCardNoSummary: "（无摘要）",
	modCardSummaryExpand: "展开摘要",
	modCardSummaryCollapse: "收起摘要",
	modCardSummaryExpandHint: "展开完整摘要（点击后显示全部内容）",
	modCardSummaryCollapseHint: "收起摘要（恢复三行预览）",
	modCardSubpackages: "子包 / 条目（{n}）",
	modCardSourceLabel: "自选更新源",
	modCardRepo: "仓库",
	modCardRepoNpm: "npm 页",
	modCardRepoHint: "在新标签页打开插件仓库",
	modCardRepoNpmHint: "该条目没有提供仓库地址，在新标签页打开 npm 包页",
	modCardUpdateBadge: "{n} 项可更新",
	modCardMerged: "跨分区合并",
	modCardMergedHint: "同一插件聚合的子条目来自不同分区（核心 / 内置 / 用户）；卡片归属跟随主包所在分区",
	// —— 1.3.2：卸载预演（把隔离预演推广到卸载）——
	uninstallRehearseTitle: "卸载预演",
	uninstallRehearseIntro: "先在隔离目录与临时端口还原当前 profile 的依赖集并执行一次移除与校验（全程不碰当前引擎）；通过后才会出现并启用「确认卸载」。",
	uninstallRehearseStart: "预演卸载",
	uninstallRehearseRetry: "重新预演",
	uninstallRehearseRunning: "预演中…",
	uninstallRehearsePassed: "预演通过",
	uninstallRehearseFailed: "预演未通过",
	uninstallRehearseNotRun: "尚未预演：请先点「预演卸载」；预演通过前不能真正卸载。",
	uninstallRehearsePassHint: "预演通过：现在可以确认卸载（目标与级联范围已锁定）。",
	uninstallRehearseStale: "卸载目标或级联选项已变化，旧的预演结果已作废：请重新预演。",
	uninstallRehearseUnsupported: "当前宿主不支持卸载预演（缺少 modUninstallRehearse / modUninstallRehearseStatus RPC）：为安全起见已禁用「确认卸载」，请升级宿主后再试。",
	uninstallRehearseTimeout: "卸载预演超时（超过 6 分钟仍未结束）；可稍后重试或查看预演日志。",
	uninstallRehearsePhaseRunning: "进行中…",
	uninstallRehearsePhaseUninstall: "隔离卸载",
	uninstallRehearsePhaseDone: "完成",
	uninstallRehearseLog: "查看预演日志",
	uninstallRehearseElapsed: "已用",
	// —— 操作历史 ——
	history: "历史",
	historyTitle: "操作历史",
	historyHint: "最近 20 次操作（卸载/更新/开关/场景/重置），可一键撤销",
	historyEmpty: "暂无操作记录。",
	historyUndo: "撤销",
	historyUndone: "已撤销",
	// —— 场景方案 ——
	scenarios: "场景",
	scenarioTitle: "场景方案",
	scenarioHint: "保存当前插件启停组合，一键切换（应用前展示变更预览；受保护条目自动跳过）",
	scenarioName: "场景名称（如：办公 / 写作 / 演示）",
	scenarioSave: "保存当前状态",
	scenarioSaved: "场景已保存。",
	scenarioEmpty: "暂无场景。调整插件开关后点「保存当前状态」创建。",
	scenarioApply: "应用",
	scenarioApplyConfirm: "确认切换？",
	scenarioApplying: "切换中…",
	scenarioCalculating: "正在计算变更…",
	scenarioPreviewTitle: "切换预览（该场景会变更以下条目）：",
	scenarioCounts: "启/停",
	scenarioUpdate: "更新",
	scenarioUpdateHint: "用当前状态覆盖此场景",
	scenarioDelete: "删除",
	scenarioDeleteConfirm: "确认删除场景",
	scenarioApplied: "场景已应用",
	restartHint: "如运行期未收敛，重启 profile 后生效。",
	market: "市场",
	marketTitle: "获取插件",
	marketSearch: "搜索 dsh 插件（名称 / 关键词 / 描述）…",
	marketHint: "直接查 npm 上打了 dsh-plugin 关键词的插件：输入即搜（300ms 防抖），回车或点 ↻ 立刻重搜；完整包名一定命中。",
	marketIdle: "输入关键词开始搜；想看全部可按关键词 dsh-plugin 搜一次。",
	marketSearchRun: "立刻搜索",
	marketSearchDone: "搜索完成",
	marketRepo: "仓库",
	marketReadme: "README",
	marketHomepage: "主页",
	marketNpmPage: "npm 页",
	marketLinkSource: "来源：{source}",
	marketPromoText: "DSH 引擎船坞 · 如果它帮你省过一次重启，欢迎给个 Star ⭐",
	marketPromoReadme: "读 README",
	marketPromoGithub: "GitHub",
	marketPromoDismissForever: "不再提示",
	marketPromoDismissSession: "关闭提示（本次）",
	marketUnavailable: "当前宿主没有市场搜索 RPC（marketSearch），请升级宿主。",
	marketLoading: "搜索中…",
	marketLoadingFor: "正在搜「{q}」…",
	marketEmptyInstalled: "「{q}」已经装在本机（在上面的列表里就能管理）。",
	marketEmpty: "没有匹配的插件。",
	marketDirectNpmHint: "搜不到就直装：如果它是 npm 上的 DSH 插件，可以直接安装",
	marketDirectNpm: "从 npm 直装",
	marketMore: "加载更多",
	marketInstall: "安装",
	marketConfirmInstall: "确认安装？",
	marketInstalling: "安装中…",
	marketInstalledBadge: "已安装",
	marketLoadFail: "搜索失败",
	marketRetry: "重试",
	marketUpdated: "更新于",
	marketRehearseDialogTitle: "预演并安装",
	marketRehearseMode: "市场安装",
	marketRehearseTesting: "预演中…",
	marketRehearseInstallNow: "立即安装",
	marketRehearsePassHint: "预演通过：隔离环境装得起、起得来。确认后才会安装到当前环境。",
	marketRehearseInstalling: "正在安装…",
	marketRehearseInstallingShort: "安装中",
	marketRehearseCommitFailed: "安装失败，请重试。",
	marketRehearseTimeout: "安装预演超时，请重试。",
	marketRehearseStale: "预演结果已过期或目标已变化，请重新预演。",
	marketRehearseUnavailable: "当前宿主没有安装预演能力，已直接安装。",
	marketRehearsing: "预演中…",
	verifyTitle: "启动前自检",
	verifyRun: "运行检查",
	verifyOk: "✓ profile 配置正常，引擎可以正常启动。",
	verifyBad: "⚠ 发现问题（引擎可能无法启动）：",
	verifyHint: "损坏的 bundle（包未安装/未声明 dsh.bundle）或无法解析的 cordis.patch.yml 会让引擎在启动阶段失败——这是救援流程的首要修复目标；双击桌面快捷方式启动时也会自动执行同样的检查。",
	fixProfile: "修复引擎配置",
	fixProfileConfirm: "确认执行？将备份并隔离损坏的 bundle、还原损坏的补丁文件。",
	fixProfileDelegated: "安全修复",
	fixProfileConfirmDelegated: "确认执行安全修复？将经官方插件管理器停用损坏的 bundle；不会直接改写 profile，补丁损坏时会给出离线修复指引。",
	dlTitle: "下载目录（自动安装）",
	dlCheck: "检查下载",
	dlDir: "下载目录",
	dlHint: "用浏览器 / NDM / aria2 等任意方式把插件包（.tgz）下载到该目录，点击「检查下载」或重启后自动安装。NDM 扩展可直接捕获下载到此目录。",
	dlInstalled: "已安装：",
	dlFailed: "失败：",
	dlEmpty: "目录中没有待安装的新插件包。",
	agentGateTitle: "仍有 Agent 会话在运行",
	agentGateIntro: "为避免更新、卸载或重启打断正在进行的工作，请先等待这些会话结束，或确认强制打断。",
	agentGateRunning: "正在运行中的会话：",
	agentGateWait: "等待会话结束",
	agentGateWaitHint: "正在等待会话全部结束；结束后会自动继续刚才的操作。",
	agentGateForce: "强制打断",
	agentGateCancel: "取消本次操作",
	agentGateUnknownTitle: "无法确认 Agent 会话状态",
	agentGateUnknown: "宿主没有给出可确认的空闲状态。为避免误打断，操作已暂缓；可重试检查或取消。",
	agentGateRetry: "重试检查",
	agentGateCancelled: "已取消：本次操作没有执行。",
	agentGateWaiting: "正在等待会话结束",
	agentGateInterruptingTitle: "正在强制打断 Agent 会话",
	agentGateInterrupting: "正在取消运行中的会话并等待它们停止，请稍候…",
	agentGateStillRunning: "仍有会话尚未结束；可以继续等待，或再次强制打断。",
	agentGateInterruptFailed: "强制打断未完成："
};

const en = {
	tab: "Plugin manager",
	tabOfficial: "Official (optional)",
	tabAll: "All plugins",
	tabUpdate: "Updates",
	tabMarket: "Get plugins",
	thirdPartyTabSuffix: " ({id})",
	thirdPartySlotsToggle: "Show entries injected by third-party plugins (dshmarket, etc.; duplicates get their source)",
	addPluginToggle: "+ Add plugin",
	addPluginCollapse: "Collapse add plugin",
	tabOps: "Operations",
	tabMaintenance: "Maintenance",
	maintSettingsLabel: "Manager settings",
	maintSettingsDisplay: "Interface display",
	maintSettingsReset: "Plugin toggles",
	onlyUpdatable: "Updates only",
	pageSubtitle: "Takes over the built-in Plugins page · sidebar entry",
	// 1.1.5: the settings entry is a card only (don't nest the whole manager in the dialog)
	settingsEntryLabel: "Plugin manager (sidebar)",
	settingsEntryTitle: "The full manager lives in the sidebar",
	settingsEntryBody: "This is only the entry for the official built-in plugin inventory. Install / transactional uninstall + undo / update sources and evidence / rescue and diagnostics all live in the sidebar“Plugin manager” — same manager, just not squeezed into this dialog.",
	settingsEntryOpen: "Open in sidebar",
	settingsEntryHint: "You can also click“Plugin manager”in the left sidebar.",
	officialTitle: "Official optional plugins",
	officialIntro: "Capability bundles shipped with the engine but off by default. Some register their own configuration page.",
	officialEmpty: "No official optional plugins found.",
	officialUnavailable: "The engine's official plugin inventory is unavailable (pluginManager remote missing).",
	officialRefresh: "Refresh",
	officialRefreshing: "Refreshing…",
	officialCacheHint: "Official list served from the host cache (no engine round-trip per open)",
	officialStaleHint: "stale copy, refreshing in background",
	officialDegraded: "Refresh failed; showing the last successful data: ",
	officialInstall: "Enable",
	officialInstalling: "Enabling…",
	officialDisable: "Disable",
	officialInstalled: "Installed",
	officialNotInstalled: "Not installed",
	officialEnabled: "Enabled",
	officialNotEnabled: "Off",
	officialOptional: "Optional",
	officialItems: "Official plugins with their own page",
	officialOpen: "Open page",
	officialClose: "Collapse",
	exemptions: "Version exemptions",
	exemptionsEmpty: "No version exemptions.",
	exemptionRevoke: "Revoke",
	installHint: "Enabling installs this bundle through pnpm and may download packages.",
	title: "Engine & Plugin Console",
	profile: "Active profile",
	search: "Search by name, description or package",
	refresh: "Check updates and refresh",
	refreshDone: "Update check complete",
	refreshAborted: "Slow network: update check stopped at its total budget",
	refreshAbortedHint: ", results may be partial (failures are not cached); retry once the network recovers.",
	loading: "Reading plugins…",
	error: "Plugins are temporarily unavailable.",
	retry: "Retry",
	empty: "No plugins are available.",
	emptySearch: "No matching plugins.",
	legendNecessity: "Necessity",
	legendStatus: "Status",
	legendOrigin: "Origin",
	originLegend: "Origin",
	originAll: "All",
	originBuiltin: "Built-in",
	originUser: "User-installed",
	originUserHint: "Installed by you or an agent via `dsh plugin add` or the plugin market",
	configEntry: "Config",
	configEntryHint: "Open this plugin's own config panel (provided by the plugin itself)",
	configBundleEntry: "Plugin config",
	configMainPageHint: "Open this config page from the sidebar Plugin manager entry.",
	configOfficialPageHint: "This config page is provided by the official plugin. Open the matching item from the sidebar Plugins entry.",
	officialOpenConfigFailed: "Could not open the official config page. Open the sidebar Plugins entry and choose the matching item.",
	necessityCore: "Core components (engine-required — cannot be disabled)",
	badgeCore: "Core",
	necessityBuiltin: "Engine built-ins",
	badgeBuiltin: "Built-in",
	necessityUser: "User plugins",
	badgeUser: "User",
	badgeSubpackage: "Sub-package",
	modSubpackageHint: "A sub-package / component installed with its bundle; this switch affects only this row",
	recommendedTag: "Recommended",
	recommendedTagHint: "Recommended add-on: a third-party enhancement plugin suggested by the manager",
	managerBadge: "Manager",
	marketDetail: "Market",
	marketDetailHint: "View this plugin in the curated market (ADP)",
	statusError: "Error/Check",
	statusUpdate: "Update",
	statusDisabled: "Disabled",
	statusEnabled: "Enabled",
	enableEntry: "Enable",
	disableEntry: "Disable",
	versionUnknown: "version unknown",
	versionNetworkError: "network unreachable, retryable",
	versionNotFound: "not on the update source / no update",
	versionBackoff: "source rate-limited, retrying automatically",
	updateWithShadow: "Dry-run & update",
	updateWithShadowHint: "First installs and boots this version in an isolated environment (running plugins untouched), then updates; one-click rollback if it fails",
	updateInternal: "Built-in",
	updateInternalHint: "Skips the rehearsal and updates with the built-in downloader (HTTP/P2P/aria2); troubleshooting fallback only",
	updateAll: "Check updates",
	// 1.1.6: dry-run-then-update wizard (row / batch selected share it, same UI as the self-update dialog)
	shadowUpdateDialogTitle: "Dry-run & update",
	shadowUpdateNow: "Update now",
	shadowUpdatePassHint: "Dry run passed: this version installs and boots in isolation. Rollback stays one click away in history.",
	shadowUpdateUpdating: "Updating…",
	shadowUpdateDone: "Updated",
	shadowUpdateDoneHint: "Update dispatched: per-package results appear in the progress block and feedback bar above; if the host is still running it in the background, the progress block keeps reporting until done.",
	shadowUpdateRestart: "Restart engine to apply",
	shadowUpdateRestartHint: "Restart the engine for the new version/plugin to take effect: the engine restarts in about 2 seconds and the page may briefly disconnect.",
	shadowUpdateRestarting: "Restarting engine…",
	shadowUpdateRestartQueued: "Restart requested; refresh the page if it disconnects.",
	shadowUpdateCombinedCount: "{n} packages (combined dry run)",
	shadowUpdateStaleSpec: "Another batch with different targets is still running; retry later.",
	shadowUpdateSkippedAfterFailure: "An earlier package failed rehearsal; the remaining ones were stopped early.",
	shadowUpdateSessionEstimate: "Estimated {n} rehearsal session(s), {min}+ minutes (single-package rehearsals are slower than combined/full-environment).",
	shadowUpdateUpdateFailed: "The update returned no result; check the progress block and retry.",
	shadowUpdateUnavailable: "This host has no dry-run RPC; updated directly.",
	shadowUpdateKeepInBackground: "Keep in background",
	shadowUpdateCloseWhileUpdating: "The update keeps running in the background; progress stays above.",
	shadowTestTimeout: "Dry run exceeded 6 minutes; retry later or check the isolation log.",
	selectAllUpdatable: "Select updatable",
	deselectAll: "Deselect all",
	batchSelected: "Selected",
	batchShadowUpdate: "Dry-run & update selected",
	batchShadowUpdateHint: "First installs and boots all selected packages together in one isolated environment, then updates them in one go",
	batchShadowUpdateLimit: "At most {n} packages per combined dry run; reduce the selection.",
	batchShadowSingleTooMany: "Single-package rehearsal is too slow for more than {n} packages; switched to full-environment rehearsal.",
	batchShadowStaleSelect: "Nothing left to update in this selection; cleared.",
	batchCancel: "Clear selection",
	// 1.1.7: batch updates always rehearse first; policy is user-selectable
	batchUpdateAll: "Rehearse & update all",
	batchUpdateAllHint: "Runs the rehearsal policy first; only passing targets are updated (no more direct updates).",
	updateRehearsalLabel: "Rehearsal",
	updateRehearsalSingle: "Each alone",
	updateRehearsalCombined: "Combined (this batch)",
	updateRehearsalFull: "Whole env (all plugins)",
	updateRehearsalHint: "Before updating: Each alone = one isolated rehearsal per plugin; Combined = all updates in one isolated environment; Whole env = the entire plugin environment (including non-updating plugins) rehearsed together",
	updateRehearsalSaved: "Rehearsal policy saved.",
	updateRehearsalSaveFailed: "Could not save the rehearsal policy; reverted",
	shadowUpdateModeSingle: "Isolated rehearsal per plugin ({n} packages)",
	shadowUpdateModeCombined: "Combined rehearsal ({n} packages)",
	shadowUpdateModeFull: "Whole-environment rehearsal (entire plugin set + {n} updates)",
	shadowUpdateSingleProgress: "Isolated rehearsal {i}/{n}: {pkg}",
	shadowUpdatePartial: "Some rehearsals failed",
	shadowUpdatePartialNow: "Update the {n} that passed",
	shadowUpdatePartialHint: "Failed items are not updated; see the list for reasons and retry them separately",
	progressRunning: "Updating",
	progressDone: "Update finished",
	progressFailed: "Update failed",
	progressDismiss: "Dismiss (returns on the next update)",
	// 1.2.5 (P1-8): explicit terminal states for background watches
	backgroundUpdateDone: "Background update finished.",
	backgroundUpdateFailed: "Background update failed; see the log for details.",
	backgroundUpdateWatchTimeout: "Background update watch exceeded 10 minutes and stopped auto-refreshing; check the log for the result.",
	backgroundDownloadWatchTimeout: "Background download watch exceeded 10 minutes and stopped; check the download folder in the rescue panel later.",
	upToDate: "Already up to date",
	notManaged: "ships with install",
	updateAvailable: "updates",
	updateBarCount: "{n} updates available",
	// 1.1.0: self-update
	selfUpdateTitle: "Drydock itself",
	selfUpdateUpToDate: "Up to date ({v})",
	selfUpdateCheck: "Check self-update",
	selfUpdateChecking: "Checking… (download + verify)",
	selfUpdateNow: "Update now",
	selfUpdateLater: "Later",
	selfUpdateRunning: "Updating: the engine will restart briefly — reload this page afterwards",
	selfUpdateDesktopOnly: "Self-update cannot be installed in-app right now: on desktop the official plugin manager performs it — make sure that manager is available and self-update is not disabled by policy, or use the bundled CLI as prompted",
	// 1.1.5: self-update dialog (install button only after a passing dry run)
	selfUpdateRunDialog: "Preview & update…",
	selfUpdatePretest: "Preview current version",
	selfUpdateDialogTitle: "Self-update · isolated dry run",
	selfUpdateCurrent: "current",
	selfUpdateDialogIntro: "Installs the target version into an isolated home and boots it on a temporary port (the running engine is never touched). Only a passing run reveals“Install & restart”; a failing one shows the reason and the log.",
	selfUpdatePhasePrepare: "prepare",
	selfUpdatePhaseInstall: "install",
	selfUpdatePhaseStart: "start",
	selfUpdatePhaseReady: "ready",
	selfUpdatePhaseStop: "stop",
	selfUpdatePhaseCleanup: "cleanup",
	selfUpdateRunningNow: "running…",
	selfUpdateInstallNow: "Install & restart",
	selfUpdateInstallHint: "Restarts the engine (~10–12s); refresh the page afterwards.",
	selfUpdateInstallHintDelegated: "Drydock will be updated through the official plugin manager: it takes effect immediately when hot-applied; otherwise you will be told to reopen the desktop app.",
	selfUpdateNoPending: "Already up to date; nothing to install.",
	selfUpdateNoPendingHint: "No pending update: the dry run installs the CURRENT version from the registry. If that version is not published yet the download fails — that is expected; try again after it is published.",
	selfUpdateRetry: "Retry",
	selfUpdateClose: "Close",
	selfUpdateCancel: "Cancel",
	selfUpdateUnavailable: "This host has no dry-run capability (RPC unavailable); use the CLI: dsh-drydock-update --test",
	selfUpdateTimeout: "The dry run did not return within 4 minutes; try again later.",
	selfUpdateInstalling: "Installing: download / verify / stage…",
	selfUpdateStaged: "Staged; restarting",
	selfUpdateRestarting: "Restart started: the engine restarts briefly; refresh this page when done",
	selfUpdateInstallingShort: "installing",
	selfUpdateDone: "installed",
	selfUpdateErrorShort: "error",
	// 1.1.5: self-update dry run (install + boot once in an isolated profile)
	selfUpdateTest: "Test (isolated boot)",
	selfUpdateTesting: "Testing…",
	selfUpdateTestPassed: "Dry run passed",
	selfUpdateTestFailed: "Dry run failed",
	selfUpdateTestPhase: "phase",
	selfUpdateTestLog: "Show dry-run log",
	selfUpdateTestNote: "Installs the target version into an isolated home and boots it on a temporary port, then cleans up. The running engine is never touched. Passing means “it installs and boots”, not “the upgrade is seamlessly safe”.",
	// 1.2.0 (B2): shadow boot in the real update flow + receipt + active-turn notice
	selfUpdateShadowing: "Dry run in progress: the new version is booting in isolation; the live engine is untouched",
	selfUpdateReceiptLine: "Last update: {from} → {to}",
	selfUpdateReceiptDowntime: "downtime {s}s",
	selfUpdateReceiptRollbackPoint: "rollback point {v}",
	selfUpdateReceiptRolledBack: "rolled back to {to}",
	selfUpdateReceiptShadowPassed: "dry run passed",
	selfUpdateReceiptShadowFailed: "dry run failed",
	selfUpdateReceiptShadowSkipped: "dry run skipped",
	selfUpdateReceiptBypass: "bypass={why}",
	selfUpdateTurnHint: "A turn is running (or cannot be confirmed): the update is refused by default so it does not interrupt it. Retry once it ends; to interrupt anyway, run the CLI with --force-restart (the bypass is recorded).",
	// A4: progressive rendering "show more" button ({n} = remaining rows in this section)
	showMoreRows: "Show more ({n} remaining)",
	expandAll: "Expand all",
	collapseAll: "Collapse all",
	sources: "Sources",
	sourcesTitle: "Update sources",
	sourcesHint: "Version checks and updates use the enabled sources; the official npm source, npmmirror and the GitHub official repo are pre-filled. A custom source only acts as a fallback (degraded) by default — it does not compete with the official source unless you explicitly mark it authoritative. http:// sources are labelled plaintext·fallback-only; making one authoritative also requires the explicit allow-plaintext confirmation. A GitHub source applies to packages whose repo-root package.json name matches and which release via GitHub Releases.",
	sourcesSaved: "Sources saved; re-checking versions…",
	sourcesAuthoritativeConfirm: "This will promote a non-built-in source to authoritative: version resolution and installs will follow it. Enable only for a trusted internal mirror / offline registry?",
	resetSources: "Reset to defaults",
	authoritative: "authoritative",
	authoritativeHint: "Trust this source as authoritative: version resolution and installs use it (still usable when the official source is unreachable). Enable only for a trusted internal mirror / offline registry.",
	allowInsecure: "allow plaintext",
	allowInsecureHint: "This source uses plaintext http:// and is fallback-only by default; making it authoritative requires this explicit confirmation.",
	plaintextFallback: "plaintext · fallback only",
	plaintextAuthoritative: "plaintext · authoritative",
	plaintextFallbackHint: "Plaintext http:// source: content can be modified in transit; it is fallback-only and never participates in authoritative version resolution by default.",
	addSource: "Add",
	remove: "Remove",
	sourceName: "Name",
	sourceUrl: "URL (https://…)",
	saveSources: "Save sources",
	official: "official",
	enabled: "enabled",
	noSources: "No enabled sources; version checks unavailable.",
	resetToggles: "Reset toggles",
	resetConfirm: "Reset every plugin toggle changed by this manager? (Only manager-owned rows are cleared; your own config is untouched.)",
	resetDone: "All toggles have been reset.",
	archived: "archived",
	rescue: "Rescue",
	rescueTitle: "Rescue center",
	rescueHint: "Diagnose failing plugins and quarantine/uninstall them; one-click repair resets toggles, quarantines failing plugins and clears caches. The standalone rescue page /rescue is still reachable by URL; the 🛟 button (bottom right) opens \"Quick check & repair\" in the official right sidebar, falling back to the external console when the sidebar is unavailable.",
	rescueDockTitle: "Quick check & repair",
	rescueDockGuide: "Diagnose and fix failing plugins without opening settings",
	rescueFallbackHint: "The right sidebar is unavailable. Tried to open the external console; if it did not open, visit this address in your browser:",
	rescueDiagnose: "Diagnose",
	rescueModHealth: "Mod health check",
	rescueModHealthHint: "Mod health (preflight read-only check + engine log error aggregation) is served by the launcher fallback page; open it from the launcher page.",
	rescueHintDesktop: "The desktop build does not open the launcher mod-health page on port 3081; use \"Pre-boot check\" or \"Diagnose\" in this panel instead (Diagnose finds failing plugins; Pre-boot check validates the profile).",
	rescueHintDelegated: "Desktop (delegated mode): Diagnose failing plugins, disable problematic entries, uninstall your plugins, and run safe rescue (quarantine failing entries, safe fix, restart guidance); disabling, uninstalling and fixing are executed by the official plugin manager and never rewrite the profile directly. Auto-quarantine, download folder, sources and market remain unavailable; to restart the desktop app, exit it from the system tray and open it again.",
	// 1.3.2 (P7): desktop delegated main page
	delegatedBadge: "Desktop · Delegated",
	delegatedIntro: "On desktop, installing, enabling, updating, uninstalling and self-update are executed by the official plugin manager; drydock never rewrites the profile directly. Only the plugins you installed are listed here; the official plugins page remains available.",
	// 1.3.2-rc.3: delegated page tabs and read-only hints
	delegatedTabPlugins: "Plugins",
	delegatedTabOfficial: "Official optional bundles",
	delegatedTabOps: "Operations & scenarios",
	delegatedReadOnlyHint: "Delegation is disabled by the current policy: only read-only lists are shown, and undo/scenario write actions are hidden.",
	delegatedScenariosDisabled: "Scenario presets are disabled by the current policy.",
	delegatedCheck: "Check for updates",
	delegatedChecking: "Checking…",
	delegatedCount: "Installed plugin packages",
	delegatedEmpty: "No plugin packages installed by you were found.",
	delegatedEnable: "Enable",
	delegatedDisable: "Disable",
	delegatedUpdateTo: "Update",
	delegatedUpdating: "Updating…",
	delegatedRehearsalUnavailable: "This host has no rehearsal RPC (modShadowTest / modShadowTestStatus), so the isolated dry-run cannot run. Direct desktop updates are disabled for safety; upgrade the host and try again.",
	delegatedUpdateDoneHint: "Handed to the official plugin manager: per-package results appear in the feedback bar above the list. If a restart is required, quit from the system tray and reopen the DSH desktop app.",
	delegatedSaved: "Saved.",
	delegatedFailed: "Operation failed.",
	delegatedUpdated: "Updated.",
	delegatedNoResult: "The official plugin manager returned no result.",
	delegatedMarketManaged: "Managed by the plugin market (no official patch target)",
	delegatedMarketManagedHint: "This entry is hot-mounted by dshmarket (mkt-* row). The official pluginManager has no writable profile patch target; disable or uninstall it from the market instead.",
	delegatedHint: "Available on desktop in this version: plugin install (inspect source, install, approve build scripts, cancel), entry enable/disable, plugin updates (isolated dry-run first, then the official plugin manager applies the update), uninstall, manager self-update, official optional bundles, operation history with undo, and scenario presets (write actions follow policy capabilities), plus safe rescue (quarantine failing entries, safe fix, restart guidance). Not yet available: market install, auto-quarantine, sources and download folder.",
	delegatedInstallTitle: "Install plugin",
	delegatedInstallHint: "Accepts an npm package name, a local tgz / directory path, or a Git URL. Click Inspect first; installing is only offered after inspection passes. The official plugin manager performs every install; drydock never rewrites the profile directly.",
	delegatedInstallPlaceholder: "npm package name / local tgz or directory path / Git URL",
	delegatedInstallInspect: "Inspect",
	delegatedInstallInspecting: "Inspecting…",
	delegatedInstallInstall: "Install",
	delegatedInstallInstallingShort: "Installing…",
	delegatedInstallInstalling: "Installing… this may take several minutes",
	delegatedInstallCancel: "Cancel install",
	delegatedInstallCancelling: "Cancelling…",
	delegatedInstallNeedSpec: "Enter the plugin to install first (npm package name, local tgz or directory path, Git URL).",
	delegatedInstallUnsupported: "This host does not expose the delegated install RPCs (inspectInstall / installBundle / cancelInstall); upgrade the host.",
	delegatedInstallRefused: "This install source cannot be installed.",
	delegatedInstallBundleYes: "bundle plugin: installable",
	delegatedInstallBundleNo: "not a bundle plugin: may not be installable as a plugin package",
	delegatedInstallDone: "Installed.",
	delegatedInstallFailed: "Install failed.",
	delegatedInstallCancelled: "Install cancelled.",
	delegatedInstallBuildsTitle: "Build scripts need your approval",
	delegatedInstallBuildsHint: "This package declares install-time build scripts (pnpm does not run them by default). They only run after you explicitly allow them; click “Allow these scripts and retry”. Approval is never automatic.",
	delegatedInstallApprove: "Allow these scripts and retry",
	delegatedInstallApproving: "Allowing and retrying…",
	rescueClean: "✓ No failing plugins found.",
	rescueDisable: "Disable",
	rescueUninstall: "Uninstall",
	rescueProtected: "protected",
	rescueRepair: "Repair harness",
	rescueRepairConfirm: "Run repair? This resets manager toggles, quarantines every failing plugin and clears caches.",
	rescueRepairDelegated: "Quarantine failing entries",
	rescueRepairConfirmDelegated: "Run safe rescue? Failing entries will be disabled through the official plugin manager and caches cleared; the profile is not rewritten and the app is not restarted.",
	rescueRepairDone: "✓ Repair done",
	rescueRestartHint: "Restart command:",
	rescueRestartHintDelegated: "Restart guidance: ",
	rescueRestart: "Restart engine",
	rescueRestartConfirm: "Restart the dsh web engine? This page will disconnect and return in ~3-5s (refresh then).",
	rescueRestartDelegated: "Restart guidance",
	rescueRestartConfirmDelegated: "Show how to restart the desktop app? Drydock will not stop or launch it.",
	rescueAuto: "Auto-quarantine failing plugins",
	rescueAutoSaved: "Auto-quarantine setting saved.",
	rescueUninstallList: "Uninstallable profile dependencies:",
	rescueUninstallConfirm: "Uninstall",
	// —— Source override ——
	sourceOverrideHint: "Source label (auto-detected; can be overridden and persisted)",
	sourceAuto: "auto",
	sourceNpm: "npm",
	sourceGithub: "GitHub",
	sourceLocal: "local",
	sourceBuiltin: "built-in",
	// —— Transactional uninstall ——
	uninstallTitle: "Uninstall impact preview",
	uninstallRowHint: "Uninstall this plugin",
	uninstallPreviewLoading: "Analyzing impact…",
	uninstallPreviewFail: "Preview failed",
	uninstallPreviewHint: "Transactional uninstall: backup configs → remove the package and patch rows → verify → automatic rollback on failure. Review the impact:",
	uninstallAffectedEntries: "Plugin entries to be removed",
	uninstallNoEntries: "This package registers no plugin entries (dependency only).",
	uninstallBundleRow: "It is listed in the profile bundles (boot declaration will be removed).",
	uninstallPatchRows: "Manager patch rows to be cleaned",
	uninstallDependents: "These installed plugins depend on this package; uninstalling will break them",
	uninstallCascade: "Cascade-uninstall dependents",
	// —— Pre-uninstall health check (P1-4) ——
	uninstallVerdictLine: "This uninstall",
	uninstallVerdictSafe: "safe",
	uninstallVerdictCaution: "needs attention",
	uninstallVerdictRisky: "risky",
	uninstallCheckTitle: "Pre-uninstall check",
	uninstallCheckHint: "Three read-only checks: broken dependencies / patch leftovers / duplicate services·ports (no profile file is modified)",
	uninstallCheckHigh: "high risk",
	uninstallCheckWarning: "note",
	uninstallCheckInfo: "info",
	uninstallCheckEmpty: "No findings to report.",
	uninstallSelfHint: "This is the manager itself: before removal it runs bin/open-boot.mjs --uninstall to clear autostart (stops this profile's daemon → deletes DSHWeb* Run values → deletes .vbs shims → clears the pid file). Failure or timeout never blocks the uninstall, and the outcome is written to the report and operation history.",
	uninstallSelfReport: "The manager itself was removed: this page disappears after an engine restart; reinstall with dsh plugin --profile <name> add dsh-drydock.",
	uninstallAutostartTitle: "Autostart cleanup",
	uninstallAutostartCleaned: "done",
	uninstallAutostartSkipped: "skipped (no --uninstall in this package — older version)",
	uninstallAutostartFailed: "did not succeed (uninstall unaffected)",
	uninstallAutostartTimeout: "timed out (uninstall unaffected)",
	uninstallConfirm: "Confirm uninstall",
	uninstalling: "Uninstalling…",
	uninstallStatusremoved: "Removed",
	uninstallStatusrolledback: "Rolled back",
	uninstallStatusfailed: "Failed",
	"uninstallStatusnot-managed": "Not managed",
	"uninstallStatusrehearsal-required": "Uninstall rehearsal required",
	uninstallVerifyOk: "Post-uninstall health check passed; it takes effect after a profile restart.",
	uninstallReportRows: "Patch rows cleaned",
	uninstallReportCascade: "Cascade removed",
	uninstallResiduals: "Residual directories (auto-cleaned at next start)",
	uninstallNotManaged: "This package is not a dependency of this profile; it cannot be uninstalled.",
	uninstallLocalBlocked: "Local package — use `dsh plugin --profile <name> remove`.",
	done: "Done",
	cancel: "Cancel",
	// —— 1.3.2: mod cards (aggregated / collapsible rows on the All plugins page) ——
	modCardExpand: "Show details",
	modCardCollapse: "Hide details",
	modCardToggleHint: "Expand / collapse this plugin's detail menu (only one card is open at a time)",
	modCardChildren: "{n} sub-packages",
	modCardSummary: "Summary",
	modCardNoSummary: "(no summary)",
	modCardSummaryExpand: "Show summary",
	modCardSummaryCollapse: "Hide summary",
	modCardSummaryExpandHint: "Show the full summary",
	modCardSummaryCollapseHint: "Hide the summary and restore the three-line preview",
	modCardSubpackages: "Sub-packages / entries ({n})",
	modCardSourceLabel: "Update source",
	modCardRepo: "Repository",
	modCardRepoNpm: "npm page",
	modCardRepoHint: "Open the plugin repository in a new tab",
	modCardRepoNpmHint: "This entry provides no repository URL; open the npm package page in a new tab",
	modCardUpdateBadge: "{n} updatable",
	modCardMerged: "Merged across sections",
	modCardMergedHint: "Sub-entries of this plugin span multiple sections (core / builtin / user); the card stays with the main package's section",
	// —— 1.3.2: uninstall rehearsal (extend the isolated rehearsal to uninstall) ——
	uninstallRehearseTitle: "Uninstall rehearsal",
	uninstallRehearseIntro: "First restores this profile's dependencies in an isolated directory and temporary port, then removes the target and verifies the result (the live engine is untouched). \"Confirm uninstall\" only becomes available after the rehearsal passes.",
	uninstallRehearseStart: "Rehearse uninstall",
	uninstallRehearseRetry: "Rehearse again",
	uninstallRehearseRunning: "Rehearsing…",
	uninstallRehearsePassed: "Rehearsal passed",
	uninstallRehearseFailed: "Rehearsal failed",
	uninstallRehearseNotRun: "Not rehearsed yet: click \"Rehearse uninstall\" first; the real uninstall stays disabled until a rehearsal passes.",
	uninstallRehearsePassHint: "Rehearsal passed: you can now confirm the uninstall (target and cascade scope are locked).",
	uninstallRehearseStale: "The uninstall target or cascade option changed, so the previous rehearsal result is void: rehearse again.",
	uninstallRehearseUnsupported: "This host does not support uninstall rehearsal (no modUninstallRehearse / modUninstallRehearseStatus RPC): \"Confirm uninstall\" is disabled for safety; upgrade the host and try again.",
	uninstallRehearseTimeout: "Uninstall rehearsal timed out (still running after 6 minutes); retry later or check the rehearsal log.",
	uninstallRehearsePhaseRunning: "running…",
	uninstallRehearsePhaseUninstall: "Isolated uninstall",
	uninstallRehearsePhaseDone: "Done",
	uninstallRehearseLog: "Show rehearsal log",
	uninstallRehearseElapsed: "elapsed",
	// —— Operation history ——
	history: "History",
	historyTitle: "Operation history",
	historyHint: "Last 20 operations (uninstall/update/toggle/scenario/reset), one-click undo",
	historyEmpty: "No operations yet.",
	historyUndo: "Undo",
	historyUndone: "undone",
	// —— Scenarios ——
	scenarios: "Scenarios",
	scenarioTitle: "Scenarios",
	scenarioHint: "Save the current plugin state as a named scenario and switch with one click (change preview before applying; protected entries are skipped)",
	scenarioName: "Scenario name (e.g. office / writing / demo)",
	scenarioSave: "Save current state",
	scenarioSaved: "Scenario saved.",
	scenarioEmpty: "No scenarios. Toggle plugins, then click \"Save current state\".",
	scenarioApply: "Apply",
	scenarioApplyConfirm: "Confirm switch?",
	scenarioApplying: "Switching…",
	scenarioCalculating: "Calculating changes…",
	scenarioPreviewTitle: "Preview (this scenario changes):",
	scenarioCounts: "on/off",
	scenarioUpdate: "Update",
	scenarioUpdateHint: "Overwrite this scenario with the current state",
	scenarioDelete: "Delete",
	scenarioDeleteConfirm: "Delete scenario",
	scenarioApplied: "Scenario applied",
	restartHint: "If runtime state does not converge, restart the profile.",
	market: "Market",
	marketTitle: "Get plugins",
	marketSearch: "Search dsh plugins (name / keyword / description)…",
	marketHint: "Searches npm for packages tagged dsh-plugin: type to search (300ms debounce), press Enter or ↻ to search now; an exact package name always hits.",
	marketIdle: "Type a keyword to search; to see everything, search for dsh-plugin.",
	marketSearchRun: "Search now",
	marketSearchDone: "Search complete",
	marketRepo: "Repo",
	marketReadme: "README",
	marketHomepage: "Homepage",
	marketNpmPage: "npm page",
	marketLinkSource: "Source: {source}",
	marketPromoText: "DSH engine drydock · If it saved you a restart, a GitHub star is appreciated ⭐",
	marketPromoReadme: "README",
	marketPromoGithub: "GitHub",
	marketPromoDismissForever: "Don't show again",
	marketPromoDismissSession: "Dismiss for this session",
	marketUnavailable: "This host has no market search RPC (marketSearch); upgrade the host.",
	marketLoading: "Searching…",
	marketLoadingFor: "Searching for “{q}”…",
	marketEmptyInstalled: "“{q}” is already installed (manage it in the list above).",
	marketEmpty: "No matching plugins.",
	marketDirectNpmHint: "Not found? Install directly if it is a DSH plugin on npm:",
	marketDirectNpm: "Install from npm",
	marketMore: "Load more",
	marketInstall: "Install",
	marketConfirmInstall: "Confirm install?",
	marketInstalling: "Installing…",
	marketInstalledBadge: "Installed",
	marketLoadFail: "Search failed",
	marketRetry: "Retry",
	marketUpdated: "Updated",
	marketRehearseDialogTitle: "Rehearse & install",
	marketRehearseMode: "Market install",
	marketRehearseTesting: "Rehearsing…",
	marketRehearseInstallNow: "Install now",
	marketRehearsePassHint: "Rehearsal passed: it installs and boots in isolation. Nothing is installed until you confirm.",
	marketRehearseInstalling: "Installing…",
	marketRehearseInstallingShort: "Installing",
	marketRehearseCommitFailed: "Install failed. Please retry.",
	marketRehearseTimeout: "Install rehearsal timed out. Please retry.",
	marketRehearseStale: "The rehearsal result has expired or the target changed. Please rehearse again.",
	marketRehearseUnavailable: "This host has no install rehearsal RPC; installed directly.",
	marketRehearsing: "Rehearsing…",
	verifyTitle: "Pre-boot check",
	verifyRun: "Run check",
	verifyOk: "✓ Profile configuration is healthy; the engine can boot.",
	verifyBad: "⚠ Issues found (the engine may fail to boot):",
	verifyHint: "Broken bundles (uninstalled / no dsh.bundle) or an unparsable cordis.patch.yml fail the engine during boot — the primary rescue target. The desktop shortcut runs the same check on double-click.",
	fixProfile: "Fix engine config",
	fixProfileConfirm: "Run fix? Broken bundles will be backed up and removed from the profile; a corrupt patch file will be restored.",
	fixProfileDelegated: "Safe fix",
	fixProfileConfirmDelegated: "Run safe fix? Broken bundles will be disabled through the official plugin manager; the profile is not rewritten, and a corrupt patch file will produce offline repair guidance.",
	dlTitle: "Download folder (auto-install)",
	dlCheck: "Check folder",
	dlDir: "Download folder",
	dlHint: "Download plugin packages (.tgz) into this folder with any tool (browser / NDM / aria2), then click \"Check folder\" or restart — they are installed automatically. The NDM extension can capture downloads there.",
	dlInstalled: "Installed:",
	dlFailed: "Failed:",
	dlEmpty: "No new packages waiting in the download folder.",
	agentGateTitle: "Agent sessions are still running",
	agentGateIntro: "To keep an update, uninstall, or restart from interrupting work in progress, wait for these sessions to finish or confirm an immediate interruption.",
	agentGateRunning: "Running sessions:",
	agentGateWait: "Wait for sessions to finish",
	agentGateWaitHint: "Waiting for all sessions to finish. The operation will continue automatically once they are done.",
	agentGateForce: "Interrupt now",
	agentGateCancel: "Cancel this operation",
	agentGateUnknownTitle: "Cannot confirm agent session state",
	agentGateUnknown: "The host did not report a confirmed idle state. The operation is paused to avoid interrupting something unexpectedly; retry the check or cancel.",
	agentGateRetry: "Retry check",
	agentGateCancelled: "Cancelled: the operation was not performed.",
	agentGateWaiting: "Waiting for sessions to finish",
	agentGateInterruptingTitle: "Interrupting agent sessions",
	agentGateInterrupting: "Cancelling running sessions and waiting for them to stop…",
	agentGateStillRunning: "Some sessions are still running; you can keep waiting or try interrupting again.",
	agentGateInterruptFailed: "The interruption could not be completed:"
};

const inject = [
	"slots",
	"locale",
	"remote"
];

/**
 * 桌面门控纯函数（1.2.3-desktop.1）：官方桌面页面来自 dsh-app://，且桌面插件的官方页由
 * Electron / PROTECTED_PLUGINS 独占；页面协议或宿主 snapshot.hostForm 任一判 desktop 时，
 * drydock 不接管插件页（保留救援球与后端能力）。其余情况保持网页版行为（旧宿主无 hostForm → 照旧）。
 */
function shouldTakeOverPluginPage(protocol, hostForm) {
	return protocol !== "dsh-app:" && hostForm !== "desktop";
}

/** —— 1.3.0-rc.3：官方右侧栏「快速检查与修复」tab —— */
const RESCUE_DOCK_ID = "dsh-drydock/rescue"; // tab 类型 id，同时是 seat 的 key（TabSlot 的 entryKey = definition.id）
const RESCUE_DOCK_KIND = "drydock-rescue"; // TabRecord.kind，openTab 时传它
const RESCUE_DOCK_POLL_MS = 250;
const RESCUE_DOCK_POLL_MAX = 80; // 约 20s：右侧栏服务晚到时不无限定时
const RESCUE_DOCK_CLICK_WAIT_MS = 1500; // 点球时若 tab 尚未注册完（启动竞态），最多短等这么久

/**
 * 悬浮球回退也失败时的用户可见提示（不阻塞界面，8 秒后自动移除）。
 * 注意：不把 window.open 返回 null 当失败 —— 桌面主窗口的 setWindowOpenHandler 对 http(s) 走
 * shell.openExternal 后返回 deny（window.open 拿回 null），此时系统浏览器实际已被拉起。
 * 只在 window.open 缺失或抛错时提示“失败”；返回 null 时也给出含地址的提示，方便手动打开。
 */
let rescueHintTimer = null;
function showRescueFallbackHint(message) {
	if (typeof document === "undefined" || document.body === null) return;
	try {
		for (const old of document.querySelectorAll("[data-drydock-rescue-hint]")) {
			if (old.parentNode !== null) old.parentNode.removeChild(old);
		}
		if (rescueHintTimer !== null) {
			try { clearTimeout(rescueHintTimer); } catch { /* 忽略 */ }
			rescueHintTimer = null;
		}
		const hint = document.createElement("div");
		hint.setAttribute("role", "status");
		hint.setAttribute("data-drydock-rescue-hint", "1");
		hint.setAttribute("translate", "no");
		hint.classList.add("notranslate");
		hint.textContent = message;
		hint.style.cssText = "position:fixed;right:14px;bottom:64px;z-index:2147483001;box-sizing:border-box;max-width:340px;padding:8px 12px;border:1px solid #d64541;border-radius:8px;background:#1f1f1f;color:#fff;font-size:12px;line-height:1.5;white-space:pre-wrap;word-break:break-all;box-shadow:0 2px 10px rgba(0,0,0,.45);";
		document.body.appendChild(hint);
		rescueHintTimer = setTimeout(() => {
			rescueHintTimer = null;
			if (hint.parentNode !== null) hint.parentNode.removeChild(hint);
		}, 8000);
	} catch { /* 提示失败不影响主流程 */ }
}

/**
 * 把「快速检查与修复」接进官方右侧栏。两段注册（与 wallpaper-engine / better-sidebar 同一条公开路径）：
 *   ① tab 类型：sidebarRightTabs.register({ id, kind, title, guide, ... })；
 *   ② tab 本体：slots.register({ name: "sidebar.right.pane.tab", key: id }, 组件)。
 * 存在性门用 `slots.inject("sidebar.right.pane.tab", cb)`：旧宿主/没有右侧栏时 cb 根本不跑。
 * sidebarRightTabs / sidebarRight 是可选服务，**不能**写进 inject 数组（低版本会把插件 park）：
 * 在 cb 里用 scope.get 短轮询等服务就绪（启动竞态），拿到才注册。
 * 返回 { open(), dispose() }；open() 在未注册/服务缺失/openTab 抛错时返回 false，由调用方回退外部控制台。
 */
function installRescueDock(scope, api, t, hostForm) {
	const state = {
		disposed: false,
		timer: null,
		openTab: null,
		disposeTab: null,
		disposeBody: null
	};
	const clearTimer = () => {
		if (state.timer !== null) {
			try { clearTimeout(state.timer); } catch { /* 忽略 */ }
			state.timer = null;
		}
	};
	const clearRegistration = () => {
		state.openTab = null;
		const disposeBody = state.disposeBody;
		const disposeTab = state.disposeTab;
		state.disposeBody = null;
		state.disposeTab = null;
		try { if (disposeBody !== null) disposeBody(); } catch { /* 忽略 */ }
		try { if (disposeTab !== null) disposeTab(); } catch { /* 忽略 */ }
	};
	const disposeSlot = safeSlotInject(scope, "sidebar.right.pane.tab", () => {
		if (state.disposed) return undefined;
		let attempts = 0;
		const attempt = () => {
			state.timer = null;
			if (state.disposed || state.openTab !== null) return;
			let tabs = null;
			let ctrl = null;
			try {
				tabs = typeof scope.get === "function" ? scope.get("sidebarRightTabs") : null;
				ctrl = typeof scope.get === "function" ? scope.get("sidebarRight") : null;
			} catch { /* 可选服务暂不可用：按未就绪处理 */ }
			if (!tabs || typeof tabs.register !== "function" || !ctrl || typeof ctrl.openTab !== "function") {
				attempts += 1;
				if (attempts < RESCUE_DOCK_POLL_MAX) state.timer = setTimeout(attempt, RESCUE_DOCK_POLL_MS);
				return;
			}
			try {
				const disposeTab = tabs.register({
					id: RESCUE_DOCK_ID,
					kind: RESCUE_DOCK_KIND,
					keepMounted: true,
					title: () => t("rescueDockTitle"),
					guide: [{
						id: "rescue",
						order: 40,
						title: () => t("rescueDockTitle"),
						description: () => t("rescueDockGuide"),
						icon: DrydockLogoMark
					}]
				});
				state.disposeTab = typeof disposeTab === "function" ? disposeTab : null;
				const disposeBody = scope.slots.register(
					{ name: "sidebar.right.pane.tab", key: RESCUE_DOCK_ID },
					() => React.createElement(RescueDockPanel, { api, t, hostForm })
				);
				state.disposeBody = typeof disposeBody === "function" ? disposeBody : null;
				state.openTab = () => {
					try {
						ctrl.openTab(RESCUE_DOCK_KIND);
						return true;
					} catch (error) {
						console.warn(`[dsh-drydock] 右侧栏打开失败：${error instanceof Error ? error.message : String(error)}`);
						return false;
					}
				};
			} catch (error) {
				// 注册被拒（id 撞车 / 形态不符）：安静清理，悬浮球回退外部控制台
				console.warn(`[dsh-drydock] 右侧栏 tab 注册失败：${error instanceof Error ? error.message : String(error)}`);
				clearRegistration();
			}
		};
		attempt();
		return () => {
			clearTimer();
			clearRegistration();
		};
	});
	return {
		open: () => (state.openTab === null ? false : state.openTab()),
		dispose: () => {
			if (!state.disposed) state.disposed = true;
			clearTimer();
			clearRegistration();
			if (typeof disposeSlot === "function") {
				try { disposeSlot(); } catch { /* 忽略 */ }
			}
		}
	};
}

/** 官方右侧栏卡片：复用维护页同一个 RescuePanel；managed 按需取用户来源插件（与维护页过滤一致）。 */
function RescueDockPanel({ api, t, hostForm }) {
	const [policy,setPolicy] = useState(null);
	const [managed, setManaged] = useState(null);
	useEffect(() => {
		let alive = true;
		setManaged(null);
		api.list().then((snapshot) => {
			if (!alive) return;
			const entries = Array.isArray(snapshot?.entries) ? snapshot.entries : [];
			setManaged(entries.filter((entry) => entry.origin === "user"));
			setPolicy(snapshot?.policy ?? null);
			// 1.3.1：慢探针 pending 时再取一次 policyStatus（宿主侧 await ready，回来后是终态）。
			if (snapshot?.policy?.probe?.phase === "pending") api.policyStatus().then(p=>{if(alive)setPolicy(p)},()=>{});
		}, () => {
			if (alive) setManaged([]);
		});
		return () => { alive = false; };
	}, [api]);
	// 策略卡只在只读/能力受限时承担说明职责；正常救援栏直接从救援面板开始，不常驻调试卡片。
	// 1.3.2：桌面委托模式下 local 被策略关闭，但委托动作（quarantine / uninstallPackages / 1.3.2-rc.2 的安全救援）
	// 可经官方委托执行 → 放行救援面板，由面板按 delegated + capabilities 隐藏没开放的动作（自动隔离、下载目录；
	// rescue=off / packages=off 时对应的安全救援/隔离/卸载也隐藏）。
	const delegated = policy !== null && policy.mode === "delegated";
	const policyBlocked = policy !== null && !delegated && (!policy.capabilities.local.allow || !policy.capabilities.repair.allow);
	return (
		<div data-drydock-rescue-dock="1" translate="no" className="notranslate" style={{ boxSizing: "border-box", height: "100%", overflowY: "auto", padding: "12px 14px 24px" }}>
			{policyBlocked ? <PolicyStatus policy={policy} api={api} /> : null}
			{policyBlocked ? null : (
			<RescuePanel
				diagnose={api.diagnose}
				quarantine={api.quarantine}
				repairHarness={api.repairHarness}
				restartHarness={api.restartHarness}
				uninstallPackages={api.uninstallPackages}
				uninstallPreview={api.uninstallPreview}
				modUninstallRehearse={api.modUninstallRehearse}
				modUninstallRehearseStatus={api.modUninstallRehearseStatus}
				getRescueConfig={api.getRescueConfig}
				setRescueConfig={api.setRescueConfig}
				getDownloadConfig={api.getDownloadConfig}
				checkDownloads={api.checkDownloads}
				verifyProfile={api.verifyProfile}
				fixProfile={api.fixProfile}
				managed={managed ?? []}
				hostForm={hostForm}
				delegated={delegated}
				capabilities={policy?.capabilities ?? null}
				t={t}
			/>
			)}
		</div>
	);
}

/**
 * 1.3.2（P7）：桌面委托模式的侧边栏主页。
 * 桌面（Electron）形态下 drydock 不再用 pnpm 改 profile —— 启停 / 更新 / 卸载 / 安装 / 自更新都委托给官方 pluginManager 服务，
 * 宿主（lib/index.js 的 desktop* 方法）把官方结果翻译成客户端认识的条目形状。
 * 1.3.2-rc.2 起已接通：条目启停、包更新、离线预览后的卸载、委托安装（检查 → 安装 → 构建脚本确认 → 取消）、
 * 管理器自更新（预演 → 安装）。市场 / 场景 / 换源 / 下载目录在桌面端仍未开放。
 * 1.3.2-rc.2（delegated 预演）：包更新的「更新」按钮改为「预演并更新」——先经 modShadowTest 在隔离环境
 * 预演（ShadowUpdateDialog），通过后才出现「立即更新」并调 api.update → 官方 updateBundle；
 * 预演失败/不可用时不给更新按钮（host 侧 desktopUpdateOne 还会核对同包同版本的预演记录）。
 */
function DesktopDelegatedPanel({ api, t }) {
	const [snapshot, setSnapshot] = useState(null);
	const [busy, setBusy] = useState(null);
	const [feedback, setFeedback] = useState(null);
	const [uninstallTarget, setUninstallTarget] = useState(null);
	// 1.3.2-rc.2（A3）：委托安装表单状态（检查结果 / 进行中的请求号 / pendingBuilds 需显式确认）。
	const [installSpec, setInstallSpec] = useState("");
	const [inspection, setInspection] = useState(null);
	const [installBusy, setInstallBusy] = useState(null);
	const [installRequestId, setInstallRequestId] = useState(null);
	const [cancelling, setCancelling] = useState(false);
	const [pendingBuilds, setPendingBuilds] = useState([]);
	const [pendingSpec, setPendingSpec] = useState(null);
	// 1.3.2-rc.2（B4）：管理器自更新（桌面 delegated 下经官方插件管理器执行；canApply 由宿主给出）。
	const [selfUpdate, setSelfUpdate] = useState({ data: null, busy: null, message: null });
	const [selfUpdateDialog, setSelfUpdateDialog] = useState(false);
	// 1.3.2-rc.2（delegated 预演）：「预演并更新」对话框（{ mode, targets }）；null = 未打开。
	const [shadowTarget, setShadowTarget] = useState(null);
	// 1.3.2-rc.3：委托页三个页签；默认保留「插件列表」确保首屏与旧交互不变。
	const [tab, setTab] = useState("list");
	const [opsTab, setOpsTab] = useState("history");
	const aliveRef = useRef(true);
	const reload = () => api.list().then((value) => {
		if (aliveRef.current && value) setSnapshot(value);
	}, () => {});
	/**
	 * 操作回滚 / 场景应用成功后宿主会带回新快照：先立刻写入委托页面状态（列表立即反映），
	 * 再重新拉一次 list 做兜底刷新。
	 */
	const applySnapshot = (value) => {
		if (value === null || value === undefined) return;
		if (aliveRef.current) setSnapshot(value);
		reload();
	};
	useEffect(() => {
		aliveRef.current = true;
		let timer = null;
		const load = () => {
			if (typeof api.list !== "function") return;
			api.list().then((value) => {
				if (!aliveRef.current) return;
				setSnapshot(value);
				// 策略快探针 pending 时（冷启动/清单刚变）每 900ms 再取一次；拿到终态后停止轮询。
				if (value?.policy?.probe?.phase === "pending" && timer === null) {
					timer = setTimeout(() => { timer = null; load(); }, 900);
				}
			}, (error) => {
				if (aliveRef.current) setFeedback({ severity: "error", message: error instanceof Error ? error.message : String(error) });
			});
		};
		load();
		return () => {
			aliveRef.current = false;
			if (timer !== null) clearTimeout(timer);
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [api]);
	// 管理器自身更新状态：挂载时读一次（只读，不联网）；失败只影响这张卡片。
	useEffect(() => {
		let alive = true;
		if (typeof api.selfUpdateStatus !== "function") return undefined;
		api.selfUpdateStatus().then((data) => {
			if (alive && data) setSelfUpdate((cur) => ({ ...cur, data }));
		}, (error) => {
			if (alive) setSelfUpdate((cur) => ({ ...cur, message: error instanceof Error ? error.message : String(error) }));
		});
		return () => { alive = false; };
	}, [api]);
	/** 检查自身更新（联网 + 下载校验 + 暂存）或记录决策；失败只影响本卡片，不拖垮列表。 */
	const actSelfUpdate = async (action) => {
		const fn = action === "prepare" ? api.selfUpdatePrepare : api.selfUpdateDecide;
		if (typeof fn !== "function") return;
		setSelfUpdate((cur) => ({ ...cur, busy: action, message: null }));
		try {
			const data = action === "prepare" ? await fn() : await fn(action);
			if (!aliveRef.current) return;
			setSelfUpdate({ data: data ?? null, busy: null, message: data?.message ?? null });
		} catch (error) {
			if (!aliveRef.current) return;
			setSelfUpdate((cur) => ({ ...cur, busy: null, message: error instanceof Error ? error.message : String(error) }));
		}
	};
	const run = (key, action) => {
		setBusy(key);
		setFeedback(null);
		return Promise.resolve().then(action).then((value) => {
			if (aliveRef.current && value) setFeedback(value);
			return value;
		}, (error) => {
			if (aliveRef.current) setFeedback({ severity: "error", message: error instanceof Error ? error.message : String(error) });
		}).finally(() => {
			if (aliveRef.current) setBusy(null);
		});
	};
	const checkUpdates = () => run("refresh", async () => {
		const value = await api.refresh();
		if (value) setSnapshot(value);
		const info = value?.lastRefresh ?? null;
		if (info === null) return { severity: "success", message: t("refreshDone") };
		const seconds = Math.max(1, Math.round((info?.durationMs ?? 0) / 1000));
		if (info.aborted) {
			return { severity: "warning", message: `${t("refreshAborted")}（${seconds}s，${info.checked ?? 0}/${info.total ?? 0}）${t("refreshAbortedHint")}` };
		}
		return { severity: "success", message: `${t("refreshDone")}（${seconds}s，${info.checked ?? 0}/${info.total ?? 0}）` };
	});
	const toggle = (entry) => run(`entry:${entry.entryId}`, async () => {
		const receipt = await api.setEnabled(entry.entryId, !entry.enabled);
		if (receipt?.snapshot) setSnapshot(receipt.snapshot);
		const item = Array.isArray(receipt?.items) ? receipt.items[0] : null;
		if (item === null) return { severity: "warning", message: t("delegatedNoResult") };
		if (item.status === "skipped") return { severity: "warning", message: item.message ?? t("delegatedNoResult") };
		if (item.status === "failed") return { severity: "error", message: item.message ?? t("delegatedFailed") };
		if (item.status === "restart-required") return { severity: "warning", message: item.message ?? t("rescueRestartHint") };
		return { severity: "success", message: item.message ?? t("delegatedSaved") };
	});
	/**
	 * 1.3.2-rc.2（delegated 预演）：「更新」不再直接 api.update —— 先打开隔离预演对话框，通过后由弹窗底部
	 * 「立即更新」调用 performDelegatedUpdate（再经官方 updateBundle；host 另有「同包同版本预演记录」闸门）。
	 * 预演 RPC 不可用时明确报错、绝不静默直更（旧版 1.3.2-rc.1 宿主会由 modShadowTest 报「桌面操作必须通过官方委托入口」）。
	 */
	const openUpdateRehearsal = (group) => {
		if (busy !== null) return;
		if (typeof api.modShadowTest !== "function" || typeof api.modShadowTestStatus !== "function") {
			setFeedback({ severity: "error", message: t("delegatedRehearsalUnavailable") });
			return;
		}
		setShadowTarget({
			// 逐包更新与网页版单行「预演并更新」同口径：固定 single（单独一场隔离预演）。
			mode: "single",
			targets: [{ packageName: group.packageName, installedVersion: group.installedVersion ?? null, latestVersion: group.latestVersion ?? null }]
		});
	};
	/** 预演通过后的真正更新：api.update（桌面 host → 官方 updateBundle）；把条目结果翻成弹窗能识别的 {ok,message}。 */
	const performDelegatedUpdate = async (names) => {
		const wanted = (Array.isArray(names) ? names : []).filter((name) => typeof name === "string" && name !== "");
		if (wanted.length === 0) return { ok: false, message: t("delegatedNoResult") };
		let receipt;
		try {
			receipt = await api.update(wanted);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (aliveRef.current) setFeedback({ severity: "error", message });
			return { ok: false, message };
		}
		if (receipt?.snapshot && aliveRef.current) setSnapshot(receipt.snapshot);
		const items = Array.isArray(receipt?.items) ? receipt.items : [];
		if (items.length === 0) {
			if (aliveRef.current) setFeedback({ severity: "warning", message: t("delegatedNoResult") });
			return { ok: false, message: t("delegatedNoResult") };
		}
		const failed = items.filter((item) => item?.status === "failed");
		const updated = items.filter((item) => item?.status === "updated");
		const text = items.map((item) => `${item.packageName}: ${item.message ?? item.status}`).join("；");
		if (aliveRef.current) {
			if (failed.length > 0) setFeedback({ severity: "error", message: text });
			else setFeedback({ severity: updated.length === items.length ? "success" : "warning", message: text });
		}
		return { ok: failed.length === 0, message: text };
	};
	// —— 1.3.2-rc.2（A3）：委托安装 ——
	/** 安装请求号：优先 crypto.randomUUID，没有就退回时间戳+随机串（用于安装中取消）。 */
	const newInstallRequestId = () => {
		try {
			if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
		} catch { /* 忽略，走回退 */ }
		return "dd-" + Date.now() + "-" + Math.random().toString(36).slice(2);
	};
	const errorText = (error) => (error instanceof Error ? error.message : String(error));
	/** 检查安装源（只读）：只有 accepted 才让「安装」按钮出现。 */
	const inspectSource = () => {
		if (installBusy !== null || cancelling) return;
		const spec = installSpec.trim();
		if (spec === "") { setFeedback({ severity: "warning", message: t("delegatedInstallNeedSpec") }); return; }
		if (typeof api.inspectInstall !== "function") { setFeedback({ severity: "error", message: t("delegatedInstallUnsupported") }); return; }
		setInspection(null);
		setPendingBuilds([]);
		setPendingSpec(null);
		setInstallBusy("inspect");
		setFeedback(null);
		Promise.resolve().then(() => api.inspectInstall(spec)).then((value) => {
			if (!aliveRef.current) return;
			setInspection(value ?? null);
			if (value === null || value === undefined) setFeedback({ severity: "warning", message: t("delegatedNoResult") });
		}, (error) => {
			if (aliveRef.current) setFeedback({ severity: "error", message: errorText(error) });
		}).finally(() => {
			if (aliveRef.current) setInstallBusy(null);
		});
	};
	/** 把安装结果翻译成反馈 / pendingBuilds 警示块 / 列表刷新。绝不自动批准构建脚本。 */
	const applyInstallOutcome = (result, specUsed) => {
		if (result === null || result === undefined) {
			setFeedback({ severity: "warning", message: t("delegatedNoResult") });
			return;
		}
		const builds = Array.isArray(result.pendingBuilds) ? result.pendingBuilds.filter((name) => typeof name === "string" && name !== "") : [];
		if (builds.length > 0) {
			setPendingBuilds(builds);
			setPendingSpec(specUsed);
			setFeedback({ severity: "error", message: result.message || t("delegatedInstallFailed") });
			return;
		}
		setPendingBuilds([]);
		setPendingSpec(null);
		if (result.status === "installed" || result.status === "restart-required") {
			setFeedback({ severity: result.status === "installed" ? "success" : "warning", message: result.message || t("delegatedInstallDone") });
			setInspection(null);
			reload();
			return;
		}
		if (result.status === "cancelled") {
			setFeedback({ severity: "warning", message: result.message || t("delegatedInstallCancelled") });
			return;
		}
		setFeedback({ severity: "error", message: result.message || t("delegatedInstallFailed") });
	};
	/** 安装，或在用户显式点击后带 approvedBuilds 重试。 */
	const runInstall = (specArg, options) => {
		if (installBusy !== null || cancelling) return;
		const spec = String(specArg ?? "").trim();
		const approving = Array.isArray(options?.approvedBuilds) && options.approvedBuilds.length > 0;
		if (spec === "") { setFeedback({ severity: "warning", message: t("delegatedInstallNeedSpec") }); return; }
		if (typeof api.installBundle !== "function") { setFeedback({ severity: "error", message: t("delegatedInstallUnsupported") }); return; }
		const requestId = newInstallRequestId();
		const payload = { requestId };
		if (approving) payload.approvedBuilds = options.approvedBuilds;
		setInstallRequestId(requestId);
		setInstallBusy(approving ? "approve" : "install");
		setFeedback(null);
		Promise.resolve().then(() => api.installBundle(spec, payload)).then((result) => {
			if (aliveRef.current) applyInstallOutcome(result, spec);
		}, (error) => {
			if (aliveRef.current) setFeedback({ severity: "error", message: errorText(error) });
		}).finally(() => {
			if (!aliveRef.current) return;
			setInstallBusy(null);
			setInstallRequestId(null);
		});
	};
	const approveBuilds = () => {
		if (pendingBuilds.length === 0 || installBusy !== null || cancelling) return;
		runInstall(pendingSpec ?? installSpec, { approvedBuilds: [...pendingBuilds] });
	};
	const cancelRunningInstall = () => {
		if (installRequestId === null || cancelling || installBusy !== "install") return;
		if (typeof api.cancelInstall !== "function") { setFeedback({ severity: "error", message: t("delegatedInstallUnsupported") }); return; }
		setCancelling(true);
		Promise.resolve().then(() => api.cancelInstall(installRequestId)).then((result) => {
			if (!aliveRef.current || !result) return;
			setFeedback({ severity: result.status === "cancelled" ? "warning" : "error", message: result.message || t("delegatedInstallCancelled") });
		}, (error) => {
			if (aliveRef.current) setFeedback({ severity: "error", message: errorText(error) });
		}).finally(() => {
			if (aliveRef.current) setCancelling(false);
		});
	};
	const entries = Array.isArray(snapshot?.entries) ? snapshot.entries : [];
	const groups = new Map();
	for (const entry of entries) {
		if (entry?.origin !== "user" || typeof entry.packageName !== "string" || entry.packageName === "") continue;
		let group = groups.get(entry.packageName);
		if (group === undefined) {
			group = {
				packageName: entry.packageName,
				installedVersion: entry.installedVersion ?? null,
				latestVersion: entry.latestVersion ?? null,
				needsUpdate: false,
				entries: []
			};
			groups.set(entry.packageName, group);
		}
		group.entries.push(entry);
		if (entry.needsUpdate === true) group.needsUpdate = true;
		if (typeof entry.latestVersion === "string" && group.latestVersion === null) group.latestVersion = entry.latestVersion;
	}
	const list = [...groups.values()].sort((a, b) => a.packageName.localeCompare(b.packageName));
	// 1.3.2-rc.2：安装区只在 delegate 能力允许时显示；自更新卡片只在 selfUpdate 能力允许时显示。
	const capabilities = snapshot?.policy?.capabilities ?? null;
	const canDelegate = capabilities?.delegate?.allow === true;
	const canInstall = canDelegate;
	const canSelfUpdate = capabilities?.selfUpdate?.allow === true;
	const canScenarios = capabilities?.scenarios?.allow === true;
	const delegateReason = typeof capabilities?.delegate?.reason === "string" ? capabilities.delegate.reason : "";
	const scenariosReason = typeof capabilities?.scenarios?.reason === "string" ? capabilities.scenarios.reason : "";
	// 与网页版管理台同一套页签视觉语言（下划线选中态）；不新增样式框架。
	const tabStyle = (active) => ({
		padding: "7px 11px",
		fontSize: 13,
		font: "inherit",
		cursor: "pointer",
		background: "transparent",
		border: "none",
		borderBottom: `2px solid ${active ? "var(--dsw-alias-state-business-primary, #4f8cff)" : "transparent"}`,
		color: active ? "var(--dsw-alias-label-primary)" : "var(--dsw-alias-label-tertiary)",
		fontWeight: active ? 600 : 400
	});
	const opsTabStyle = (active) => ({
		border: "1px solid var(--dsw-alias-border-l2)",
		color: active ? "var(--dsw-alias-state-business-primary, #4f8cff)" : "var(--dsw-alias-label-primary)",
		fontFamily: "inherit",
		cursor: "pointer",
		background: "transparent",
		borderRadius: 6,
		padding: "4px 10px",
		fontSize: 12,
		fontWeight: active ? 600 : 400,
		// 显式给出非选中态 color/borderColor，避免 React 切换时清掉长属性回退成 currentColor。
		borderColor: active ? "var(--dsw-alias-state-business-primary, #4f8cff)" : "var(--dsw-alias-border-l2)"
	});
	return (
		<div data-drydock-delegated="1" style={{ maxWidth: 960, margin: "0 auto", display: "flex", flexDirection: "column", gap: 14 }}>
			<header>
				<div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
					<h1 style={{ margin: 0, fontSize: 20, fontWeight: 600 }}><DrydockLogoMark size={20} /> {t("title")}</h1>
					<span style={{ fontSize: 11, fontWeight: 600, padding: "2px 8px", borderRadius: 999, border: "1px solid var(--dsw-alias-border-l2)", color: "var(--dsw-alias-label-secondary)" }}>{t("delegatedBadge")}</span>
				</div>
				<p style={{ margin: "6px 0 0", fontSize: 12.5, color: "var(--dsw-alias-label-tertiary)", lineHeight: "19px" }}>{t("delegatedIntro")}</p>
			</header>
			{/* 1.3.2-rc.3：桌面委托页三页签 —— 插件列表（默认）/ 官方可选包 / 操作与场景；市场仍不开放。 */}
			<nav data-delegated-tabs="1" style={{ display: "flex", gap: 4, borderBottom: "1px solid var(--dsw-alias-border-l2)", flexWrap: "wrap" }}>
				{[
					{ id: "list", label: t("delegatedTabPlugins") },
					{ id: "official", label: t("delegatedTabOfficial") },
					{ id: "ops", label: t("delegatedTabOps") }
				].map((item) => (
					<button key={item.id} type="button" role="tab" aria-selected={tab === item.id} data-delegated-tab={item.id}
						onClick={() => setTab(item.id)} style={tabStyle(tab === item.id)}>{item.label}</button>
				))}
			</nav>
			{tab === "list" ? (
				<>
			{/* 1.3.2-rc.2（A3）：委托安装 —— 先检查安装源，再安装；构建脚本必须用户显式确认后才重试。 */}
			{canInstall ? (
				<section data-delegated-install-section="1" style={{ border: "1px solid var(--dsw-alias-border-l2)", borderRadius: 8, padding: "10px 12px", display: "flex", flexDirection: "column", gap: 8 }}>
					<span style={{ fontSize: 13, fontWeight: 600 }}>{t("delegatedInstallTitle")}</span>
					<div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
						<input
							type="text"
							data-delegated-install-input="1"
							value={installSpec}
							placeholder={t("delegatedInstallPlaceholder")}
							onChange={(event) => {
								// reviewer：改 spec 必须同时清掉上一次的检查结果与 pendingBuilds/pendingSpec ——
								// 否则「允许这些脚本并重试」会拿旧 spec A 重装（输入框却显示 B）。
								setInstallSpec(event.currentTarget.value);
								setInspection(null);
								setPendingBuilds([]);
								setPendingSpec(null);
							}}
							disabled={installBusy !== null || cancelling}
							style={{ flex: "1 1 320px", minWidth: 220, boxSizing: "border-box", height: 32, border: "1px solid var(--dsw-alias-border-l2)", background: "var(--dsw-alias-bg-layer-1)", color: "var(--dsw-alias-label-primary)", borderRadius: 8, padding: "0 10px", fontSize: 13, font: "inherit" }}
						/>
						<button type="button" data-delegated-inspect="1" onClick={inspectSource} disabled={installBusy !== null || cancelling} style={buttonStyle}>{installBusy === "inspect" ? t("delegatedInstallInspecting") : t("delegatedInstallInspect")}</button>
						{inspection?.status === "accepted" && pendingBuilds.length === 0 ? (
							<button type="button" data-delegated-install="1" onClick={() => runInstall(installSpec, {})} disabled={installBusy !== null || cancelling} style={{ ...buttonStyle, color: "var(--dsw-alias-state-business-primary, #4f8cff)", borderColor: "var(--dsw-alias-state-business-primary, #4f8cff)", fontWeight: 600 }}>{installBusy === "install" ? t("delegatedInstallInstallingShort") : t("delegatedInstallInstall")}</button>
						) : null}
						{installRequestId !== null && installBusy === "install" ? (
							<button type="button" data-delegated-cancel="1" onClick={cancelRunningInstall} disabled={cancelling} style={buttonStyle}>{cancelling ? t("delegatedInstallCancelling") : t("delegatedInstallCancel")}</button>
						) : null}
					</div>
					<p style={{ margin: 0, fontSize: 11.5, color: "var(--dsw-alias-label-tertiary)", lineHeight: "17px" }}>{t("delegatedInstallHint")}</p>
					{installBusy === "install" || installBusy === "approve" ? (
						<p data-delegated-install-progress="1" style={{ margin: 0, fontSize: 12, color: "var(--dsw-alias-label-secondary)" }}>{t("delegatedInstallInstalling")}</p>
					) : null}
					{inspection !== null ? (
						<div data-delegated-inspect-result={inspection.status} style={{ border: "1px solid var(--dsw-alias-border-l2)", borderRadius: 6, padding: "6px 8px", display: "flex", flexDirection: "column", gap: 3, fontSize: 12 }}>
							{inspection.status === "accepted" ? (
								<>
									<span data-delegated-inspect-name="1"><b>{inspection.name ?? inspection.spec}</b>{inspection.version ? `@${inspection.version}` : ""}</span>
									{inspection.description ? <span style={{ color: "var(--dsw-alias-label-secondary)" }}>{inspection.description}</span> : null}
									<span data-delegated-inspect-bundle={inspection.bundle === true ? "yes" : "no"} style={{ color: "var(--dsw-alias-label-tertiary)" }}>{inspection.bundle === true ? t("delegatedInstallBundleYes") : t("delegatedInstallBundleNo")}</span>
								</>
							) : (
								<span data-delegated-inspect-reason="1" role="alert" style={{ color: "var(--dsw-alias-state-error-primary)", whiteSpace: "pre-wrap" }}>{inspection.message || inspection.reason || inspection.problem || t("delegatedInstallRefused")}</span>
							)}
						</div>
					) : null}
					{pendingBuilds.length > 0 ? (
						<div data-delegated-builds="1" role="alert" style={{ border: "1px solid var(--dsw-alias-state-warning-primary, #f59e0b)", background: "color-mix(in srgb, var(--dsw-alias-state-warning-primary, #f59e0b) 8%, transparent)", borderRadius: 6, padding: "8px 10px", display: "flex", flexDirection: "column", gap: 5 }}>
							<span style={{ fontSize: 12.5, fontWeight: 600, color: "var(--dsw-alias-state-warning-primary, #f59e0b)" }}>{t("delegatedInstallBuildsTitle")}</span>
							<span style={{ fontSize: 12, color: "var(--dsw-alias-label-secondary)", lineHeight: "18px" }}>{t("delegatedInstallBuildsHint")}</span>
							<ul style={{ margin: 0, paddingLeft: 18, fontSize: 12 }}>{pendingBuilds.map((name) => <li key={name}><code style={{ fontFamily: "var(--ds-font-family-code)", fontSize: 11 }}>{name}</code></li>)}</ul>
							<div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
								<button type="button" data-delegated-approve="1" onClick={approveBuilds} disabled={installBusy !== null || cancelling} style={{ ...buttonStyle, color: "var(--dsw-alias-state-warning-primary, #f59e0b)", borderColor: "var(--dsw-alias-state-warning-primary, #f59e0b)", fontWeight: 600 }}>{installBusy === "approve" ? t("delegatedInstallApproving") : t("delegatedInstallApprove")}</button>
								<button type="button" data-delegated-builds-dismiss="1" onClick={() => { setPendingBuilds([]); setPendingSpec(null); }} disabled={installBusy !== null || cancelling} style={buttonStyle}>{t("cancel")}</button>
							</div>
						</div>
					) : null}
				</section>
			) : null}
			{/* 1.3.2-rc.2（B4）：管理器自更新 —— delegated 下由官方插件管理器执行（宿主 selfUpdateStatus 给出 canApply=true）。 */}
			{canSelfUpdate && selfUpdate.data !== null ? (
				<div data-self-update-banner="1" style={{ border: "1px solid var(--dsw-alias-border-l2)", borderRadius: 8, padding: "8px 10px", background: "var(--dsw-alias-bg-layer-1)", display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", fontSize: 12.5 }}>
					<span style={{ fontWeight: 600 }}>{t("selfUpdateTitle")}</span>
					<span style={{ color: "var(--dsw-alias-label-secondary)" }}>
						{selfUpdate.data.pending !== null && selfUpdate.data.pending !== undefined
							? `${selfUpdate.data.pending.currentVersion} → ${selfUpdate.data.pending.targetVersion}（${selfUpdate.data.pending.channel}）`
							: t("selfUpdateUpToDate").replace("{v}", selfUpdate.data.currentVersion)}
					</span>
					{selfUpdate.data.pending !== null && selfUpdate.data.pending !== undefined && selfUpdate.data.pending.phase === "running" ? (
						<span style={{ color: "var(--dsw-alias-label-secondary)" }}>{t("selfUpdateRunning")}</span>
					) : selfUpdate.data.pending !== null && selfUpdate.data.pending !== undefined ? (
						selfUpdate.data.canApply === true ? (
							<>
								<button type="button" data-open-self-update-dialog="1" onClick={() => setSelfUpdateDialog(true)} disabled={selfUpdate.busy !== null} style={{ ...buttonStyle, fontWeight: 600, background: "var(--dsw-alias-state-business-primary, #4f8cff)", borderColor: "var(--dsw-alias-state-business-primary, #4f8cff)", color: "#fff" }}>{t("selfUpdateRunDialog")}</button>
								<button type="button" onClick={() => void actSelfUpdate("later")} disabled={selfUpdate.busy !== null} style={buttonStyle}>{t("selfUpdateLater")}</button>
							</>
						) : (
							<span style={{ color: "var(--dsw-alias-label-tertiary)" }}>{t("selfUpdateDesktopOnly")}</span>
						)
					) : (
						<>
							<button type="button" onClick={() => void actSelfUpdate("prepare")} disabled={selfUpdate.busy !== null} style={buttonStyle}>{selfUpdate.busy === "prepare" ? t("selfUpdateChecking") : t("selfUpdateCheck")}</button>
							{typeof api.selfUpdateTest === "function" ? (
								<button type="button" data-open-self-update-dialog="1" onClick={() => setSelfUpdateDialog(true)} style={buttonStyle} title={t("selfUpdateDialogIntro")}>{t("selfUpdatePretest")}</button>
							) : null}
						</>
					)}
					{selfUpdate.message !== null ? <span style={{ color: "var(--dsw-alias-label-secondary)" }}>{selfUpdate.message}</span> : null}
					{typeof selfUpdate.data.prompt === "string" && selfUpdate.data.prompt !== "" ? (
						<span data-self-update-prompt style={{ flexBasis: "100%", fontSize: 11.5, color: "var(--dsw-alias-label-tertiary)", whiteSpace: "pre-wrap", lineHeight: "17px" }}>{selfUpdate.data.prompt}</span>
					) : null}
				</div>
			) : null}
			<div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
				<button type="button" data-delegated-refresh="true" onClick={checkUpdates} disabled={busy !== null} style={buttonStyle}>{busy === "refresh" ? t("delegatedChecking") : t("delegatedCheck")}</button>
				<span style={{ fontSize: 12, color: "var(--dsw-alias-label-tertiary)" }}>{snapshot === null ? "…" : `${t("delegatedCount")}: ${list.length}`}</span>
			</div>
			{feedback ? (
				<p role="alert" data-delegated-feedback={feedback.severity} style={{ margin: 0, fontSize: 12, whiteSpace: "pre-wrap", lineHeight: "18px", color: feedback.severity === "error" ? "var(--dsw-alias-state-error-primary)" : feedback.severity === "warning" ? "var(--dsw-alias-state-warning-primary, #f59e0b)" : "var(--dsw-alias-state-success-primary, #22c55e)" }}>{feedback.message}</p>
			) : null}
			{uninstallTarget !== null ? (
				<UninstallFlow
					packageName={uninstallTarget}
					preview={api.uninstallPreview}
					uninstall={api.uninstallPackages}
					rehearse={typeof api.modUninstallRehearse === "function" ? api.modUninstallRehearse : undefined}
					rehearseStatus={typeof api.modUninstallRehearseStatus === "function" ? api.modUninstallRehearseStatus : undefined}
					t={t}
					onDone={(changed) => {
						setUninstallTarget(null);
						if (changed) reload();
					}}
				/>
			) : null}
			{snapshot !== null && list.length === 0 ? (
				<p className="ok-note" style={{ margin: 0, fontSize: 12.5, color: "var(--dsw-alias-label-tertiary)" }}>{t("delegatedEmpty")}</p>
			) : null}
			<div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
				{list.map((group) => (
					<div key={group.packageName} data-delegated-package={group.packageName} style={{ border: "1px solid var(--dsw-alias-border-l2)", borderRadius: 8, padding: "10px 12px", display: "flex", flexDirection: "column", gap: 6 }}>
						<div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
							<b style={{ fontSize: 13 }}>{group.packageName}</b>
							<span style={{ fontSize: 11.5, color: "var(--dsw-alias-label-tertiary)" }}>{group.installedVersion ?? "?"}{group.needsUpdate && group.latestVersion ? ` → ${group.latestVersion}` : ""}</span>
							<span style={{ marginLeft: "auto", display: "flex", gap: 6, flexWrap: "wrap" }}>
								{group.needsUpdate ? (
									<button type="button" data-delegated-update={group.packageName} onClick={() => openUpdateRehearsal(group)} disabled={busy !== null} title={t("updateWithShadowHint")} style={{ ...buttonStyle, color: "var(--dsw-alias-state-business-primary, #4f8cff)", borderColor: "var(--dsw-alias-state-business-primary, #4f8cff)" }}>{t("updateWithShadow")}</button>
								) : null}
								<button type="button" data-delegated-uninstall={group.packageName} onClick={() => setUninstallTarget(group.packageName)} disabled={busy !== null} style={buttonStyle}>{t("rescueUninstall")}</button>
							</span>
						</div>
						<div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
							{group.entries.map((entry) => (
								<div key={entry.entryId} style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", fontSize: 12 }}>
									<span style={{ color: "var(--dsw-alias-label-secondary)" }}>{entry.configId}</span>
									<span style={{ fontSize: 11, color: entry.phase === "failed" ? "var(--dsw-alias-state-error-primary)" : entry.enabled ? "var(--dsw-alias-state-success-primary, #22c55e)" : "var(--dsw-alias-label-tertiary)" }}>{entry.phase ?? (entry.enabled ? "enabled" : "disabled")}</span>
									{String(entry.entryId ?? "").startsWith("mkt-") ? (
										<span data-delegated-market-managed={entry.entryId} title={t("delegatedMarketManagedHint")} style={{ marginLeft: "auto", fontSize: 11, color: "var(--dsw-alias-label-tertiary)" }}>{t("delegatedMarketManaged")}</span>
									) : (
										<button type="button" data-delegated-toggle={entry.entryId} onClick={() => toggle(entry)} disabled={busy !== null} style={{ ...buttonStyle, marginLeft: "auto" }}>{busy === `entry:${entry.entryId}` ? "…" : entry.enabled ? t("delegatedDisable") : t("delegatedEnable")}</button>
									)}
								</div>
							))}
						</div>
					</div>
				))}
			</div>
			<p style={{ margin: 0, fontSize: 11.5, color: "var(--dsw-alias-label-tertiary)", lineHeight: "17px" }}>{t("delegatedHint")}</p>
				</>
			) : null}
			{/* 1.3.2-rc.3：官方可选包 —— 复用网页版 OfficialPluginsPanel；桌面以宿主缓存为准，不托管 plugins.* 子槽位。 */}
			{tab === "official" ? (
				<TabBoundary>
					<div data-delegated-official-panel="1">
						<OfficialPluginsPanel
							officialApi={api.officialApi}
							hostApi={api}
							itemsSource={api.officialItemsSource}
							onOpenOfficialItem={typeof api.openOfficialItem === "function" ? api.openOfficialItem : null}
							t={t}
							readOnly={!canDelegate}
							readOnlyReason={delegateReason}
						/>
					</div>
				</TabBoundary>
			) : null}
			{/* 1.3.2-rc.3：操作与场景 —— 复用网页版 HistoryPanel / ScenarioPanel；按 capability 收紧写按钮。 */}
			{tab === "ops" ? (
				<TabBoundary>
					<div data-delegated-ops-panel="1" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
						<div data-delegated-ops-tabs="1" style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
							{[{ id: "history", label: t("history") }, { id: "scenarios", label: t("scenarios") }].map((item) => (
								<button key={item.id} type="button" data-delegated-ops-tab={item.id} aria-pressed={opsTab === item.id}
									onClick={() => setOpsTab(item.id)} style={opsTabStyle(opsTab === item.id)}>{item.label}</button>
							))}
						</div>
						{opsTab === "history" ? (
							<>
								{!canDelegate ? (
									<p data-delegated-readonly-hint="delegate" role="status" style={{ margin: 0, fontSize: 12, color: "var(--dsw-alias-label-tertiary)", lineHeight: "18px" }}>
										{delegateReason !== "" ? delegateReason : t("delegatedReadOnlyHint")}
									</p>
								) : null}
								<HistoryPanel
									operationHistory={api.operationHistory}
									undoOperation={api.undoOperation}
									onSnapshot={applySnapshot}
									t={t}
									canUndo={canDelegate}
								/>
							</>
						) : !canScenarios ? (
							<>
								<p data-delegated-scenarios-disabled="1" role="status" style={{ margin: 0, fontSize: 12.5, color: "var(--dsw-alias-label-tertiary)", lineHeight: "18px" }}>
									{scenariosReason !== "" ? scenariosReason : t("delegatedScenariosDisabled")}
								</p>
								{!canDelegate ? (
									<ScenarioPanel
										scenarioList={api.scenarioList}
										scenarioSave={api.scenarioSave}
										scenarioUpdate={api.scenarioUpdate}
										scenarioDelete={api.scenarioDelete}
										scenarioApply={api.scenarioApply}
										onSnapshot={applySnapshot}
										t={t}
										canWrite={false}
									/>
								) : null}
							</>
						) : (
							<ScenarioPanel
								scenarioList={api.scenarioList}
								scenarioSave={api.scenarioSave}
								scenarioUpdate={api.scenarioUpdate}
								scenarioDelete={api.scenarioDelete}
								scenarioApply={api.scenarioApply}
								onSnapshot={applySnapshot}
								t={t}
								canWrite={canDelegate}
							/>
						)}
					</div>
				</TabBoundary>
			) : null}
			{/* 1.3.2-rc.2（B4）：自更新弹窗（预演通过才出现「安装并重启」；委托模式由官方插件管理器执行）。 */}
			{selfUpdateDialog && typeof api.selfUpdateTest === "function" ? (
				<SelfUpdateDialog
					t={t}
					data={selfUpdate.data}
					selfUpdateTest={api.selfUpdateTest}
					selfUpdateTestStatus={api.selfUpdateTestStatus}
					selfUpdatePrepare={api.selfUpdatePrepare}
					selfUpdateDecide={api.selfUpdateDecide}
					delegated={true}
					onClose={() => setSelfUpdateDialog(false)}
					onAfterInstall={(decided) => {
						const next = decided !== null && decided !== undefined && typeof decided === "object" ? decided : null;
						// reviewer：安装成功要立刻更新自更新投影（宿主返回的完整 status 合并进来，pending 置空）——
						// 否则 reload 的窗口期内 banner 还显示旧 pending /「预演并更新…」。
						setSelfUpdate((cur) => ({
							...cur,
							data: cur.data === null || cur.data === undefined
								? cur.data
								: { ...cur.data, ...(next ?? {}), pending: next !== null && next.pending !== undefined ? next.pending : null },
							message: next?.message ?? cur.message
						}));
						reload();
					}}
				/>
			) : null}
			{/* 1.3.2-rc.2（delegated 预演）：逐包「预演并更新」向导（复用网页版 ShadowUpdateDialog：先隔离预演，通过后才出现「立即更新」）。 */}
			{shadowTarget !== null ? (
				<ShadowUpdateDialog
					t={t}
					targets={shadowTarget.targets}
					mode={shadowTarget.mode}
					modShadowTest={typeof api.modShadowTest === "function" ? api.modShadowTest : null}
					modShadowTestStatus={typeof api.modShadowTestStatus === "function" ? api.modShadowTestStatus : null}
					runUpdate={performDelegatedUpdate}
					doneHint={t("delegatedUpdateDoneHint")}
					onClose={() => setShadowTarget(null)}
				/>
			) : null}
		</div>
	);
}

/**
 * 1.3.1：让整个 DSH 页面退出浏览器自动翻译。
 *
 * 为什么：Edge / Chrome 的自动翻译会把 React 管理的文本节点替换成自己的 <font> 节点
 * （2026-12-26 在 3080 真机页面读到 `<font _mstmutation="1">`，Edge 偏好也记录了 en→zh-CN 翻译）。
 * React 仍持有旧 TextNode；之后某个条件渲染的文本消失时（例如装官方可选包后宿主缓存刷新、
 * 「缓存已过期」提示消失），React 调 parent.removeChild(旧 TextNode) → NotFoundError，
 * TabBoundary 就显示「插件管理器渲染出错：…请刷新页面后重试」。
 * 与 DSH Discussion #5502 是同一根因。页面级 opt-out 按该讨论建议；drydock 自有根元素另带
 * translate="no" + class="notranslate" 作兜底（翻译器晚到或只认元素级声明时仍能挡住）。
 * 不随 dispose 撤销：页面存活期间保持退出翻译才是期望状态；HMR 新旧实例也不会互拆，刷新即恢复。
 */
function optOutBrowserTranslation() {
	const doc = typeof document !== "undefined" ? document : (typeof window !== "undefined" && window.document ? window.document : null);
	if (!doc || !doc.documentElement) return;
	try { doc.documentElement.setAttribute("translate", "no"); } catch { /* 忽略 */ }
	try { doc.documentElement.classList.add("notranslate"); } catch { /* 忽略 */ }
	try {
		if (doc.head && doc.querySelector('meta[name="google"][content="notranslate"]') === null) {
			const meta = doc.createElement("meta");
			meta.setAttribute("name", "google");
			meta.setAttribute("content", "notranslate");
			doc.head.appendChild(meta);
		}
	} catch { /* 忽略 */ }
}

/** 挂载远程面并注册「插件管理」tab（替换只读清单页）。 */
async function apply(ctx) {
	// 1.3.1：先于任何渲染退出浏览器自动翻译（详见 optOutBrowserTranslation）。
	optOutBrowserTranslation();
	// W3（1.2.4）：客户端只挂载线格式描述符（不依赖 zod）；宿主侧校验仍走 lib/remote.js 的 TYPERT。
	const TYPERT_REMOTE = (await import("../lib/remote-wire.mjs")).TYPERT_REMOTE;
	const disposeRemote = await ctx.remote.$mount(TYPERT_REMOTE);
	const disposeLocale = ctx.locale.register(NS, { zh, en });
	/**
	 * 1.1.7：HMR 换代码时“别把用户弹回会话”的兜底。
	 *
	 * 背景（真机 bug）：DSH 客户端 HMR 重建 bundle 时会先拆掉本插件的 fiber（`main/plugins` 注册随之消失），
	 * 布局的 `retainMainPanels` 发现当前选中的面板不在了 → `activePanelId = null` → 界面回到会话页。
	 * 自更新「预演当前版本」曾因预演安装共享 pnpm store 的 inode、把真实 profile 里 `lib/client.js` 的 ctime
	 * 改掉而触发这条链路（已由 shadow-boot 的隔离 store 修掉根因）；这里再加一层防御：
	 * 拆除时记下当时的面板，新代码 apply 后把它选回来（用户自己切走则不抢）。
	 */
	let layoutForReload = null;
	const PANEL_RESTORE_FLAG = "__dshDrydockPanelRestore";
	const restorePanelAfterReload = () => {
		if (typeof window === "undefined") return;
		const saved = window[PANEL_RESTORE_FLAG];
		if (saved === null || saved === undefined || typeof saved.panel !== "string") return;
		if (!Number.isFinite(saved.at) || Date.now() - saved.at > 15000) {
			try { delete window[PANEL_RESTORE_FLAG]; } catch { /* 忽略 */ }
			return;
		}
		const attempt = (left) => {
			if (left <= 0) {
				try { delete window[PANEL_RESTORE_FLAG]; } catch { /* 忽略 */ }
				return;
			}
			const layout = layoutForReload;
			if (layout === null || layout === undefined || typeof layout.selectPanel !== "function") {
				setTimeout(() => attempt(left - 1), 100);
				return;
			}
			try {
				// 用户已经自己切到别的面板/会话 → 不抢
				const active = layout.panelInfo?.getSnapshot?.()?.activePanelId ?? null;
				if (active !== null && active !== saved.panel) {
					delete window[PANEL_RESTORE_FLAG];
					return;
				}
				layout.selectPanel(saved.panel);
				delete window[PANEL_RESTORE_FLAG];
			} catch {
				setTimeout(() => attempt(left - 1), 100);
			}
		};
		setTimeout(() => attempt(20), 50);
	};
	// 1.2.3-desktop.1：桌面门控的同步首判（官方桌面页面协议为 dsh-app://）；宿主形态再由 snapshot.hostForm 确认。
	let pageProtocol = "";
	try {
		pageProtocol = typeof window !== "undefined" && window.location !== undefined ? String(window.location.protocol ?? "") : "";
	} catch { /* 无 window（单测/非浏览器）→ 按网页版 */ }
	let released = false;
	let cleanedUp = false;
	// 1.3.0-rc.3：官方右侧栏「快速检查与修复」的安装句柄与打开函数（feature 回调内赋值，apply cleanup 释放）。
	let openRescueDock = null;
	let rescueDock = null;
	let disposeSessionGate = null;
	const tRoot = ctx.locale.bind(NS); // 悬浮球回退提示用（不随 feature 拆除失效）
	const feature = ctx.inject(["remote.pluginManagerPro"], async (scope) => {
		const t = scope.locale.bind(NS);
		const unwrap = (result) => {
			if (result.ok) return result.value;
			const error = new Error(`${result.error.code}: ${result.error.message}`);
			if (typeof result.error?.code === "string") error.code = result.error.code;
			throw error;
		};
		// 远程调用超时：连接异常时给出明确错误而不是永久转圈。
		// 1.3.1：成功的调用也要清掉定时器（之前每次调用都留一根 30s~5min 的悬空 timer）。
		const withTimeout = (promise, label, ms = 30000) => {
			let timer;
			const expired = new Promise((_,reject)=>{
				timer = setTimeout(()=>reject(new Error(label+"：操作超时（"+Math.round(ms/1000)+" 秒）")),ms);
			});
			return Promise.race([promise,expired]).finally(()=>clearTimeout(timer));
		};
		const api = {
			policyStatus: async () => unwrap(await withTimeout(scope.remote.pluginManagerPro.policyStatus(), "读取策略")),
			list: async () => unwrap(await withTimeout(scope.remote.pluginManagerPro.list(), "读取插件列表")),
			// 全量刷新 = 165 包 × 所有源，放宽到 4 分钟（网络正常约 20-30s）
			refresh: async () => unwrap(await withTimeout(scope.remote.pluginManagerPro.refresh(), "检查更新", 120000)),
			setEnabled: async (entryId, enabled) => unwrap(await withTimeout(scope.remote.pluginManagerPro.setEnabled(entryId, enabled), "切换插件状态")),
			// 1.1.6（item 4）：更新超时放宽到 5 分钟（真超时了客户端还会转后台监视）
			update: async (packageNames) => unwrap(await withTimeout(scope.remote.pluginManagerPro.update(packageNames), "更新插件", 300000)),
			setSources: async (sources, options) => unwrap(await withTimeout(scope.remote.pluginManagerPro.setSources(sources, options ?? null), "保存更新源")),
			resetToggles: async () => unwrap(await withTimeout(scope.remote.pluginManagerPro.resetToggles(), "重置开关")),
			diagnose: async () => unwrap(await withTimeout(scope.remote.pluginManagerPro.diagnose(), "诊断")),
			quarantine: async (entryIds) => unwrap(await withTimeout(scope.remote.pluginManagerPro.quarantine(entryIds), "隔离插件")),
			repairHarness: async () => unwrap(await withTimeout(scope.remote.pluginManagerPro.repairHarness(), "修复引擎")),
			restartHarness: async () => unwrap(await withTimeout(scope.remote.pluginManagerPro.restartHarness(), "重启引擎")),
			uninstallPackages: async (packageNames, options) => unwrap(await withTimeout(scope.remote.pluginManagerPro.uninstallPackages(packageNames, options ?? { cascade: false }), "卸载插件", 300000)),
			uninstallPreview: async (packageNames) => unwrap(await withTimeout(scope.remote.pluginManagerPro.uninstallPreview(packageNames), "卸载影响预览", 60000)),
			operationHistory: async () => unwrap(await withTimeout(scope.remote.pluginManagerPro.operationHistory(), "读取操作历史")),
			undoOperation: async (id) => unwrap(await withTimeout(scope.remote.pluginManagerPro.undoOperation(id), "撤销操作", 300000)),
			setSourceOverride: async (packageName, source) => unwrap(await withTimeout(scope.remote.pluginManagerPro.setSourceOverride(packageName, source), "保存来源标签")),
			scenarioList: async () => unwrap(await withTimeout(scope.remote.pluginManagerPro.scenarioList(), "读取场景方案")),
			scenarioSave: async (name) => unwrap(await withTimeout(scope.remote.pluginManagerPro.scenarioSave(name), "保存场景")),
			scenarioUpdate: async (id) => unwrap(await withTimeout(scope.remote.pluginManagerPro.scenarioUpdate(id), "更新场景")),
			scenarioDelete: async (id) => unwrap(await withTimeout(scope.remote.pluginManagerPro.scenarioDelete(id), "删除场景")),
			scenarioApply: async (id, dryRun) => unwrap(await withTimeout(scope.remote.pluginManagerPro.scenarioApply(id, dryRun), "应用场景")),
			getRescueConfig: async () => unwrap(await withTimeout(scope.remote.pluginManagerPro.getRescueConfig(), "读取救援配置")),
			setRescueConfig: async (config) => unwrap(await withTimeout(scope.remote.pluginManagerPro.setRescueConfig(config), "保存救援配置")),
			getDownloadConfig: async () => unwrap(await withTimeout(scope.remote.pluginManagerPro.getDownloadConfig(), "读取下载目录")),
			checkDownloads: async () => unwrap(await withTimeout(scope.remote.pluginManagerPro.checkDownloads(), "检查下载目录")),
			resolveDownloadUrl: async (packageName) => unwrap(await withTimeout(scope.remote.pluginManagerPro.resolveDownloadUrl(packageName), "解析下载链接")),
			verifyProfile: async () => unwrap(await withTimeout(scope.remote.pluginManagerPro.verifyProfile(), "启动前自检")),
			fixProfile: async () => unwrap(await withTimeout(scope.remote.pluginManagerPro.fixProfile(), "修复引擎配置")),
			updateBrowser: async (packageNames) => unwrap(await withTimeout(scope.remote.pluginManagerPro.updateBrowser(packageNames), "解析下载链接")),
			marketSearch: async (query, options) => unwrap(await withTimeout(scope.remote.pluginManagerPro.marketSearch(query, options), "搜索插件市场", 30000)),
			// 市场安装走 pnpm，可能下载 + 编译数分钟：超时放宽到 4 分钟
			marketInstall: async (target, dryRun) => unwrap(await withTimeout(scope.remote.pluginManagerPro.marketInstall(target, dryRun), "安装插件", 240000)),
			// —— 1.2.4（W14）：市场安装预演（解析/预检 → 隔离装起一次 → 通过后提交同一份制品）——
			marketRehearse: async (target) => {
				if (typeof scope.remote?.pluginManagerPro?.marketRehearse !== "function") throw new Error("当前宿主没有安装预演 RPC（marketRehearse）");
				return unwrap(await withTimeout(scope.remote.pluginManagerPro.marketRehearse(target), "启动安装预演", 30000));
			},
			marketRehearseStatus: async (key) => {
				if (typeof scope.remote?.pluginManagerPro?.marketRehearseStatus !== "function") throw new Error("当前宿主没有安装预演状态 RPC（marketRehearseStatus）");
				return unwrap(await withTimeout(scope.remote.pluginManagerPro.marketRehearseStatus(key), "读取安装预演状态", 20000));
			},
			marketCommitInstall: async (key) => {
				if (typeof scope.remote?.pluginManagerPro?.marketCommitInstall !== "function") throw new Error("当前宿主没有安装预演提交 RPC（marketCommitInstall）");
				return unwrap(await withTimeout(scope.remote.pluginManagerPro.marketCommitInstall(key), "安装插件", 240000));
			},
			/** 能力探测：安装预演 RPC 是否齐备（旧宿主据此明确提示后回退直装）。 */
			marketRehearseSupport: () => (typeof scope.remote?.pluginManagerPro?.marketRehearse === "function"
				&& typeof scope.remote?.pluginManagerPro?.marketRehearseStatus === "function"
				&& typeof scope.remote?.pluginManagerPro?.marketCommitInstall === "function"
				? { available: true, reason: null }
				: { available: false, reason: "当前宿主没有安装预演 RPC（marketRehearse），已直接安装；升级宿主后可用「预演并安装」。" }),
			// —— 1.3.2-rc.2（A3）：桌面委托安装（检查安装源只读 / 安装 / 取消安装）——
			inspectInstall: async (spec) => {
				if (typeof scope.remote?.pluginManagerPro?.inspectInstall !== "function") throw new Error("当前宿主没有安装检查 RPC（inspectInstall）");
				return unwrap(await withTimeout(scope.remote.pluginManagerPro.inspectInstall(spec), "检查安装源", 60000));
			},
			// pnpm 安装可能下载/编译数分钟：超时放宽到 10 分钟
			installBundle: async (spec, options) => {
				if (typeof scope.remote?.pluginManagerPro?.installBundle !== "function") throw new Error("当前宿主没有委托安装 RPC（installBundle）");
				return unwrap(await withTimeout(scope.remote.pluginManagerPro.installBundle(spec, options ?? {}), "安装插件", 600000));
			},
			cancelInstall: async (requestId) => {
				if (typeof scope.remote?.pluginManagerPro?.cancelInstall !== "function") throw new Error("当前宿主没有取消安装 RPC（cancelInstall）");
				return unwrap(await withTimeout(scope.remote.pluginManagerPro.cancelInstall(requestId), "取消安装", 30000));
			},
			// 1.1.0：管理器自身更新（host 转发 bin/drydock-update.mjs；执行入口只有一处）
			selfUpdateStatus: async () => unwrap(await withTimeout(scope.remote.pluginManagerPro.selfUpdateStatus(), "读取自更新状态", 45000)),
			// 检查 = 查权威源 + 下载 + 摘要校验 + 暂存：放宽到 5 分钟
			selfUpdatePrepare: async () => unwrap(await withTimeout(scope.remote.pluginManagerPro.selfUpdatePrepare(), "检查管理器更新", 300000)),
			selfUpdateDecide: async (decision) => unwrap(await withTimeout(scope.remote.pluginManagerPro.selfUpdateDecide(decision), "执行更新决策", 120000)),
			// 1.1.5：官方内置清单走宿主缓存（引擎 listBundles ~650ms/次且无缓存；宿主命中约 0.2ms）
			officialBundles: async () => unwrap(await withTimeout(scope.remote.pluginManagerPro.officialBundles(), "读取官方插件清单", 20000)),
			officialBundlesRefresh: async () => unwrap(await withTimeout(scope.remote.pluginManagerPro.officialBundlesRefresh(), "刷新官方插件清单", 60000)),
			officialSetBundleEnabled: async (name, enabled) => unwrap(await withTimeout(scope.remote.pluginManagerPro.officialSetBundleEnabled(name, enabled), "切换官方可选插件", 120000)),
			officialSetVersionExemption: async (packageVersion, runtimeVersion) => unwrap(await withTimeout(scope.remote.pluginManagerPro.officialSetVersionExemption(packageVersion, runtimeVersion), "撤销版本豁免", 120000)),
			/**
			 * 1.3.2-rc.3 修订：桌面官方配置页留在官方「插件」页。这里只消费官方插件管理器的
			 * pluginNavigation.openItem（不 provide、不接管），让可选包列表里的独立配置条目可直接跳转。
			 */
			openOfficialItem: (id) => {
				if (typeof id !== "string" || id === "") return false;
				let navigation = null;
				try { navigation = typeof scope.get === "function" ? scope.get("pluginNavigation") : null; } catch { /* 服务尚未就绪，再试根上下文 */ }
				if (!navigation) {
					try { navigation = typeof ctx.get === "function" ? ctx.get("pluginNavigation") : null; } catch { /* 可选服务不可用 */ }
				}
				if (!navigation || typeof navigation.openItem !== "function") return false;
				try {
					navigation.openItem(id);
					return true;
				} catch (error) {
					console.warn("[dsh-drydock] 打开官方插件配置页失败：", error);
					return false;
				}
			},
			// 1.1.5：自更新预演（启动很快，真正的结果靠轮询 selfUpdateTestStatus）
			selfUpdateTest: async () => unwrap(await withTimeout(scope.remote.pluginManagerPro.selfUpdateTest(), "启动预演", 30000)),
			selfUpdateTestStatus: async () => unwrap(await withTimeout(scope.remote.pluginManagerPro.selfUpdateTestStatus(), "读取预演状态", 20000)),
			// —— 1.1.6：更新进度轮询（item 2）+ 用户 mod 隔离预演（item 1；packageName 数组 = 组合预演）——
			updateProgress: async () => unwrap(await withTimeout(scope.remote.pluginManagerPro.updateProgress(), "读取更新进度", 20000)),
			// 1.1.7：更新前预演策略（single / combined / full；宿主侧车持久化）
			getUpdateConfig: async () => unwrap(await withTimeout(scope.remote.pluginManagerPro.getUpdateConfig(), "读取更新预演设置", 20000)),
			setUpdateConfig: async (config) => unwrap(await withTimeout(scope.remote.pluginManagerPro.setUpdateConfig(config), "保存更新预演设置", 20000)),
			modShadowTest: async (packageName, options) => {
				// 1.1.6（复核修复 M5）：旧宿主没有这条 RPC 时给一句人话，而不是 `not a function`
				if (typeof scope.remote?.pluginManagerPro?.modShadowTest !== "function") throw new Error("当前宿主没有预演 RPC（modShadowTest）");
				// 1.1.7：options.mode="full" = 全环境预演。**必须恒传两个参数**（模式传 null）：
				// 宿主 remote 描述符把 options 声明成必填参数，typert 客户端会按 arity 校验
				// （少传一个 → "expected 2 argument(s), got 1"）。客户端 bundle 与本包宿主同版本发布，
				// 不存在“新客户端连旧宿主”的混搭，所以恒传 null 是安全的。
				return unwrap(await withTimeout(scope.remote.pluginManagerPro.modShadowTest(packageName, options ?? null), "启动插件预演", 30000));
			},
			modShadowTestStatus: async (packageName) => {
				if (typeof scope.remote?.pluginManagerPro?.modShadowTestStatus !== "function") throw new Error("当前宿主没有预演状态 RPC（modShadowTestStatus）");
				return unwrap(await withTimeout(scope.remote.pluginManagerPro.modShadowTestStatus(packageName), "读取预演状态", 20000));
			},
			/** 能力探测：预演 RPC 是否齐备（页面据此决定「预演并更新」还是退回直更 + 明说原因）。 */
			modShadowTestSupport: () => (typeof scope.remote?.pluginManagerPro?.modShadowTest === "function" && typeof scope.remote?.pluginManagerPro?.modShadowTestStatus === "function"
				? { available: true, reason: null }
				: { available: false, reason: "当前宿主没有预演 RPC（modShadowTest），已跳过预演直接更新；升级宿主后可用「预演并更新」。" }),
			// —— 1.3.2（用户 2026-12-31）：把隔离预演推广到卸载 ——
			// 契约：modUninstallRehearse(packageName, options{cascade}) 启动（返回 running 投影），
			// modUninstallRehearseStatus(packageName) 轮询（与 modShadowTestStatus 同形：state/phase/steps/reason/logTail/warnings…）。
			// 宿主 remote 描述符把 options 声明成必填参数 → 恒传第二个参数（null 或 { cascade }）。
			modUninstallRehearse: async (packageName, options) => {
				if (typeof scope.remote?.pluginManagerPro?.modUninstallRehearse !== "function") throw new Error("当前宿主不支持卸载预演（缺少 modUninstallRehearse RPC），请升级宿主后再试。");
				return unwrap(await withTimeout(scope.remote.pluginManagerPro.modUninstallRehearse(packageName, options ?? null), "启动卸载预演", 30000));
			},
			modUninstallRehearseStatus: async (packageName) => {
				if (typeof scope.remote?.pluginManagerPro?.modUninstallRehearseStatus !== "function") throw new Error("当前宿主不支持卸载预演状态查询（缺少 modUninstallRehearseStatus RPC），请升级宿主后再试。");
				return unwrap(await withTimeout(scope.remote.pluginManagerPro.modUninstallRehearseStatus(packageName), "读取卸载预演状态", 20000));
			},
			/** 能力探测：卸载预演 RPC 是否齐备（旧宿主没有 → 最终「确认卸载」禁用并明示需升级宿主，绝不静默跳过预演）。 */
			modUninstallRehearseSupport: () => (typeof scope.remote?.pluginManagerPro?.modUninstallRehearse === "function" && typeof scope.remote?.pluginManagerPro?.modUninstallRehearseStatus === "function"
				? { available: true, reason: null }
				: { available: false, reason: "当前宿主不支持卸载预演（缺少 modUninstallRehearse / modUninstallRehearseStatus RPC）：已禁用确认卸载，请升级宿主后再试。" })
		};
		// 1.3.1-rc.2：只在宿主以 agent-sessions-* 拒绝真正写入后弹出选择，纯读/预览不打扰用户。
		const sessionGate = createAgentSessionGate({
			t,
			invoke: async (method) => {
				const remote = scope.remote?.pluginManagerPro;
				if (typeof remote?.[method] !== "function") throw new Error(`当前宿主没有 Agent 会话 RPC（${method}）。`);
				return unwrap(await withTimeout(remote[method](), method === "agentSessionStatus" ? "读取 Agent 会话状态" : "强制打断 Agent 会话", 20000));
			}
		});
		disposeSessionGate = () => sessionGate.dispose();
		const guardMutation = (call) => async (...args) => {
			// 旧宿主没有这两个 RPC，也不会返回门禁 code；维持原来的直接调用。
			if (typeof scope.remote?.pluginManagerPro?.agentSessionStatus !== "function") return call(...args);
			return runWithAgentSessionGate(() => call(...args), () => sessionGate.request());
		};
		for (const name of [
			"setEnabled", "resetToggles", "update", "quarantine", "repairHarness", "restartHarness",
			"uninstallPackages", "undoOperation", "scenarioApply", "checkDownloads", "fixProfile",
			"updateBrowser", "marketInstall", "marketCommitInstall", "officialSetBundleEnabled",
			"officialSetVersionExemption", "selfUpdateDecide", "installBundle", "cancelInstall"
		]) {
			if (typeof api[name] === "function") api[name] = guardMutation(api[name]);
		}
		// C3：旧的 `settings.plugin.item`（旧设置页插件配置卡片）在 0.1.7 已无声明者 —— 整段读取与渲染均已删除，
		// 第三方配置改由下面两个 0.1.7 现役槽位承担（键规则见 configSurfacesFor）。

		/**
		 * `plugins.row.config` / `plugins.bundle.config` 的**已注册键**快照。
		 * useSyncExternalStore 源：getSnapshot 按槽位 version 缓存，保证引用稳定（否则会无限重渲染）；
		 * 订阅槽位变更 → 后注册/注销的配置出口都能实时出现/消失。
		 */
		const configSurfacesSource = (() => {
			let stamp = "";
			let cached = { rows: [], bundles: [] };
			const read = () => {
				const keysOf = (name) => {
					const keys = [];
					for (const entry of scope.slots.entriesOfSlot(name) ?? []) {
						const key = entry?.options?.key;
						if (typeof key === "string" && key !== "") keys.push(key);
					}
					return keys.sort();
				};
				return { rows: keysOf("plugins.row.config"), bundles: keysOf("plugins.bundle.config") };
			};
			return {
				getSnapshot: () => {
					const next = `${scope.slots.getVersion("plugins.row.config")}:${scope.slots.getVersion("plugins.bundle.config")}`;
					if (next !== stamp) {
						stamp = next;
						cached = read();
					}
					return cached;
				},
				subscribe: (listener) => {
					const offRow = scope.slots.subscribe("plugins.row.config", listener);
					const offBundle = scope.slots.subscribe("plugins.bundle.config", listener);
					return () => {
						offRow();
						offBundle();
					};
				}
			};
		})();

		// 引擎自带远程面（懒注入：拿不到也不影响自研功能；官方可选插件子页用）
		const engineRemote = { api: null };
		ctx.inject(["remote.pluginManager"], (engineScope) => {
			const remote = engineScope.remote.pluginManager;
			if (remote === undefined) return;
			engineRemote.api = {
				listBundles: () => remote.listBundles(),
				setBundleEnabled: (name, enabled) => remote.setBundleEnabled(name, enabled),
				listVersionExemptions: () => remote.listVersionExemptions(),
				setVersionExemption: (packageVersion, runtimeVersion, enabled, acceptRisk) => remote.setVersionExemption(packageVersion, runtimeVersion, enabled, acceptRisk)
			};
		});

		/**
		 * 官方插件自带配置页（`plugins.item` 注册）的响应式清单：
		 * 跟随槽位版本与语言版本（label 是 thunk，切换语言后按新语言重读），与内置页的投影一致。
		 */
		const officialItemsSource = (() => {
			let stamp = "";
			let cached = [];
			const read = () => {
				try {
					return (scope.slots.entriesOfSlot("plugins.item") ?? []).map((entry) => {
						const id = entry?.options?.id ?? "";
						let label = id;
						try {
							const l = entry?.options?.label;
							if (typeof l === "function") label = String(l() ?? id);
						} catch { /* 保留 id */ }
						return { id, label };
					}).filter((item) => item.id !== "");
				} catch { return []; }
			};
			return {
				getSnapshot: () => {
					const next = `${scope.slots.getVersion("plugins.item")}:${scope.locale.getSnapshot().revision}`;
					if (next !== stamp) {
						stamp = next;
						cached = read();
					}
					return cached;
				},
				subscribe: (listener) => {
					const offItems = scope.slots.subscribe("plugins.item", listener);
					const offLocale = scope.locale.subscribe(listener);
					return () => {
						offItems();
						offLocale();
					};
				}
			};
		})();

		// 1.2.3-desktop.1：桌面壳由页面协议同步识别；网页形态再向宿主读 snapshot.hostForm 确认（2s 封顶）。
		// after-await 若已拆除则不再注册（避免释放后往 inactive ctx 挂槽位）。
		let hostForm = pageProtocol === "dsh-app:" ? "desktop" : "unknown";
		if (pageProtocol !== "dsh-app:") {
			try {
				const r = await withTimeout(scope.remote.pluginManagerPro.list(), "宿主形态", 2000);
				if (r?.ok === true && typeof r.value?.hostForm === "string") hostForm = r.value.hostForm;
			} catch { /* 旧宿主/超时 → 没有桌面证据，按网页版 */ }
		}
		if (released) return;
		// hostForm 随 api 下发到页面 props（pagePropsInjected 展开 ...api），供 RescuePanel 判断桌面形态。
		api.hostForm = hostForm;
		// 1.3.0-rc.3：官方右侧栏「快速检查与修复」tab —— 无条件注册（不随 takeoverOfficialPage 门控）。
		// 旧宿主/没有右侧栏座位时 slots.inject 回调不执行，悬浮球自动回退外部控制台；不再默认打开 /rescue。
		rescueDock = installRescueDock(scope, api, t, hostForm);
		openRescueDock = rescueDock.open;
		const takeoverOfficialPage = shouldTakeOverPluginPage(pageProtocol, hostForm);
		// W4（1.3.0）：0.3+ 才有 plugins.add.actions / plugins.tab / plugins.item.control 三个新子槽位
		const modernSlots = detectModernPluginSlots(scope.slots);

		/** W4：0.3 的 plugins.tab（第三方贡献的插件页页签）响应式清单。 */
		const pluginTabsSource = (() => {
			if (!modernSlots) return EMPTY_ITEMS_SOURCE;
			let stamp = "";
			let cached = [];
			const read = () => {
				try {
					return (scope.slots.entriesOfSlot("plugins.tab") ?? []).map((entry) => {
						const id = entry?.options?.id ?? "";
						let label = id;
						try {
							const l = entry?.options?.label;
							if (typeof l === "function") label = String(l() ?? id);
						} catch { /* 保留 id */ }
						return { id, label };
					}).filter((item) => item.id !== "");
				} catch { return []; }
			};
			return {
				getSnapshot: () => {
					const next = `${scope.slots.getVersion("plugins.tab")}:${scope.locale.getSnapshot().revision}`;
					if (next !== stamp) {
						stamp = next;
						cached = read();
					}
					return cached;
				},
				subscribe: (listener) => {
					const offTabs = scope.slots.subscribe("plugins.tab", listener);
					const offLocale = scope.locale.subscribe(listener);
					return () => {
						offTabs();
						offLocale();
					};
				}
			};
		})();

		const pagePropsInjected = () => ({
			...api,
			t,
			// 1.3.2：摘要按当前 DSH 界面语言解析 + 订阅切换（scope.locale.getSnapshot/subscribe/resolveText）。
			localeRuntime: scope.locale,
			officialApi: engineRemote.api,
			officialItemsSource,
			modernSlots,
			pluginTabsSource,
			// 注意：**不要**在这里返回 renderSlot —— renderSlot 由框架 kit 注入
			// （只有声明了 plugins.* children 的那条 main 注册才拿得到；inject 若返回同名键会覆盖它）。
			// 设置页入口那条注册没有 children → props.renderSlot 为 undefined → 页面自动降级为「无出口 + 提示」。
			configSurfaces: configSurfacesSource
		});

		// ① 设置页入口：**只放一张入口卡片**，不渲染整个管理器（1.1.5 起）。
		// 原因：官方「设置 → 内置插件」是弹窗里的窄面板，把带 6 个页签的完整页面塞进去
		// 会变成"多层嵌套的超 mini 管理器"（装机复测实测）。完整页面在侧边栏「插件管理」。
		let openSidebarPanel = null;
		if (takeoverOfficialPage) {
			const registerSettingsEntry = (name) => () => scope.slots.register({
				name,
				id: "pluginManagerPro",
				// W4（1.3.0）：设置入口从 settings.plugins.tab 迁到 settings.section
				// （0.2.2 与 0.3 都声明 settings.section；0.3 已没有 settings.plugins.tab）。
				// order 60：排在官方 general(0)/models(10)/account(-10) 之后，作为插件设置入口。
				order: 60,
				label: () => t("settingsEntryLabel"),
				locale: NS,
				inject: () => ({
					...pagePropsInjected(),
					openSidebar: () => {
						if (typeof openSidebarPanel === "function") openSidebarPanel();
					}
				})
			}, SettingsEntryPanel);
			safeSlotInject(scope, "settings.section", registerSettingsEntry("settings.section"));
		}

		// ② 侧边栏一级入口：接管内置插件页（profile patch 里已 `ui-plugin-manager: disabled`）
		if (takeoverOfficialPage) safeSlotInject(scope, "sidebar.panellist", () => scope.slots.register({
			name: "sidebar.panellist",
			id: "plugins",
			order: 0,
			label: () => t("tab"),
			locale: NS
		}, PanelIcon));

		// ②' 1.3.2-rc.1：桌面官方形态 —— 不接管官方「插件」页，改用自有 sidebar id + main key 追加 drydock 委托入口。
		// 之前只注册了右侧「快速检查与修复」tab，主页面组件从未进槽位，桌面用户实际看不到委托页。
		// 官方插件页（plugins id/key）不在本分支触碰，保持共存。
		if (hostForm === "desktop" && !takeoverOfficialPage) {
			safeSlotInject(scope, "sidebar.panellist", () => scope.slots.register({
				name: "sidebar.panellist",
				id: DELEGATED_PANEL_ID,
				order: DELEGATED_PANEL_ORDER,
				label: () => t("tab"),
				locale: NS
			}, PanelIcon));
			safeSlotInject(scope, "main", function* () {
				yield scope.slots.register({
					name: "main",
					key: DELEGATED_PANEL_ID,
					locale: NS,
					inject: pagePropsInjected
				}, PluginManagerProPage);
			});
		}

		// ③ 主面板 + 声明并托管内置页原来的 plugins.* 子槽位（第三方配置出口落到本页）
		// W4：0.3+ 声明 10 个（含新增 add.actions/tab/item.control），0.2.x 保持 7 个。
		if (takeoverOfficialPage) safeSlotInject(scope, "main", function* () {
			yield scope.slots.register({
				name: "main",
				key: "plugins",
				locale: NS,
				inject: pagePropsInjected,
				children: pluginSlotChildren(modernSlots)
			}, PluginManagerProPage);
		});

		// ④ 与内置页保持互操作：别的插件用 pluginNavigation 跳转（仅接管页面时）。
		// W4（1.3.0）：0.3 契约是 {openList, openItem, openBundle}；保留 openBundle 兼容 0.2.x。
		if (takeoverOfficialPage) {
			try {
				ctx.inject(["layout"], (layoutScope) => {
					try {
						const layout = (typeof layoutScope.get === "function" ? layoutScope.get("layout") : undefined) ?? layoutScope.layout;
						if (layout === undefined || typeof layout.selectPanel !== "function") return;
						// 1.1.7：留给 apply 的拆解器/HMR 兜底（拆除时读当前面板、新代码 apply 后选回来）
						layoutForReload = layout;
						const openList = () => {
							try {
								layout.selectPanel("plugins");
							} catch {
								/* 面板不可选时忽略 */
							}
						};
						// 设置页入口卡片上的「在侧边栏打开」也复用同一条跳转。
						openSidebarPanel = openList;
						layoutScope.effect(() => layoutScope.reflect.provide("pluginNavigation", {
							openList,
							openItem: (id) => {
								openList();
								pendingPluginItem = typeof id === "string" && id !== "" ? id : null;
								try {
									if (typeof window !== "undefined" && typeof window.dispatchEvent === "function" && typeof CustomEvent === "function") {
										window.dispatchEvent(new CustomEvent(PLUGIN_NAV_EVENT, { detail: { id: pendingPluginItem } }));
									}
								} catch { /* 事件派发失败时由页面挂载消费 pendingPluginItem 兜底 */ }
							},
							openBundle: () => {
								try { layout.selectPanel("plugins"); } catch { /* 面板不可选时忽略 */ }
							}
						}));
					} catch (error) {
						console.warn(`[dsh-drydock] layout/pluginNavigation 注入失败：${error instanceof Error ? error.message : String(error)}`);
					}
				});
			} catch (error) {
				console.warn(`[dsh-drydock] layout 注入失败：${error instanceof Error ? error.message : String(error)}`);
			}
		}
		// 1.1.7：若本插件刚被 HMR 拆过（见 restorePanelAfterReload 的说明），main 注册就绪后把页面选回来
		if (takeoverOfficialPage) restorePanelAfterReload();
	});
	/**
	 * 悬浮球单击：优先打开官方右侧栏的「快速检查与修复」tab。
	 * 右侧栏不可用（槽位缺席 / 可选服务拿不到 / openTab 抛错）时回退外部控制台（启动器实报端口，默认 3081）；
	 * window.open 缺失、抛错或返回 null 时给出含地址的可见提示。任何情况下都不再默认打开 /rescue。
	 */
	const openRescueEntry = async () => {
		let dockOpened = false;
		if (openRescueDock !== null) {
			try { dockOpened = openRescueDock() === true; } catch { dockOpened = false; }
		} else if (!released) {
			// 启动竞态：apply 刚挂上、feature 回调还在等宿主形态/右侧栏服务就绪 → 最多短等 1.5 秒
			const deadline = Date.now() + RESCUE_DOCK_CLICK_WAIT_MS;
			while (!released && Date.now() < deadline) {
				await new Promise((resolve) => setTimeout(resolve, 100));
				if (openRescueDock !== null) {
					try { dockOpened = openRescueDock() === true; } catch { dockOpened = false; }
					break;
				}
			}
		}
		if (dockOpened || released) return;
		let url = LAUNCHER_HEALTH_FALLBACK;
		try { url = await resolveLauncherHealthUrl(); } catch { /* 解析失败用默认地址 */ }
		if (released) return;
		let openAttempted = false;
		try {
			if (typeof window !== "undefined" && typeof window.open === "function") {
				const opened = window.open(url, "_blank", "noopener,noreferrer");
				openAttempted = true;
				if (opened === null || opened === undefined) {
					// 浏览器弹窗拦截，或桌面壳“拒绝新窗口、改走系统浏览器”（返回 null 但已 shell.openExternal）→
					// 无法区分，给一个含地址的非阻塞提示，保证用户有路可走。
					showRescueFallbackHint(`${tRoot("rescueFallbackHint")}\n${url}`);
				}
			}
		} catch { openAttempted = false; }
		if (!openAttempted) showRescueFallbackHint(`${tRoot("rescueFallbackHint")}\n${url}`);
	};
	// 浮动救援球：设置页/其他 UI 插件损坏时仍可进入救援（右下角圆锥按钮，不依赖设置页）。
	// 支持指针拖动换位（localStorage 记忆）；拖动超过阈值松手后不算点击，原地单击打开右侧栏救援卡片。
	let rescueBall = null;
	if (typeof document !== "undefined" && document.body !== null) {
		rescueBall = document.createElement("button");
		rescueBall.textContent = "🛟";
		rescueBall.title = "DSH 救援中心（可拖动换位；单击打开。设置页不可用时的救援入口）";
		rescueBall.setAttribute("aria-label", "DSH 救援中心");
		rescueBall.setAttribute("translate", "no");
		rescueBall.classList.add("notranslate");
		rescueBall.style.cssText = "position:fixed;right:14px;bottom:14px;width:40px;height:40px;border-radius:50%;border:1px solid #d64541;background:#d64541;color:#fff;font-size:18px;cursor:pointer;z-index:2147483000;box-shadow:0 2px 10px rgba(0,0,0,.45);display:grid;place-items:center;touch-action:none;user-select:none;";
		// 恢复记忆位置（存在有效 left/top 时覆盖默认 right/bottom）
		try {
			const savedPos = JSON.parse(localStorage.getItem("dsh-rescue-ball") || "null");
			if (savedPos && Number.isFinite(savedPos.left) && Number.isFinite(savedPos.top)
				&& savedPos.left >= 0 && savedPos.top >= 0 && savedPos.left < window.innerWidth && savedPos.top < window.innerHeight) {
				rescueBall.style.left = `${Math.round(savedPos.left)}px`;
				rescueBall.style.top = `${Math.round(savedPos.top)}px`;
				rescueBall.style.right = "auto";
				rescueBall.style.bottom = "auto";
			}
		} catch { /* 损坏的记忆数据按默认位置处理 */ }
		let dragging = false;
		let moved = false;
		let startX = 0, startY = 0, originLeft = 0, originTop = 0;
		rescueBall.addEventListener("pointerdown", (event) => {
			if (event.button !== 0) return;
			dragging = true;
			moved = false;
			startX = event.clientX;
			startY = event.clientY;
			const rect = rescueBall.getBoundingClientRect();
			originLeft = rect.left;
			originTop = rect.top;
			try { rescueBall.setPointerCapture(event.pointerId); } catch { /* 老宿主不支持捕获时拖拽仍可用 */ }
		});
		rescueBall.addEventListener("pointermove", (event) => {
			if (!dragging) return;
			const dx = event.clientX - startX;
			const dy = event.clientY - startY;
			if (!moved && Math.abs(dx) + Math.abs(dy) <= 4) return; // 小于阈值 = 抖动，不是拖拽
			moved = true;
			const width = rescueBall.offsetWidth;
			const height = rescueBall.offsetHeight;
			const left = Math.min(Math.max(0, originLeft + dx), Math.max(0, window.innerWidth - width));
			const top = Math.min(Math.max(0, originTop + dy), Math.max(0, window.innerHeight - height));
			rescueBall.style.left = `${Math.round(left)}px`;
			rescueBall.style.top = `${Math.round(top)}px`;
			rescueBall.style.right = "auto";
			rescueBall.style.bottom = "auto";
		});
		const finishDrag = (event) => {
			if (!dragging) return;
			dragging = false;
			try { rescueBall.releasePointerCapture(event.pointerId); } catch { /* 已释放或未捕获 */ }
			if (!moved) return;
			try {
				localStorage.setItem("dsh-rescue-ball", JSON.stringify({
					left: parseFloat(rescueBall.style.left) || 0,
					top: parseFloat(rescueBall.style.top) || 0
				}));
			} catch { /* 隐私模式等写不进去就只在本次会话内生效 */ }
		};
		rescueBall.addEventListener("pointerup", finishDrag);
		rescueBall.addEventListener("pointercancel", finishDrag);
		rescueBall.addEventListener("click", () => {
			if (moved) { moved = false; return; } // 拖拽结束的这一次 click 不触发打开
			// 1.3.0-rc.3：不再打开 /rescue——桌面壳对 http(s) 以外的协议直接拒绝，旧入口在桌面无效。
			void openRescueEntry();
		});
		// rc.2 P2-8：移除 dblclick 监听——click 已经打开一次，双击会再触发两个浏览器默认
		// dblclick→click 序列，一次双击会开出 3 个救援标签页（实测复现的 bug）。
		document.body.appendChild(rescueBall);
	}
	return async () => {
		if (cleanedUp) return; // 1.3.0-rc.3：cleanup 幂等——重复调用不得重复 dispose/卸球
		cleanedUp = true;
		released = true;
		// 1.1.7：拆除前先记住“用户此刻正停在插件管理页”——HMR 换代码会把 main/plugins 注册摘掉，
		// 布局随即把 activePanelId 清成 null（界面弹回会话）；新代码 apply 时 restorePanelAfterReload() 会选回来。
		try {
			if (layoutForReload !== null && typeof window !== "undefined") {
				const active = layoutForReload.panelInfo?.getSnapshot?.()?.activePanelId ?? null;
				if (active === "plugins") window[PANEL_RESTORE_FLAG] = { panel: active, at: Date.now() };
				else delete window[PANEL_RESTORE_FLAG];
			}
		} catch { /* 布局已不可用时不必恢复 */ }
		if (rescueBall !== null && rescueBall.parentNode !== null) rescueBall.parentNode.removeChild(rescueBall);
		// 1.3.0-rc.3：释放右侧栏注册与等待服务的轮询定时器（与 feature.dispose 的槽位释放在一起双保险）
		if (rescueDock !== null) {
			try { rescueDock.dispose(); } catch { /* 忽略 */ }
			rescueDock = null;
		}
		if (disposeSessionGate !== null) {
			try { disposeSessionGate(); } catch { /* 忽略 */ }
			disposeSessionGate = null;
		}
		openRescueDock = null;
		// 回退提示是即时反馈：插件卸载时一并清理，并取消自动移除定时器
		try {
			if (typeof document !== "undefined") {
				for (const hint of document.querySelectorAll("[data-drydock-rescue-hint]")) {
					if (hint.parentNode !== null) hint.parentNode.removeChild(hint);
				}
			}
			if (rescueHintTimer !== null) {
				clearTimeout(rescueHintTimer);
				rescueHintTimer = null;
			}
		} catch { /* 忽略 */ }
		await feature.dispose();
		disposeLocale();
		await disposeRemote();
	};
}

export { PluginManagerTab, UninstallFlow, PluginManagerProPage, DesktopDelegatedPanel, RescueDockPanel, MarketPanel, OfficialPluginsPanel, SettingsEntryPanel, SelfUpdateDialog, ShadowUpdateDialog, apply, inject, entryInstalled, configSurfacesFor, sectionKeyOfEntry, shouldDebounceSearch, shouldTakeOverPluginPage, detectModernPluginSlots, pluginSlotChildren, safeSlotInject, safeRenderSlot, SEARCH_DEBOUNCE_MS, VISIBLE_ROWS_INITIAL, VISIBLE_ROWS_STEP, NARROW_PANEL_WIDTH, WIDE_ROW_LAYOUT, NARROW_ROW_LAYOUT };
