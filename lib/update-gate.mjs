/**
 * 1.1.6 更新目标版本校验（item 6）：registry 源更新前，拉**目标版本的完整单版清单**
 * （`GET {registry}/{pkg}/{version}`），对 engines.dsh / peerDependencies 做真实版本范围裁决。
 *
 * 背景：更新链路此前只读缩略 packument（`application/vnd.npm.install-v1+json`，只有 dist-tags），
 * 宿主门禁（hostGateRefusals）拿不到目标版的 engines/peers 元数据，只能 warn 不拦——
 * 「更新了不符合版本要求的插件」就是这么漏进去的。
 *
 * 裁决语义对齐 dshmarket（`lib/compatibility.js` 的 classifyPeer / crossesImplicitCeiling）：
 * - optional peer → 只 warning 不拦；
 * - 低于 range 下界（belowMin）→ refuse；
 * - 高于**显式**上界（`<=X` / `<X` / 连字符区间上端点）→ refuse；
 * - 高于**隐式**上界（`^` / `~` 推导出的天花板）→ warning（registry 新版可能很快适配）；
 * - range 语法解析不了 → warning 放行（绝不因解析失败拦截）。
 *
 * fail-open 原则（与 hostGateRefusals 一致）：清单取不到 / 校验器自身异常 → 只产 warning 放行，
 * 不拦用户更新。本模块**绝不抛异常**，所有失败都收敛为返回值。
 *
 * 主线接入（lib/index.js）：`assessUpdateTargets(registryUrl, targets)` →
 * refusals 合并进更新门禁（硬拦），warnings 追加到成功消息（提示但放行）。
 */
import { satisfiesRange } from "./compat.mjs";

//#region 版本比较（本地最小实现；compat.mjs 未导出 compareParsed，方向性裁决需要它）

const VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

/** 解析完整版本（`1.2.3` / `v1.2.3-rc.1`）→ { major, minor, patch, pre }；非法返回 null。 */
function parseComparable(version) {
	if (typeof version !== "string") return null;
	const match = VERSION_RE.exec(version.trim());
	if (match === null) return null;
	return {
		major: Number(match[1]),
		minor: Number(match[2]),
		patch: Number(match[3]),
		pre: match[4] === void 0 ? null : match[4].split(".")
	};
}

/** 预发布段比较：数字段 < 字母段；缺段 < 多段（semver 规则）。 */
function comparePre(aPre, bPre) {
	if (aPre === null && bPre === null) return 0;
	if (aPre === null) return 1; // 正式版 > 预发布
	if (bPre === null) return -1;
	const length = Math.max(aPre.length, bPre.length);
	for (let i = 0; i < length; i += 1) {
		const x = aPre[i];
		const y = bPre[i];
		if (x === void 0) return -1;
		if (y === void 0) return 1;
		if (x === y) continue;
		const nx = /^\d+$/.test(x);
		const ny = /^\d+$/.test(y);
		if (nx && ny) return Number(x) > Number(y) ? 1 : -1;
		if (nx) return -1;
		if (ny) return 1;
		return x > y ? 1 : -1;
	}
	return 0;
}

/** 版本比较（1 / 0 / -1）；任一侧解析失败返回 null（调用方按「未知」处理）。 */
function compareVersionsLocal(a, b) {
	const left = parseComparable(a);
	const right = parseComparable(b);
	if (left === null || right === null) return null;
	for (const key of ["major", "minor", "patch"]) {
		if (left[key] !== right[key]) return left[key] > right[key] ? 1 : -1;
	}
	return comparePre(left.pre, right.pre);
}

//#endregion
//#region range 上下界解析（本地最小实现，覆盖 npm 主流语法）

/**
 * 解析单个「部分版本」token：`1.2.3` / `1.2` / `1` / `1.2.x` / `*` / `v1.2.3-rc.1`。
 * 返回 { major, minor, patch, pre, wild }（wild = 该段及以下为通配）。
 */
