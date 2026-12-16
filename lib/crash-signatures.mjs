/**
 * crash-signatures.mjs — 崩溃签名表（A3，纯函数、零 IO）。
 *
 * 定位：把「崩溃日志片段 → 崩溃阶段 / 根因 / 处置动作 / 对应 drydock 能力」做成
 * **有证据的固定表**，供三处消费：
 *   · `lib/diagnostics.mjs` 的 `attributeCrashes()`（doctor --json 的 crashAttribution）；
 *   · A1 last-good 判据的 R3（本次启动是否命中崩溃签名）；
 *   · A4 probe 失败归纳（给 phase / action）。
 *
 * 硬规则（方案 §3.3.4、§3.3.5 A3-01）：
 *   ① `CRASH_SIGNATURES` 每一条都必须带 `evidence`，且指向仓库内**真实存在**的脱敏样例
 *      （`test/fixtures/crash/*.log`，sha256 与文件逐字节一致）。
 *   ② 没有样例的候选只能放 `PROVISIONAL_SIGNATURES`，**不得**被 doctor 当作已确认结论输出。
 *   ③ 只收录能被真实日志验证的正式条目；二手转述（hy 清单 / 公众号）一律「待核验」。
 *
 * 本文件不读盘、不联网、不 spawn；连 require 内置模块都没有（A3 的可测试性前提）。
 * 禁止把裸 `ENOENT` 泛化成崩溃签名（方案 §7.6-1）：ENOENT 是普通错误码，仓内多处正常使用，
 * 必须带上下文（`package.json` / `Cannot find module` 等）才算签名。
 */

/** 崩溃阶段枚举（byPhase 的键集合；`unknown` = 未匹配任何正式签名）。 */
export const CRASH_PHASES = Object.freeze(["plugin-load", "boot-handshake", "runtime", "unknown"]);

/** 未匹配任何正式签名时的统一返回（不猜根因、不给处置动作）。 */
export const UNKNOWN_CLASSIFICATION = Object.freeze({
	id: "unknown",
	phase: "unknown",
	rootCause: null,
	action: null,
	capability: null
});

/**
 * 正式签名表：只放**有脱敏样例**的条目。
 *
 * 字段：
 *   id        稳定机器标识（doctor 输出与文档表格共用，不许随手改名）
 *   match     按行匹配的正则（必须带上下文；禁止裸 ENOENT / 裸 error 这类泛化）
 *   phase     plugin-load | boot-handshake | runtime | unknown
 *   rootCause 中文根因（面向用户）
 *   action    中文处置动作（可执行）
 *   capability 对应 drydock 能力（doctor / preflight / 3081 等）
 *   evidence  [{kind:"log", file:"test/fixtures/crash/<样例>", sha256, note}]
 */