function parseToken(text) {
	let raw = String(text ?? "").trim().replace(/^[v=]+/, "");
	if (raw === "" || raw === "*" || raw === "x" || raw === "X") return { major: null, minor: null, patch: null, pre: null, wild: 0 };
	const plus = raw.indexOf("+");
	if (plus >= 0) raw = raw.slice(0, plus);
	const dash = raw.indexOf("-");
	const coreText = dash >= 0 ? raw.slice(0, dash) : raw;
	let pre = null;
	if (dash >= 0) pre = raw.slice(dash + 1).split(".");
	const core = coreText.split(".");
	if (core.length > 3) return null;
	const major = core[0] === void 0 || core[0] === "" || core[0] === "x" || core[0] === "X" || core[0] === "*" ? null : (/^\d+$/.test(core[0]) ? Number(core[0]) : null);
	if (core[0] !== void 0 && core[0] !== "" && major === null) return null;
	const minor = core[1] === void 0 || core[1] === "" || core[1] === "x" || core[1] === "X" || core[1] === "*" ? null : (/^\d+$/.test(core[1]) ? Number(core[1]) : null);
	if (core[1] !== void 0 && core[1] !== "" && minor === null) return null;
	const patch = core[2] === void 0 || core[2] === "" || core[2] === "x" || core[2] === "X" || core[2] === "*" ? null : (/^\d+$/.test(core[2]) ? Number(core[2]) : null);
	if (core[2] !== void 0 && core[2] !== "" && patch === null) return null;
	const wild = minor === null ? 0 : patch === null ? 1 : 2;
	return { major, minor, patch, pre, wild };
}

/** token → 完整版本字符串（通配段补 0）；解析不了返回 null。 */
function tokenToVersion(token) {
	if (token === null) return null;
	if (token.major === null) return "0.0.0";
	const minor = token.minor ?? 0;
	const patch = token.patch ?? 0;
	return `${token.major}.${minor}.${patch}${token.pre === null ? "" : `-${token.pre.join(".")}`}`;
}

/**
 * 解析一个 range「集合」（`||` 之间的一段），产出约束组：
 * - `{ kind: "any" }`：任意版本（`*` / `x` / 空）；
 * - `{ kind: "constraints", min: {op, version} | null, maxExplicit, maxImplicit }`；
 * - `{ kind: "unknown" }`：语法不认识（按放行处理，绝不猜）。
 * 显式上界 = `<=` / `<` / 连字符区间的上端点；隐式上界 = `^` / `~` 推导的天花板。
 */