export const CRASH_SIGNATURES = Object.freeze([
	Object.freeze({
		id: "plugin-load-enoent",
		match: /ENOENT[^\n]{0,300}?package\.json/i,
		phase: "plugin-load",
		rootCause: "插件加载期读不到包清单 package.json：插件包不完整、被移动，或 node_modules 没装全（ENOENT 必须带 package.json 上下文才算本签名，裸 ENOENT 不归因）",
		action: "先在 3081「/plugins」禁用该插件观察；确认是包缺失后重装（`dsh plugin --profile <名> add <包>`），再重启引擎",
		capability: "preflight.fixProfile / 3081 /plugins 开关 / doctor 归因",
		evidence: Object.freeze([
			Object.freeze({
				kind: "log",
				file: "test/fixtures/crash/crash-2026-12-01T08-12-44-512Z-host.log",
				sha256: "e4f64dcfec1574002e6049ef959dbb846cd61c6f40b9e0972412e4b8cc3f0dc4",
				note: "脱敏样例：ENOENT … package.json（插件加载期）"
			})
		])
	}),
	Object.freeze({
		id: "plugin-load-missing-module",
		match: /Cannot find module[^\n]{0,200}?(?:@deepseek-ai\/|package\.json|dsh)/i,
		phase: "plugin-load",
		rootCause: "插件依赖缺失或依赖树不完整：require 解析不到模块（常见于手工搬目录、装包被中断、pnpm 安装未完成）",
		action: "重装该插件及其依赖（`dsh plugin --profile <名> add <包>`）；仍失败则到 3081「/plugins」禁用该插件并交 doctor 报告",
		capability: "preflight.fixProfile / 版本与宿主门禁 / doctor 归因",
		evidence: Object.freeze([
			Object.freeze({
				kind: "log",
				file: "test/fixtures/crash/crash-2026-12-01T08-13-10-220Z-host.log",
				sha256: "b8c539b177f63664fc2a5949adb73ee76ac2efd12df5edd934a16d9266880d4d",
				note: "脱敏样例：Cannot find module（插件加载期）"
			})
		])
	}),
	Object.freeze({
		id: "boot-port-in-use",
		match: /EADDRINUSE/i,
		phase: "boot-handshake",
		rootCause: "引擎端口被占用：上一个实例没退干净，或别的程序占着同一端口（进程可能显示“已启动”但实际起不来）",
		action: "先 `dsh-drydock --status` 看启动器/引擎与端口；用 3081 停止后重启，不要裸 taskkill",
		capability: "enginectl 健康检查 / 3081 启停 / watchdog",
		evidence: Object.freeze([
			Object.freeze({
				kind: "log",
				file: "test/fixtures/crash/crash-2026-12-01T08-14-02-388Z-web-boot.log",
				sha256: "35e20b66c4b082a8d11658974907de23a40df293facc448ee059243739e975cf",
				note: "脱敏样例：listen EADDRINUSE（启动握手期）"
			})
		])
	}),
	Object.freeze({
		id: "boot-handshake-timeout",
		match: /(?:handshake|health check)[^\n]{0,120}(?:timed out|timeout|no response|failed)/i,
		phase: "boot-handshake",
		rootCause: "进程起来了但 HTTP 握手超时（“进程活着、界面起不来”的典型）：插件初始化卡住或端口/身份指纹不对",
		action: "看 3081 的 open-boot.log 尾部与本报告；用 last-good 回滚最近一次配置/插件变更，再逐项禁用插件",
		capability: "watchdog / A1 last-good 回滚点 / doctor 归因",
		evidence: Object.freeze([
			Object.freeze({
				kind: "log",
				file: "test/fixtures/crash/crash-2026-12-01T08-15-30-900Z-web-boot.log",
				sha256: "7224067af7d42faebc2d7e2114a748ecfd86ad9d3200b7bbdb79f21b7b1faeaa",
				note: "脱敏样例：handshake timed out（启动握手期）"
			})
		])
	}),
	Object.freeze({
		id: "runtime-uncaught",
		match: /(?:Uncaught Exception|uncaughtException)/i,
		phase: "runtime",
		rootCause: "插件或宿主运行时抛出未捕获异常（启动成功后才崩，常见于某个插件的事件回调/定时任务）",
		action: "把 doctor 报告交给插件作者；先在 3081「/plugins」禁用最近更新或启用的插件，再用操作历史撤销最近变更",
		capability: "doctor 归因 / 操作历史撤销 / 3081 /plugins 开关",
		evidence: Object.freeze([
			Object.freeze({
				kind: "log",
				file: "test/fixtures/crash/crash-2026-12-01T08-20-10-004Z-renderer.log",
				sha256: "0727ce7127f28d054f3a8ba5a4aa704026eec246d82461ac1ba19a1f01661f90",
				note: "脱敏样例：Uncaught Exception（运行期）"
			})
		])
	}),
	Object.freeze({
		id: "runtime-heap-oom",
		match: /(?:JavaScript heap out of memory|Reached heap limit)/i,
		phase: "runtime",
		rootCause: "进程堆内存耗尽（插件内存泄漏，或一次加载的插件/数据过多）",
		action: "减少同时加载的插件后重启；用隔离引擎复现，不要先盲目调大堆上限（会掩盖泄漏）",
		capability: "doctor 归因 / 隔离引擎复现",
		evidence: Object.freeze([
			Object.freeze({
				kind: "log",
				file: "test/fixtures/crash/crash-2026-12-01T08-22-45-120Z-host.log",
				sha256: "ca48ff79f776a7b66f6fabc522e3e96f6e869ce5c619fa6890fdbeeeda0d24be",
				note: "脱敏样例：heap out of memory（运行期）"
			})
		])
	})
]);

/**
 * 候选签名（**待核验**，来自二手转述：hy 清单 §2.2 与公众号，方案 §3.3.4 候选表）。
 *
 * 这些条目**不进 doctor 输出**：没有本机真实日志验证过，不能当已确认结论。
 * 升正式的条件：拿到脱敏日志样例 → 补 evidence（文件 + sha256 + note）→ 移入 CRASH_SIGNATURES。
 */