function parseRangeSet(set) {
	const text = String(set ?? "").trim();
	if (text === "") return { kind: "any" };
	// 连字符区间：`A - B`（npm 官方语法，两侧显式端点）
	const hyphen = /\s+-\s+/.exec(text);
	if (hyphen !== null) {
		const low = parseToken(text.slice(0, hyphen.index));
		const high = parseToken(text.slice(hyphen.index + hyphen[0].length));
		if (low === null || high === null) return { kind: "unknown" };
		return {
			kind: "constraints",
			min: { op: ">=", version: tokenToVersion(low) },
			maxExplicit: { op: ">=", version: tokenToVersion(high) },
			maxImplicit: null
		};
	}
	let min = null;
	let maxExplicit = null;
	let maxImplicit = null;
	for (const part of text.split(/\s+/)) {
		const token = part.trim();
		if (token === "") continue;
		if (token === "*" || token === "x" || token === "X") continue;
		let op = null;
		let rest = token;
		for (const candidate of [">=", "<=", ">", "<", "=", "^", "~"]) {
			if (token.startsWith(candidate)) {
				op = candidate;
				rest = token.slice(candidate.length);
				break;
			}
		}
		const parsed = parseToken(rest);
		if (parsed === null) return { kind: "unknown" };
		const version = tokenToVersion(parsed);
		if (op === null) {
			// 裸版本 / 部分版本：`1.2.3` 视为精确等值（等价于 =1.2.3）；`1.2` / `1` 视为隐式天花板
			if (parsed.wild === 2 && parsed.pre === null) {
				min = { op: ">=", version };
				maxExplicit = { op: "<=", version };
			} else if (parsed.wild === 1) {
				min = { op: ">=", version };
				maxImplicit = { op: "<", version: bumpMinor(version) };
			} else if (parsed.wild === 0) {
				min = { op: ">=", version };
				maxImplicit = { op: "<", version: bumpMajor(version) };
			} else {
				min = { op: ">=", version };
				maxExplicit = { op: "<=", version };
			}
			continue;
		}
		if (op === "^") {
			if (min === null) min = { op: ">=", version };
			// ^0.x.y 的天花板在 minor 位（0.x 的惯例），其余在 major 位
			if (parsed.major === 0) {
				if (parsed.minor === null) maxImplicit = { op: "<", version: bumpMajor(version) };
				else maxImplicit = { op: "<", version: bumpMinor(version) };
			} else {
				maxImplicit = { op: "<", version: bumpMajor(version) };
			}
			continue;
		}
		if (op === "~") {
			if (min === null) min = { op: ">=", version };
			// ~1.2 与 ~1.2.3 → <1.3.0；~1 → <2.0.0
			if (parsed.minor === null) maxImplicit = { op: "<", version: bumpMajor(version) };
			else maxImplicit = { op: "<", version: bumpMinor(version) };
			continue;
		}
		if (op === ">=" || op === ">") {
			if (min === null || compareVersionsLocal(version, min.version) === 1) min = { op, version };
			continue;
		}
		if (op === "<=" || op === "<") {
			const slot = op === "<=" ? "maxExplicit" : "maxExplicit";
			const existing = maxExplicit;
			if (existing === null || compareVersionsLocal(version, existing.version) === -1) maxExplicit = { op, version };
			void slot;
			continue;
		}
		if (op === "=") {
			if (parsed.wild === 2) {
				min = { op: ">=", version };
				maxExplicit = { op: "<=", version };
			} else if (parsed.wild === 1) {
				min = { op: ">=", version };
				maxImplicit = { op: "<", version: bumpMinor(version) };
			} else {
				min = { op: ">=", version };
				maxImplicit = { op: "<", version: bumpMajor(version) };
			}
			continue;
		}
		return { kind: "unknown" };
	}
	return { kind: "constraints", min, maxExplicit, maxImplicit };
}

function bumpMinor(version) {
	const [major, minor] = version.split(".");
	return `${major}.${Number(minor) + 1}.0`;
}

function bumpMajor(version) {
	return `${Number(version.split(".")[0]) + 1}.0.0`;
}

/**
 * 判定 `resolved` 相对 `range` 的处境（npm 主流语法；不支持的语法一律 unknown，绝不因解析失败拦截）。
 * 返回 "ok" | "below-min" | "above-max-explicit" | "above-max-implicit" | "unknown-range"。
 */
export function classifyPeerRange(range, resolved) {
	if (range === null || range === void 0) return "ok"; // 缺 range = 无约束（optional 语义由调用方处理）
	if (typeof range !== "string") return "unknown-range";
	const text = range.trim();
	if (text === "" || text === "*" || text === "x" || text === "X" || text === "latest") return "ok";
	if (parseComparable(resolved) === null) return "unknown-range";
	// 权威判定先走 compat 的 satisfiesRange（与宿主同源）：满足 = ok，无需再猜原因
	if (satisfiesRange(resolved, text) === true) return "ok";
	const sets = text.split("||").map((set) => set.trim()).filter((set) => set !== "");
	if (sets.length === 0) return "unknown-range";
	let sawUnknown = false;
	const verdicts = [];
	for (const set of sets) {
		const parsed = parseRangeSet(set);
		if (parsed.kind === "any") return "ok";
		if (parsed.kind === "unknown") {
			sawUnknown = true;
			continue;
		}
		const { min, maxExplicit, maxImplicit } = parsed;
		if (min !== null) {
			const cmp = compareVersionsLocal(resolved, min.version);
			if (cmp === null) {
				sawUnknown = true;
				continue;
			}
			// >（不含端点）恰好等于下界也算不满足
			if (cmp === -1 || (cmp === 0 && min.op === ">")) {
				verdicts.push("below-min");
				continue;
			}
		}
		if (maxExplicit !== null) {
			const cmp = compareVersionsLocal(resolved, maxExplicit.version);
			if (cmp === null) {
				sawUnknown = true;
				continue;
			}
			if (cmp === 1 || (cmp === 0 && maxExplicit.op === "<")) {
				verdicts.push("above-max-explicit");
				continue;
			}
		}
		if (maxImplicit !== null) {
			const cmp = compareVersionsLocal(resolved, maxImplicit.version);
			if (cmp === null) {
				sawUnknown = true;
				continue;
			}
			if (cmp !== -1) {
				verdicts.push("above-max-implicit");
				continue;
			}
		}
		verdicts.push("other-mismatch");
	}
	if (verdicts.includes("below-min")) return "below-min";
	if (verdicts.includes("above-max-explicit")) return "above-max-explicit";
	if (verdicts.includes("above-max-implicit")) return "above-max-implicit";
	if (sawUnknown) return "unknown-range";
	return "unknown-range";
}

//#endregion
//#region registry 单版清单获取

/**
 * `GET {registry}/{pkg}/{version}`（全量单版清单端点；scoped 包名按 npm 客户端惯例编码为
 * `%40scope%2Fname`）。返回 `{ ok, manifest, reason }`，绝不抛异常：
 * - ok:true：2xx 且 JSON 可解析，且 manifest.name / manifest.version 与请求一致；
 * - ok:false：reason ∈ "invalid-args" | "not-found" | "timeout" | "network" | "http-<code>" | "invalid-json" | "mismatch"。
 */
export async function fetchVersionManifest({ registryUrl, packageName, version, fetchImpl, timeoutMs = 8000 } = {}) {
	const fetchFn = typeof fetchImpl === "function" ? fetchImpl : (typeof fetch === "function" ? fetch : null);
	if (fetchFn === null) return { ok: false, manifest: null, reason: "network" };
	if (typeof registryUrl !== "string" || registryUrl.trim() === "" || typeof packageName !== "string" || packageName.trim() === "" || typeof version !== "string" || version.trim() === "") {
		return { ok: false, manifest: null, reason: "invalid-args" };
	}
	const base = registryUrl.trim().replace(/\/+$/, "");
	const url = `${base}/${encodeURIComponent(packageName)}/${encodeURIComponent(version)}`;
	const controller = typeof AbortController === "function" ? new AbortController() : null;
	const timer = controller === null ? null : setTimeout(() => {
		try { controller.abort(); } catch { /* 已 abort 不算错 */ }
	}, Math.max(1000, Number(timeoutMs) || 8000));
	let response;
	try {
		response = await fetchFn(url, { headers: { accept: "application/json" }, ...(controller === null ? {} : { signal: controller.signal }) });
	} catch (error) {
		if (timer !== null) clearTimeout(timer);
		return { ok: false, manifest: null, reason: error?.name === "AbortError" ? "timeout" : "network" };
	}
	if (timer !== null) clearTimeout(timer);
	if (response === null || typeof response !== "object" || typeof response.status !== "number") return { ok: false, manifest: null, reason: "network" };
	if (response.status === 404) return { ok: false, manifest: null, reason: "not-found" };
	if (response.status < 200 || response.status >= 300) return { ok: false, manifest: null, reason: `http-${response.status}` };
	let text;
	try {
		text = await response.text();
	} catch {
		return { ok: false, manifest: null, reason: "network" };
	}
	let manifest;
	try {
		manifest = JSON.parse(text);
	} catch {
		return { ok: false, manifest: null, reason: "invalid-json" };
	}
	if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) return { ok: false, manifest: null, reason: "mismatch" };
	if (manifest.name !== packageName || manifest.version !== version) return { ok: false, manifest, reason: "mismatch" };
	return { ok: true, manifest, reason: null };
}

//#endregion
//#region 主入口