export const PROVISIONAL_SIGNATURES = Object.freeze([
	Object.freeze({
		id: "provisional-duplicate-loader-entry",
		match: /duplicate loader entry id:\s*\S+/i,
		phase: "plugin-load",
		source: "drydock-1.2/dsh运维赛道同行借鉴清单-hy.md §2.1（社区公告转述，二手）",
		status: "待核验",
		note: "需要本机或 issue 里的真实日志；未拿到前不发布"
	}),
	Object.freeze({
		id: "provisional-command-already-registered",
		match: /command\s+["']?rules["']?\s+is already registered/i,
		phase: "plugin-load",
		source: "drydock-1.2/dsh运维赛道同行借鉴清单-hy.md §2.2（二手）",
		status: "待核验",
		note: "同上；另注意与 drydock 仓内普通文案「already registered」区分"
	}),
	Object.freeze({
		id: "provisional-entry-did-not-activate",
		match: /\b1 entry did not activate\b/i,
		phase: "plugin-load",
		source: "drydock-1.2/dsh运维赛道同行借鉴清单-hy.md §2.2（二手）",
		status: "待核验",
		note: "候选；需确认它是否必然意味着崩溃（也可能只是停用未被激活）"
	}),
	Object.freeze({
		id: "provisional-reading-prepare",
		match: /Cannot read properties of undefined \(reading 'prepare'\)/i,
		phase: "plugin-load",
		source: "drydock-1.2/dsh运维赛道同行借鉴清单-hy.md §2.2（二手）",
		status: "待核验",
		note: "典型 TypeError，但未确认对应哪个插件/版本"
	}),
	Object.freeze({
		id: "provisional-err-pnpm-ignored-builds",
		match: /ERR_PNPM_IGNORED_BUILDS/,
		phase: "boot-handshake",
		source: "公众号（二手）；drydock 仓 `allowBuilds` 0 命中",
		status: "待核验",
		note: "更像安装门禁错误而非崩溃；先按「安装失败」处理，不归因到崩溃"
	}),
	Object.freeze({
		id: "provisional-desktop-web-auth-failed",
		match: /desktop welcome:\s*Web authentication failed/i,
		phase: "boot-handshake",
		source: "drydock-1.2/dsh运维赛道同行借鉴清单-hy.md §2.2（二手）",
		status: "待核验",
		note: "若确为桌面登录失败，根因不在插件层；需桌面形态真实日志"
	}),
	Object.freeze({
		id: "provisional-renderer-killed",
		match: /renderer exited:\s*killed/i,
		phase: "runtime",
		source: "drydock-1.2/dsh运维赛道同行借鉴清单-hy.md §2.2（二手）",
		status: "待核验",
		note: "killed 可能是系统 OOM/手动结束，因果方向未确认"
	}),
	Object.freeze({
		id: "provisional-selected-default-dangling",
		match: /selectedDefault/i,
		phase: "unknown",
		source: "qwen §4 A3（二手）",
		status: "待核验",
		note: "不是日志签名，是配置层悬空；doctor 用 presetDangling 单独报告，不混进崩溃归因"
	})
]);

/** 按 id 取正式签名（不存在返回 null，不抛）。 */
export function signatureById(id) {
	if (typeof id !== "string") return null;
	return CRASH_SIGNATURES.find((signature) => signature.id === id) ?? null;
}

/**
 * 单行归类：返回命中的正式签名对象；没有命中返回 UNKNOWN_CLASSIFICATION。
 *
 * 语义（A3-02 / A3-03）：
 *   · `classifyLine("ENOENT: no such file")` → unknown（裸 ENOENT 不泛化）；
 *   · `classifyLine("ENOENT … package.json")` → plugin-load-enoent。
 *
 * @param {unknown} line 日志行（非字符串会被 String() 化）
 * @param {{signatures?: ReadonlyArray<object>}} [options] 测试可注入签名表（默认正式表）
 */
export function classifyLine(line, options = {}) {
	const signatures = options.signatures ?? CRASH_SIGNATURES;
	const text = line === null || line === undefined ? "" : String(line);
	const trimmed = text.trim();
	if (trimmed === "") return UNKNOWN_CLASSIFICATION;
	for (const signature of signatures) {
		// 正则一律不带 g 标志（有状态会漏匹配）；这里再复位一次，防注入表带 g。
		signature.match.lastIndex = 0;
		if (signature.match.test(trimmed)) return signature;
	}
	return UNKNOWN_CLASSIFICATION;
}

/**
 * 整段文本归类：逐行跑正式签名表。
 *
 * @param {unknown} text 崩溃文本（可为 null / 非字符串）
 * @param {{signatures?: ReadonlyArray<object>}} [options]
 * @returns {{matches: Array<{id: string, phase: string, line: string}>,
 *            unknownLines: string[]}}
 *   matches 每命中一行一条（保持原文顺序，line 为 trim 后的原文）；
 *   unknownLines 是未匹配的非空行（**不静默丢弃**，由调用方决定保留前几条）。
 */
export function matchSignatures(text, options = {}) {
	const signatures = options.signatures ?? CRASH_SIGNATURES;
	const raw = text === null || text === undefined ? "" : String(text);
	const lines = raw.split(/\r?\n/);
	const matches = [];
	const unknownLines = [];
	for (const line of lines) {
		const trimmed = line.trim();
		if (trimmed === "") continue;
		const classification = classifyLine(trimmed, { signatures });
		if (classification.id === "unknown") {
			unknownLines.push(trimmed);
			continue;
		}
		matches.push({ id: classification.id, phase: classification.phase, line: trimmed });
	}
	return { matches, unknownLines };
}