/**
 * 「内核系」peer 包名：只有这些才拿**宿主内核版本**去比。
 *
 * 1.1.6（复核修复）：原实现把整个 `@deepseek-ai/` scope 都当内核系，
 * 于是 `@deepseek-ai/cordis@^4.0.1`（实际已装 4.1.0，完全满足）会被拿去和内核
 * `0.2.2-rc.5` 比 → 判成不满足，把一个能装的更新拦死（真机实测：
 * dsh-thinking-levels@4.13.6 在隔离环境里装得上、起得来，真正更新却被门禁拒）。
 * 现在只有 `dsh` / `@deepseek-ai/dsh` / `@deepseek-ai/dsh-*` 算内核系，
 * 其余 peer（含 `@deepseek-ai/cordis` 这类独立版本线的官方包）走「已装版本」裁决 ——
 * 与 `lib/compat.mjs` 的宿主门禁口径保持一致。
 */
function isKernelPeerName(name) {
	return name === "dsh" || name === "@deepseek-ai/dsh" || (typeof name === "string" && name.startsWith("@deepseek-ai/dsh-"));
}

const REASON_TEXT = {
	"invalid-args": "参数不完整（registry / 包名 / 版本缺一不可）。",
	"not-found": "registry 上没有这个版本的清单（可能已被下架或版本号不存在）。",
	timeout: "registry 请求超时。",
	network: "registry 请求失败（网络不可达或响应异常）。",
	"invalid-json": "registry 返回的不是合法 JSON。",
	mismatch: "registry 返回的清单与请求的包名/版本不一致（镜像缓存异常？）。"
};

/**
 * 更新目标裁决主入口。
 * @param {object} options
 * - `registryUrl`：registry 基址（如 `https://registry.npmjs.org`）。
 * - `packageName` / `version`：目标包与目标版本。
 * - `kernelVersion`：当前宿主内核版本（取不到传 null → 相关项降级为 warning，不硬拦）。
 * - `peersInstalled(name)`：查已装 peer 版本（返回版本字符串或 null）。
 * - `fetchImpl` / `timeoutMs`：可注入 fetch（离线测试用）与超时。
 * @returns `{ metadataKnown, engines, peerDependencies, refusals, warnings }`
 * refusal/warning 元素形如 `{ code, message }`；message 全中文、说清「哪个范围、实测是什么、会怎样」。
 */
export async function assessUpdateTarget({
	registryUrl,
	packageName,
	version,
	kernelVersion = null,
	peersInstalled = null,
	fetchImpl,
	timeoutMs = 8000
} = {}) {
	const manifest = await fetchVersionManifest({ registryUrl, packageName, version, fetchImpl, timeoutMs });
	if (manifest.ok !== true) {
		return {
			metadataKnown: false,
			engines: null,
			peerDependencies: null,
			refusals: [],
			// fail-open：取不到清单不拦更新，但必须让用户知道这次没校验成
			warnings: [{ code: "metadata-unavailable", message: `未能校验 ${packageName}@${version} 的版本要求：${REASON_TEXT[manifest.reason] ?? "registry 响应异常"}。本次按放行处理，安装后如遇异常请回滚或反馈。` }]
		};
	}
	const data = manifest.manifest;
	const refusals = [];
	const warnings = [];
	const engines = typeof data.engines === "object" && data.engines !== null && !Array.isArray(data.engines) ? data.engines : null;
	const peerDependencies = typeof data.peerDependencies === "object" && data.peerDependencies !== null && !Array.isArray(data.peerDependencies) ? data.peerDependencies : null;
	const peerMeta = typeof data.peerDependenciesMeta === "object" && data.peerDependenciesMeta !== null && !Array.isArray(data.peerDependenciesMeta) ? data.peerDependenciesMeta : null;
	const kernelText = typeof kernelVersion === "string" && kernelVersion.trim() !== "" ? kernelVersion.trim() : null;

	// ① engines.dsh：宿主内核硬要求
	const enginesDsh = engines?.dsh;
	if (enginesDsh !== void 0 && enginesDsh !== null && typeof enginesDsh !== "string") {
		refusals.push({ code: "requirements-unmet", message: `${packageName}@${version} 的 engines.dsh 不是字符串（${JSON.stringify(enginesDsh)}），清单异常，已阻止更新。` });
	} else if (typeof enginesDsh === "string") {
		if (kernelText === null) {
			warnings.push({ code: "kernel-unknown", message: `${packageName}@${version} 要求 engines.dsh ${enginesDsh}，但当前宿主内核版本未知，无法确认兼容性；已按放行处理。` });
		} else if (satisfiesRange(kernelText, enginesDsh) !== true) {
			refusals.push({ code: "requirements-unmet", message: `${packageName}@${version} 要求 engines.dsh ${enginesDsh}，当前宿主内核 ${kernelText} 不满足，已阻止更新。请先升级/降级宿主，或选择兼容版本。` });
		}
	}

	// ② peerDependencies：DSH 系 peer 对内核硬要求；第三方 peer 对「已装版本」裁决
	if (peerDependencies !== null) {
		for (const [peerName, peerRange] of Object.entries(peerDependencies)) {
			const optional = peerMeta?.[peerName]?.optional === true;
			const label = `${packageName}@${version} 的 peer ${peerName}`;
			if (peerRange !== null && typeof peerRange !== "string") {
				refusals.push({ code: "peer-range-invalid", message: `${label} 的版本范围不是字符串（${JSON.stringify(peerRange)}），清单异常，已阻止更新。` });
				continue;
			}
			if (isKernelPeerName(peerName)) {
				// 内核系 peer = 内核兼容性的一部分，与 engines.dsh 同级裁决
				if (typeof peerRange !== "string" || peerRange.trim() === "" || peerRange.trim() === "*" || peerRange.trim() === "x" || peerRange.trim() === "X") continue;
				if (kernelText === null) {
					warnings.push({ code: "kernel-unknown", message: `${label} 要求 ${peerRange}，但当前宿主内核版本未知，无法确认兼容性；已按放行处理。` });
					continue;
				}
				if (satisfiesRange(kernelText, peerRange) !== true) {
					refusals.push({ code: "peer-range-unmet", message: `${label} 要求 ${peerRange}，当前宿主内核 ${kernelText} 不满足，已阻止更新。` });
				}
				continue;
			}
			// 第三方 peer：对已装版本裁决（dshmarket classifyPeer 语义）
			const installedPeer = typeof peersInstalled === "function" ? peersInstalled(peerName) : null;
			const resolved = typeof installedPeer === "string" && installedPeer.trim() !== "" ? installedPeer.trim() : null;
			const verdict = classifyPeerRange(peerRange, resolved);
			const downgrade = optional === true;
			// blocking = 硬拦（refusal）；false = 只提示（warning）。optional peer 一律降级为提示。
			const emit = (code, message, blocking) => {
				if (downgrade) warnings.push({ code: "peer-optional", message: `${message}（该 peer 声明为 optional，仅提示不拦截。）` });
				else if (blocking === true) refusals.push({ code, message });
				else warnings.push({ code, message });
			};
			if (resolved === null && verdict !== "ok") {
				emit("peer-missing", `${label} 要求 ${peerRange}，但宿主里没有安装 ${peerName}；装上后可能不兼容，请一并安装/确认。`, false);
				continue;
			}
			if (verdict === "ok") continue;
			if (verdict === "below-min") emit("peer-below-min", `${label} 要求 ${peerRange}，当前已装 ${resolved} 低于要求的下界，更新后 ${peerName} 会不兼容。请先升级 ${peerName}，或选择兼容版本。`, true);
			else if (verdict === "above-max-explicit") emit("peer-above-max", `${label} 要求 ${peerRange}，当前已装 ${resolved} 超出其显式上界，更新后 ${peerName} 会不兼容。请先降级 ${peerName}，或等 ${packageName} 适配后更新。`, true);
			else if (verdict === "above-max-implicit") emit("peer-above-max", `${label} 要求 ${peerRange}，当前已装 ${resolved} 超出其隐式上界（${peerRange} 推导的天花板）。已按提示放行：${peerName} 的新版通常向后兼容，如遇异常请回滚。`, false);
			else emit("peer-range-unknown", `${label} 的版本范围 ${peerRange} 无法解析（或已装版本 ${resolved} 格式异常），已按提示放行。`, false);
		}
	}

	return { metadataKnown: true, engines, peerDependencies, refusals, warnings };
}

//#endregion
