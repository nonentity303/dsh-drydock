/**
 * lib/compat.mjs — 宿主兼容门禁（T2，1.1.1）：reviewed-hosts 复核表 + 三态结论 + 审计追加。
 *
 * 要解决的问题：drydock 在「没复核过的宿主」上执行安装/更新，等于把风险转嫁给用户
 * （插件可能声明了宿主不接受的 `engines.dsh` / DSH peer，宿主会拒绝加载甚至起不来）。
 * 门禁的口径是**只做证据门控，不做背书**：
 *
 *   1. `compat/reviewed-hosts.json` 是**人工维护的静态数据**（双维度：内核版本 × 桌面壳版本），
 *      代码只读、不生成、不联网；
 *   2. 三态语义（见 docs/兼容门禁-reviewed-hosts.md）：
 *      - install / update：未验证宿主或复核过期 → **refuse**（不跑 pnpm）；
 *      - repair / fix：同样情形 → **warn**（救援优先，不能把用户堵在门外）；
 *      - 目标包声明的 `engines.dsh` / `@deepseek-ai/dsh-*` peer 不满足 → **硬 refuse**
 *        （这是宿主自己的加载判定，不是偏好）；
 *      - `DSH_DRYDOCK_FORCE_HOST=1`（或调用方显式 force）→ 允许但记 warn + 审计。
 *   3. `satisfiesRange` **复刻**宿主 `@deepseek-ai/dsh-app-boot` 的
 *      `semver.satisfies(v, range, { includePrerelease: true })` 语义（含空/非法 range 一律不满足），
 *      因此这里自带一份极简 semver range 解析，不新增依赖。
 *
 * 边界：本模块**不**探测环境（宿主形态/版本由调用方注入）、**不**执行安装、**不**改 profile。
 * 唯一的写盘是 `recordGateAudit` 的 JSONL 追加（失败也吞掉，绝不能因为审计写不进去把安装搞挂）。
 *
 * 全部外部依赖可注入（`fsx` / `env` / `now`），因此 `test-compat.mjs` 能离线断言。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** reviewed-hosts 表的 schema 标识（表结构变更必须换版本号）。 */
export const REVIEWED_HOSTS_SCHEMA = "drydock-reviewed-hosts/1";
/** 门禁三态（顺序即严重度：pass < warn < refuse）。 */
export const GATE_VERDICTS = Object.freeze(["pass", "warn", "refuse"]);
/** 强制放行环境变量（每次强制都会写审计，不允许「静默绕过」）。 */
export const FORCE_ENV = "DSH_DRYDOCK_FORCE_HOST";

/** 表里允许的宿主形态（与 lib/host-profile.mjs 的 HOST_FORMS 同口径；unknown 不进表）。 */
const TABLE_FORMS = Object.freeze(["web", "desktop"]);
/** 审计文件名（机器级，不是 profile 级）：`<DSH_HOME>/.drydock/compat-audit.jsonl`。 */
const AUDIT_FILENAME = "compat-audit.jsonl";
/** 表里没写 defaultTtlDays 时的兜底有效期（天）。 */
const DEFAULT_TTL_DAYS = 30;
/**
 * 复核表「即将到期」的预警阈值（天）。
 *
 * 背景：门禁是 30 天过期即失效的，过期后 install/update 会对所有宿主默认拒绝。
 * 如果只在过期当天才提示，用户会撞上"昨天还能装、今天装不了"的断崖。
 * 因此提前 14 天在 doctor 输出里预警，留出一轮复核（隔离引擎重跑 + 续期提交）的时间。
 */
export const REVIEW_WARNING_DAYS = 14;
/** 工具名兜底（读不到自身 package.json 时也用这个，不编版本号）。 */
const TOOL_NAME = "dsh-drydock";

const NUMERIC = /^\d+$/;
const PRE_IDENT = /^[0-9A-Za-z-]+$/;
/** 与 semver 对齐：includePrerelease 时下界补 `-0`，上界恒为 `-0`。 */
const ZERO_PRE = Object.freeze(["0"]);

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** 读文本前先去 BOM（与 lib/envprobe.mjs 的 stripBom 同口径）。 */
function stripBom(text) {
	const value = String(text ?? "");
	return value.charCodeAt(0) === 0xfeff ? value.slice(1) : value;
}

/** 归一化 fs 依赖：注入的对象只提供用到的几个函数即可。 */
function resolveFsx(fsx) {
	const bind = (name, fallback) => (isPlainObject(fsx) && typeof fsx[name] === "function" ? fsx[name].bind(fsx) : fallback);
	return {
		existsSync: bind("existsSync", existsSync),
		readFileSync: bind("readFileSync", readFileSync),
		appendFileSync: bind("appendFileSync", appendFileSync),
		mkdirSync: bind("mkdirSync", mkdirSync)
	};
}

/** `<DSH_HOME>` 的解析口径与宿主一致：`DSH_HOME`（非空）> `~/.dsh`。 */
function resolveHome({ dshHome = null, env = process.env } = {}) {
	if (typeof dshHome === "string" && dshHome.trim() !== "") return dshHome.trim();
	const raw = typeof env?.DSH_HOME === "string" ? env.DSH_HOME.trim() : "";
	return raw !== "" ? raw : join(homedir(), ".dsh");
}

/** 默认表路径：包内 `compat/reviewed-hosts.json`（相对本模块，实测不依赖 cwd）。 */
function defaultTableFile() {
	try {
		return fileURLToPath(new URL("../compat/reviewed-hosts.json", import.meta.url));
	} catch {
		return join(process.cwd(), "compat", "reviewed-hosts.json");
	}
}

/** 把任意时间输入（ISO 字符串 / Date / 毫秒数）解析成 Date；不可解析返回 null。 */
function toDate(value) {
	if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
	if (typeof value === "number" && Number.isFinite(value)) return new Date(value);
	if (typeof value === "string" && value.trim() !== "") {
		const stamp = Date.parse(value.trim());
		return Number.isFinite(stamp) ? new Date(stamp) : null;
	}
	return null;
}

//#region 版本解析与比较（复刻 semver 的优先级规则）

/**
 * 解析一个精确版本（不是 range）。非法返回 null（不抛）。
 * @param {string} version - 例如 `0.2.2-rc.5`、`0.3.0-0`、`1.2.3+build.7`
 * @returns {{core: number[], pre: string[]|null}|null}
 */
export function parseVersion(version) {
	if (typeof version !== "string") return null;
	let text = version.trim();
	if (text === "") return null;
	text = text.replace(/^[v=]+/, "").trim();
	if (text === "") return null;
	const plus = text.indexOf("+");
	if (plus >= 0) text = text.slice(0, plus);
	const dash = text.indexOf("-");
	const coreText = dash >= 0 ? text.slice(0, dash) : text;
	let pre = null;
	if (dash >= 0) {
		const preText = text.slice(dash + 1);
		if (preText === "") return null;
		const parts = preText.split(".");
		for (const part of parts) {
			if (part === "" || PRE_IDENT.test(part) === false) return null;
			// semver：数字标识符不允许前导零（`-0` 合法，`-01` 不合法）
			if (NUMERIC.test(part) && part.length > 1 && part.startsWith("0")) return null;
		}
		pre = parts;
	}
	const parts = coreText.split(".");
	if (parts.length !== 3) return null;
	const core = [];
	for (const part of parts) {
		if (NUMERIC.test(part) === false) return null;
		if (part.length > 1 && part.startsWith("0")) return null;
		core.push(Number(part));
	}
	return { core, pre };
}

/** 版本比较（返回 1 / 0 / -1）：核心段数值比，预发布按 semver 的「数字 < 字母、少段 < 多段」。 */
function compareParsed(a, b) {
	for (let i = 0; i < 3; i += 1) {
		if (a.core[i] !== b.core[i]) return a.core[i] > b.core[i] ? 1 : -1;
	}
	if (a.pre === null && b.pre === null) return 0;
	if (a.pre === null) return 1; // 正式版 > 预发布
	if (b.pre === null) return -1;
	const length = Math.max(a.pre.length, b.pre.length);
	for (let i = 0; i < length; i += 1) {
		const x = a.pre[i];
		const y = b.pre[i];
		if (x === void 0) return -1;
		if (y === void 0) return 1;
		if (x === y) continue;
		const nx = NUMERIC.test(x);
		const ny = NUMERIC.test(y);
		if (nx && ny) return Number(x) > Number(y) ? 1 : -1;
		if (nx) return -1; // 数字段 < 字母段
		if (ny) return 1;
		return x > y ? 1 : -1;
	}
	return 0;
}

/**
 * 解析 range 里的「部分版本」：`1`、`1.2`、`1.2.3`、`1.2.x`、`*`、`1.2.3-rc.1`。
 * 返回 `{ M, m, p, pre }`，缺省/通配的段是 null；非法返回 null（不抛）。
 */
function parsePartial(text) {
	let raw = String(text ?? "").trim();
	if (raw === "") return null;
	raw = raw.replace(/^[v=]+/, "");
	if (raw === "") return null;
	const plus = raw.indexOf("+");
	if (plus >= 0) raw = raw.slice(0, plus);
	const dash = raw.indexOf("-");
	const coreText = dash >= 0 ? raw.slice(0, dash) : raw;
	let pre = null;
	if (dash >= 0) {
		const preText = raw.slice(dash + 1);
		if (preText === "") return null;
		const parts = preText.split(".");
		for (const part of parts) {
			if (part === "" || PRE_IDENT.test(part) === false) return null;
			if (NUMERIC.test(part) && part.length > 1 && part.startsWith("0")) return null;
		}
		pre = parts;
	}
	const parts = coreText.split(".");
	if (parts.length === 0 || parts.length > 3) return null;
	const nums = [];
	for (const part of parts) {
		if (part === "") return null;
		if (/^[xX*]$/.test(part)) {
			nums.push(null);
			continue;
		}
		if (NUMERIC.test(part) === false) return null;
		if (part.length > 1 && part.startsWith("0")) return null;
		if (nums.includes(null)) return null; // 通配后不允许再出现数字段
		nums.push(Number(part));
	}
	while (nums.length < 3) nums.push(null);
	return { M: nums[0], m: nums[1], p: nums[2], pre };
}

/** 造一个比较器用的版本对象。 */
function makeVersion(core, pre = null) {
	return { core, pre };
}

/** 下界：includePrerelease 时补 `-0`（与 semver 的 `z` 变量一致）。 */
function lowerOf(M, m, p, includePrerelease) {
	return makeVersion([M, m, p], includePrerelease ? [...ZERO_PRE] : null);
}

/** 上界：恒带 `-0`（这样 `0.3.0-0` / `0.3.0` 都落在上界之外）。 */
function upperOf(M, m, p) {
	return makeVersion([M, m, p], [...ZERO_PRE]);
}

/** 连字符区间：`A - B`（semver 只把整段都是该形态的 range 当区间）。 */
function expandHyphen(from, to, includePrerelease) {
	const comparators = [];
	if (from.M !== null) {
		if (from.m === null) comparators.push({ op: ">=", version: lowerOf(from.M, 0, 0, includePrerelease) });
		else if (from.p === null) comparators.push({ op: ">=", version: lowerOf(from.M, from.m, 0, includePrerelease) });
		else if (from.pre !== null) comparators.push({ op: ">=", version: makeVersion([from.M, from.m, from.p], [...from.pre]) });
		else comparators.push({ op: ">=", version: lowerOf(from.M, from.m, from.p, includePrerelease) });
	}
	if (to.M !== null) {
		if (to.m === null) comparators.push({ op: "<", version: upperOf(to.M + 1, 0, 0) });
		else if (to.p === null) comparators.push({ op: "<", version: upperOf(to.M, to.m + 1, 0) });
		else if (to.pre !== null) comparators.push({ op: "<=", version: makeVersion([to.M, to.m, to.p], [...to.pre]) });
		else if (includePrerelease) comparators.push({ op: "<", version: upperOf(to.M, to.m, to.p + 1) });
		else comparators.push({ op: "<=", version: makeVersion([to.M, to.m, to.p]) });
	}
	return { never: false, comparators };
}

/**
 * 展开单个比较器 token（`^1.2.3` / `~1.2` / `>=1.2.3-rc.2` / `1.2.x` / `*` …）。
 * 返回 `{ never, comparators }`；语法不认识返回 null（调用方据此判 false，绝不猜）。
 */
function expandToken(token, includePrerelease) {
	let text = String(token ?? "").trim();
	if (text === "") return null;
	let op = "";
	for (const candidate of [">=", "<=", "~>", ">", "<", "=", "^", "~"]) {
		if (text.startsWith(candidate)) {
			op = candidate;
			text = text.slice(candidate.length).trim();
			break;
		}
	}
	if (op === "~>") op = "~";
	if (text === "") return null;
	const partial = parsePartial(text);
	if (partial === null) return null;
	const { M, m, p, pre } = partial;
	if (M === null) {
		// 全域通配：`>*` / `<*` 在 semver 里恒不满足，其余形式是「任意版本」
		if (op === ">" || op === "<") return { never: true, comparators: [] };
		return { never: false, comparators: [] };
	}
	const hasWildcard = m === null || p === null;

	if (op === "" || op === "=") {
		if (hasWildcard === false) {
			return { never: false, comparators: [{ op: "=", version: makeVersion([M, m, p], pre === null ? null : [...pre]) }] };
		}
		// X-range（`1.2` / `1.2.x`）：pre 被忽略（semver 用 -0 覆盖），与 includePrerelease 对齐
		if (m === null) {
			return { never: false, comparators: [{ op: ">=", version: lowerOf(M, 0, 0, includePrerelease) }, { op: "<", version: upperOf(M + 1, 0, 0) }] };
		}
		return { never: false, comparators: [{ op: ">=", version: lowerOf(M, m, 0, includePrerelease) }, { op: "<", version: upperOf(M, m + 1, 0) }] };
	}

	if (op === "^") {
		if (m === null) {
			return { never: false, comparators: [{ op: ">=", version: lowerOf(M, 0, 0, includePrerelease) }, { op: "<", version: upperOf(M + 1, 0, 0) }] };
		}
		if (p === null) {
			if (M === 0) return { never: false, comparators: [{ op: ">=", version: lowerOf(0, m, 0, includePrerelease) }, { op: "<", version: upperOf(0, m + 1, 0) }] };
			return { never: false, comparators: [{ op: ">=", version: lowerOf(M, m, 0, includePrerelease) }, { op: "<", version: upperOf(M + 1, 0, 0) }] };
		}
		// 完整版本：`^1.2.3` → `>=1.2.3 <2.0.0-0`（**不补 -0**：semver 只在 X-range 分支补 -0，
		// 所以 includePrerelease 下 `0.2.2-rc.5` 不满足 `^0.2.2` —— 与宿主实测一致）
		const lower = makeVersion([M, m, p], pre === null ? null : [...pre]);
		let upper;
		if (M !== 0) upper = upperOf(M + 1, 0, 0);
		else if (m !== 0) upper = upperOf(0, m + 1, 0);
		else upper = upperOf(0, 0, p + 1);
		return { never: false, comparators: [{ op: ">=", version: lower }, { op: "<", version: upper }] };
	}

	if (op === "~") {
		if (m === null) {
			return { never: false, comparators: [{ op: ">=", version: lowerOf(M, 0, 0, includePrerelease) }, { op: "<", version: upperOf(M + 1, 0, 0) }] };
		}
		if (p === null) {
			return { never: false, comparators: [{ op: ">=", version: lowerOf(M, m, 0, includePrerelease) }, { op: "<", version: upperOf(M, m + 1, 0) }] };
		}
		const lower = makeVersion([M, m, p], pre === null ? null : [...pre]);
		return { never: false, comparators: [{ op: ">=", version: lower }, { op: "<", version: upperOf(M, m + 1, 0) }] };
	}

	// 关系运算符 + 通配（`>1.2` / `<=1.2` / `<1.x` …）：按 semver 的 replaceXRange 规则换算
	if (hasWildcard) {
		let MM = M;
		let mm = m === null ? 0 : m;
		let pp = 0;
		let nextOp = op;
		if (op === ">") {
			nextOp = ">=";
			if (m === null) {
				MM = M + 1;
				mm = 0;
				pp = 0;
			} else {
				mm = m + 1;
				pp = 0;
			}
		} else if (op === "<=") {
			nextOp = "<";
			if (m === null) MM = M + 1;
			else mm = m + 1;
			pp = 0;
		}
		const withZero = nextOp === "<" || includePrerelease;
		return { never: false, comparators: [{ op: nextOp, version: makeVersion([MM, mm, pp], withZero ? [...ZERO_PRE] : null) }] };
	}

	// 关系运算符 + 完整版本：原样比较
	return { never: false, comparators: [{ op, version: makeVersion([M, m, p], pre === null ? null : [...pre]) }] };
}

/** 展开一个比较器集合（`||` 之间的一段）。语法不认识返回 null。 */
function expandSet(text, includePrerelease) {
	const trimmed = String(text ?? "").trim();
	if (trimmed === "") return null;
	const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(trimmed);
	if (hyphen !== null) {
		const from = parsePartial(hyphen[1]);
		const to = parsePartial(hyphen[2]);
		if (from === null || to === null) return null;
		return expandHyphen(from, to, includePrerelease);
	}
	const rawTokens = trimmed.split(/\s+/).filter((token) => token !== "");
	if (rawTokens.length === 0) return null;
	// semver 容忍运算符与版本之间的空白（`>= 0.1.7`）：把「裸运算符 + 下一个词」拼回去
	const tokens = [];
	for (let index = 0; index < rawTokens.length; index += 1) {
		const token = rawTokens[index];
		if (/^(>=|<=|>|<|=|\^|~|~>)$/.test(token) && index + 1 < rawTokens.length) {
			tokens.push(token + rawTokens[index + 1]);
			index += 1;
			continue;
		}
		tokens.push(token);
	}
	const comparators = [];
	for (const token of tokens) {
		const expanded = expandToken(token, includePrerelease);
		if (expanded === null) return null;
		if (expanded.never === true) return { never: true, comparators: [] };
		comparators.push(...expanded.comparators);
	}
	return { never: false, comparators };
}

/** 单个比较器判定。 */
function satisfiesComparator(version, comparator) {
	const cmp = compareParsed(version, comparator.version);
	if (comparator.op === ">=") return cmp >= 0;
	if (comparator.op === ">") return cmp > 0;
	if (comparator.op === "<=") return cmp <= 0;
	if (comparator.op === "<") return cmp < 0;
	return cmp === 0;
}

/**
 * 复刻宿主判定：`semver.satisfies(version, range, { includePrerelease: true })`。
 * 空 range / 非法 range / 非法版本一律 false（**不抛**）——宿主侧的 `satisfies` 也把空串当不满足。
 * @param {string} version
 * @param {string} range
 * @returns {boolean}
 */
export function satisfiesRange(version, range) {
	const parsed = parseVersion(version);
	if (parsed === null) return false;
	if (typeof range !== "string") return false;
	const text = range.trim();
	if (text === "") return false;
	const sets = text.split("||").map((set) => set.trim()).filter((set) => set !== "");
	if (sets.length === 0) return false;
	const expandedSets = [];
	for (const set of sets) {
		const expanded = expandSet(set, true);
		// 任一段语法不认识 → 整个 range 视为非法（宿主侧会抛错，这里按「不满足」处理，绝不猜）
		if (expanded === null) return false;
		expandedSets.push(expanded);
	}
	for (const expanded of expandedSets) {
		if (expanded.never === true) continue;
		if (expanded.comparators.length === 0) return true; // 该段是「任意版本」
		if (expanded.comparators.every((comparator) => satisfiesComparator(parsed, comparator))) return true;
	}
	return false;
}

//#endregion
//#region reviewed-hosts 表

/**
 * 读 reviewed-hosts 表（人工维护的静态数据；只读、不联网、不生成）。
 * @param {{file?: string, fsx?: object, now?: Date|Function}} [options]
 * @returns {{ok: boolean, table: object, issues: Array<{code: string, message: string, index?: number}>, file: string}}
 */
export function loadReviewedHosts({ file, fsx, now = () => new Date() } = {}) {
	const f = resolveFsx(fsx);
	const target = typeof file === "string" && file.trim() !== "" ? file.trim() : defaultTableFile();
	const emptyTable = { schema: REVIEWED_HOSTS_SCHEMA, updatedAt: null, defaultTtlDays: DEFAULT_TTL_DAYS, hosts: [] };
	const issues = [];
	const fail = (code, message) => ({ ok: false, table: { ...emptyTable, hosts: [] }, issues: [...issues, { code, message }], file: target });

	let text;
	try {
		if (f.existsSync(target) !== true) {
			issues.push({ code: "table-missing", message: `reviewed-hosts 复核表不存在：${target}（缺表 = 没有任何宿主被复核过，install/update 会被门禁拒绝；请检查包里是否带了 compat/reviewed-hosts.json）。` });
			return fail(issues[issues.length - 1].code, issues[issues.length - 1].message);
		}
		text = String(f.readFileSync(target, "utf8"));
	} catch (error) {
		const message = `reviewed-hosts 复核表读不动：${target}（${error instanceof Error ? error.message : String(error)}）。`;
		return fail("table-unreadable", message);
	}

	let parsed;
	try {
		parsed = JSON.parse(stripBom(text));
	} catch (error) {
		return fail("table-invalid-json", `reviewed-hosts 复核表不是合法 JSON：${target}（${error instanceof Error ? error.message : String(error)}）。`);
	}
	if (isPlainObject(parsed) === false) return fail("table-invalid-shape", `reviewed-hosts 复核表的顶层必须是对象，实测是 ${Array.isArray(parsed) ? "数组" : typeof parsed}。`);

	const schema = parsed.schema === REVIEWED_HOSTS_SCHEMA ? REVIEWED_HOSTS_SCHEMA : null;
	if (schema === null) {
		issues.push({ code: "table-schema-mismatch", message: `reviewed-hosts 表的 schema 应为 ${REVIEWED_HOSTS_SCHEMA}，实测 ${JSON.stringify(parsed.schema)}；字段口径可能不兼容，请核对后升级表版本。` });
	}
	if (Array.isArray(parsed.hosts) === false) {
		return fail("table-hosts-invalid", `reviewed-hosts 表的 hosts 必须是数组，实测是 ${typeof parsed.hosts}。`);
	}

	const rawTtl = Number(parsed.defaultTtlDays);
	const defaultTtlDays = Number.isFinite(rawTtl) && rawTtl > 0 ? rawTtl : DEFAULT_TTL_DAYS;
	if (defaultTtlDays !== rawTtl) {
		issues.push({ code: "table-ttl-invalid", message: `defaultTtlDays 应为正数（天），实测 ${JSON.stringify(parsed.defaultTtlDays)}；已按 ${DEFAULT_TTL_DAYS} 天处理。` });
	}

	const hosts = [];
	for (let index = 0; index < parsed.hosts.length; index += 1) {
		const raw = parsed.hosts[index];
		const push = (code, message) => issues.push({ code, message, index });
		if (isPlainObject(raw) === false) {
			push("host-invalid", `hosts[${index}] 不是对象，已跳过。`);
			continue;
		}
		const id = typeof raw.id === "string" ? raw.id.trim() : "";
		if (id === "") {
			push("host-id-missing", `hosts[${index}] 缺少非空字符串 id，已跳过。`);
			continue;
		}
		if (TABLE_FORMS.includes(raw.form) === false) {
			push("host-form-invalid", `规则「${id}」的 form=${JSON.stringify(raw.form)} 不在 ${TABLE_FORMS.join(" / ")} 内，已跳过。`);
			continue;
		}
		if (typeof raw.kernelRange !== "string" || raw.kernelRange.trim() === "") {
			push("host-kernel-range-missing", `规则「${id}」缺少 kernelRange（内核范围是必填维度），已跳过。`);
			continue;
		}
		if (raw.shellRange !== void 0 && raw.shellRange !== null && typeof raw.shellRange !== "string") {
			push("host-shell-range-invalid", `规则「${id}」的 shellRange 只能是字符串或 null，实测 ${JSON.stringify(raw.shellRange)}，已跳过。`);
			continue;
		}
		const reviewedAt = toDate(raw.reviewedAt);
		const expiresAtRaw = toDate(raw.expiresAt);
		if (reviewedAt === null) push("host-reviewed-at-invalid", `规则「${id}」的 reviewedAt=${JSON.stringify(raw.reviewedAt)} 不是可解析时间（复核记录必须写清复核时间）。`);
		if (expiresAtRaw === null && raw.expiresAt !== void 0 && raw.expiresAt !== null) {
			push("host-expires-at-invalid", `规则「${id}」的 expiresAt=${JSON.stringify(raw.expiresAt)} 不是可解析时间。`);
		}
		if (reviewedAt !== null && expiresAtRaw !== null && expiresAtRaw.getTime() < reviewedAt.getTime()) {
			push("host-expiry-before-review", `规则「${id}」的 expiresAt（${expiresAtRaw.toISOString()}）早于 reviewedAt（${reviewedAt.toISOString()}），表数据写错了（这条规则会被当作已过期）。`);
		}
		const expiresAt = expiresAtRaw ?? (reviewedAt === null ? null : new Date(reviewedAt.getTime() + defaultTtlDays * 24 * 60 * 60 * 1000));
		hosts.push({
			id,
			form: raw.form,
			kernelRange: raw.kernelRange.trim(),
			shellRange: typeof raw.shellRange === "string" ? raw.shellRange.trim() : null,
			reviewedAt: reviewedAt === null ? null : reviewedAt.toISOString(),
			expiresAt: expiresAt === null ? null : expiresAt.toISOString(),
			notes: typeof raw.notes === "string" && raw.notes.trim() !== "" ? raw.notes.trim() : null
		});
	}

	const table = {
		schema: REVIEWED_HOSTS_SCHEMA,
		updatedAt: toDate(parsed.updatedAt) === null ? null : toDate(parsed.updatedAt).toISOString(),
		defaultTtlDays,
		hosts
	};
	if (Array.isArray(parsed.hosts) && hosts.length === 0 && parsed.hosts.length > 0) {
		issues.push({ code: "table-no-usable-host", message: `reviewed-hosts 表的 ${parsed.hosts.length} 条规则没有一条可用（全部被跳过），等于没有任何宿主被复核过。` });
	}
	return { ok: issues.length === 0, table, issues, file: target };
}

/**
 * 复核有效期体检（只读；**不**进 `loadReviewedHosts().issues`，因此不会把 `ok` 变 false、
 * 也不会改变任何门禁判定 —— 门禁只在真的过期时按 `review-expired` 拒绝）。
 *
 * 用途：doctor 的"门禁段"提前 14 天预警续期；发布前自检也能调它回答"这张表还能撑几天"。
 * @param rule - reviewed-hosts 表里的一条规则（可用字段 reviewedAt / expiresAt）。
 * @param now - 判定基准时间（可注入，便于单测）。
 * @returns {{ state: "ok"|"warning"|"expired"|"unknown", daysLeft: number|null, reviewedAt: string|null, expiresAt: string|null, message: string }}
 */
export function reviewExpiry(rule, now = new Date()) {
	const reviewed = toDate(rule?.reviewedAt);
	const expires = toDate(rule?.expiresAt);
	const nowDate = toDate(now) ?? new Date();
	const id = typeof rule?.id === "string" && rule.id !== "" ? rule.id : "（未命名规则）";
	if (expires === null) {
		return {
			state: "unknown",
			daysLeft: null,
			reviewedAt: reviewed === null ? null : reviewed.toISOString(),
			expiresAt: null,
			message: `复核规则「${id}」没有可解析的 expiresAt，无法判断是否过期（表数据不完整）。`
		};
	}
	const daysLeft = Math.floor((expires.getTime() - nowDate.getTime()) / 86400000);
	const base = {
		daysLeft,
		reviewedAt: reviewed === null ? null : reviewed.toISOString(),
		expiresAt: expires.toISOString()
	};
	if (expires.getTime() <= nowDate.getTime()) {
		return {
			...base,
			state: "expired",
			message: `复核规则「${id}」已于 ${base.expiresAt} 过期（${Math.abs(daysLeft)} 天前）：install/update 会拒绝所有未强制放行的宿主动作，请立即重跑隔离验证并续期（见 docs/兼容门禁-reviewed-hosts.md）。`
		};
	}
	if (daysLeft < REVIEW_WARNING_DAYS) {
		return {
			...base,
			state: "warning",
			message: `复核规则「${id}」将在 ${daysLeft} 天后（${base.expiresAt}）到期（预警阈值 ${REVIEW_WARNING_DAYS} 天）：请在本周内重跑隔离验证并续期，避免过期后 install/update 被默认拒绝。`
		};
	}
	return {
		...base,
		state: "ok",
		message: `复核规则「${id}」有效期至 ${base.expiresAt}（还剩 ${daysLeft} 天）。`
	};
}

//#endregion
//#region 门禁判定

/** 把调用方给的 host 归一化（形态/内核/壳三个维度，缺字段不影响整体可用）。 */
function normalizeHost(raw) {
	if (isPlainObject(raw) === false) return { form: "unknown", kernelVersion: null, shellVersion: null, shellGiven: false, source: null };
	const form = raw.form === "web" || raw.form === "desktop" ? raw.form : "unknown";
	const kernelVersion = typeof raw?.kernel?.version === "string" && raw.kernel.version.trim() !== "" ? raw.kernel.version.trim() : null;
	const shellGiven = isPlainObject(raw.shell);
	const shellVersion = shellGiven && typeof raw.shell.version === "string" && raw.shell.version.trim() !== "" ? raw.shell.version.trim() : null;
	return { form, kernelVersion, shellVersion, shellGiven, source: typeof raw.source === "string" ? raw.source : null };
}

/** 把调用方给的 target 归一化：`engines`/`peerDependencies` 都为 null 表示「取不到清单」。 */
function normalizeTarget(raw) {
	if (isPlainObject(raw) === false) return null;
	const engines = isPlainObject(raw.engines) ? raw.engines : null;
	const peers = isPlainObject(raw.peerDependencies) ? raw.peerDependencies : null;
	return {
		name: typeof raw.name === "string" && raw.name.trim() !== "" ? raw.name.trim() : null,
		version: typeof raw.version === "string" && raw.version.trim() !== "" ? raw.version.trim() : null,
		engines,
		peerDependencies: peers,
		metadataKnown: engines !== null || peers !== null
	};
}

/** 与宿主 `unmetRequirements` 对齐：`engines.dsh` 单独裁决；否则只看 DSH 相关 peer。 */
function unmetRequirementsOf(target, kernelVersion) {
	const unmet = [];
	if (target === null || target.metadataKnown === false) return unmet;
	if (target.engines !== null && Object.hasOwn(target.engines, "dsh")) {
		const range = target.engines.dsh;
		if (typeof range !== "string") {
			unmet.push({ code: "requirements-unmet", message: `目标包 ${labelOf(target)} 的 engines.dsh 不是字符串（实测 ${JSON.stringify(range)}），宿主会拒绝加载该插件。` });
			return unmet;
		}
		if (satisfiesRange(kernelVersion, range) === false) {
			unmet.push({
				code: "requirements-unmet",
				message: `目标包 ${labelOf(target)} 声明 engines.dsh = ${JSON.stringify(range)}，本机宿主内核 ${kernelVersion ?? "未知"} 不满足该范围 → 宿主加载时会拒绝该插件（报 Plugin incompatible 并拒绝加载）。`
			});
		}
		return unmet;
	}
	if (target.peerDependencies === null) return unmet;
	for (const [name, range] of Object.entries(target.peerDependencies)) {
		if (name !== "@deepseek-ai/dsh" && name.startsWith("@deepseek-ai/dsh-") === false) continue;
		if (typeof range !== "string") {
			unmet.push({ code: "requirements-unmet", message: `目标包 ${labelOf(target)} 的 peerDependencies[${JSON.stringify(name)}] 不是字符串（实测 ${JSON.stringify(range)}），宿主会拒绝加载该插件。` });
			continue;
		}
		const effective = range === "workspace:^" || range === "workspace:~" || range === "workspace:*" ? kernelVersion : range;
		if (satisfiesRange(kernelVersion, effective) === false) {
			unmet.push({
				code: "requirements-unmet",
				message: `目标包 ${labelOf(target)} 要求 peer ${name} ${JSON.stringify(range)}（按宿主内核 ${kernelVersion ?? "未知"} 判定），不满足 → 宿主加载时会拒绝该插件。`
			});
		}
	}
	return unmet;
}

/** 已满足范围的 DSH peer 里，哪些在本机找不到（只做 warn，绝不因此拦截）。 */
function missingDshPeersOf(target, kernelVersion, peerInstalled) {
	if (target === null || target.metadataKnown === false || target.peerDependencies === null) return [];
	if (typeof peerInstalled !== "function") return [];
	const missing = [];
	for (const [name, range] of Object.entries(target.peerDependencies)) {
		if (name !== "@deepseek-ai/dsh" && name.startsWith("@deepseek-ai/dsh-") === false) continue;
		if (typeof range !== "string") continue;
		const effective = range === "workspace:^" || range === "workspace:~" || range === "workspace:*" ? kernelVersion : range;
		if (satisfiesRange(kernelVersion, effective) === false) continue;
		let installed = true;
		try {
			installed = peerInstalled(name) !== false;
		} catch {
			installed = true;
		}
		if (installed === false) missing.push({ name, range });
	}
	return missing;
}

function labelOf(target) {
	if (target === null) return "未知包";
	if (target.name === null && target.version === null) return "未知包";
	return `${target.name ?? "未知包"}${target.version === null ? "" : `@${target.version}`}`;
}

function normalizeMode(mode) {
	if (mode === "update" || mode === "install") return mode;
	if (mode === "repair" || mode === "fix") return "repair";
	return "install";
}

/** 强制开关：只认明确的真值写法（`1/true/yes/on`），避免 `0` 之类被误读。 */
function forceFromEnv(env) {
	const raw = typeof env?.[FORCE_ENV] === "string" ? env[FORCE_ENV].trim().toLowerCase() : "";
	return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

/** 读本工具版本（只用于审计留痕；读不到就 null，不编版本号）。 */
function toolOf(tool) {
	if (isPlainObject(tool) && typeof tool.name === "string") {
		return { name: tool.name, version: typeof tool.version === "string" ? tool.version : null };
	}
	if (isPlainObject(tool) && typeof tool.version === "string") return { name: TOOL_NAME, version: tool.version };
	try {
		const manifest = JSON.parse(stripBom(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")));
		return { name: typeof manifest?.name === "string" ? manifest.name : TOOL_NAME, version: typeof manifest?.version === "string" ? manifest.version : null };
	} catch {
		return { name: TOOL_NAME, version: null };
	}
}

/**
 * 宿主兼容门禁判定（纯函数：不装、不写盘；审计只产出条目，由调用方交给 recordGateAudit）。
 *
 * 三态语义：
 *   - 命中未过期规则 → pass；
 *   - install / update：未验证宿主 / 复核过期 / 取不到宿主版本 → refuse；repair / fix → warn；
 *   - `engines.dsh` / DSH peer 不满足 → 一律 refuse（宿主自己的加载事实）；
 *   - force 且本应 refuse → allowed=true、verdict=warn、forced=true、audit.shouldRecord=true。
 *
 * @param {object} options - `{ host, target, mode, table, now, force, peerInstalled, env, tool }`
 * @returns {object} 见 docs/兼容门禁-reviewed-hosts.md 的字段表
 */
export function evaluateHostGate(options = {}) {
	const opts = isPlainObject(options) ? options : {};
	const nowDate = toDate(typeof opts.now === "function" ? opts.now() : opts.now) ?? new Date();
	const env = isPlainObject(opts.env) ? opts.env : process.env;
	const mode = normalizeMode(opts.mode);
	const strict = mode === "install" || mode === "update";
	const host = normalizeHost(opts.host);
	const target = normalizeTarget(opts.target);
	const table = isPlainObject(opts.table) ? opts.table : loadReviewedHosts({ fsx: opts.fsx, now: nowDate }).table;
	const envForce = forceFromEnv(env);
	const force = opts.force === void 0 ? envForce : opts.force === true;
	const rules = Array.isArray(table?.hosts) ? table.hosts : [];
	const kernelParsed = parseVersion(host.kernelVersion);

	/** @type {Array<{code: string, severity: "info"|"warn"|"refuse", message: string}>} */
	const reasons = [];
	let primaryCode = "gate-pass";
	let ruleId = null;
	let matchedRule = null;
	let expiredRule = null;

	// ① 宿主维度：内核版本可判定 + 命中未过期规则
	if (kernelParsed === null) {
		reasons.push({
			code: "host-version-unavailable",
			severity: strict ? "refuse" : "warn",
			message: `取不到宿主内核版本（${host.kernelVersion === null ? "未提供版本" : `原始值 ${JSON.stringify(host.kernelVersion)} 不是合法 semver`}，来源 ${host.source ?? "未记录"}），无法判断该宿主是否在复核表内；按「未验证宿主」处理。`
		});
		primaryCode = "unreviewed-host";
	} else if (host.form === "unknown") {
		reasons.push({
			code: "unreviewed-host",
			severity: strict ? "refuse" : "warn",
			message: `宿主形态未判定（unknown，内核 ${host.kernelVersion}）：复核表只覆盖 web / desktop 两种形态，unknown 不给任何桌面/web 规则放行（社区客户端等只读形态也走这条）。`
		});
		primaryCode = "unreviewed-host";
	} else {
		for (const rule of rules) {
			if (rule.form !== host.form) continue;
			if (satisfiesRange(host.kernelVersion, rule.kernelRange) === false) continue;
			if (rule.shellRange === null) {
				// shellRange=null 表示「该规则不适用于桌面壳」（只对 web 形态成立）
				if (host.form !== "web") continue;
			} else if (rule.shellRange !== "*") {
				if (host.shellVersion === null || satisfiesRange(host.shellVersion, rule.shellRange) === false) continue;
			}
			const expiresAt = rule.expiresAt === null ? null : Date.parse(rule.expiresAt);
			const isExpired = expiresAt !== null && Number.isFinite(expiresAt) && expiresAt <= nowDate.getTime();
			if (isExpired) {
				if (expiredRule === null) expiredRule = rule;
			} else if (matchedRule === null) {
				matchedRule = rule;
			}
		}
		if (matchedRule !== null) {
			ruleId = matchedRule.id;
			primaryCode = "gate-pass";
			reasons.push({
				code: "rule-matched",
				severity: "info",
				message: `宿主已复核：规则「${ruleId}」覆盖 ${matchedRule.form} 形态、内核 ${matchedRule.kernelRange}${matchedRule.shellRange === null ? "、桌面壳维度不适用" : `、桌面壳 ${matchedRule.shellRange}`}，有效期至 ${matchedRule.expiresAt ?? "未写"}。`
			});
		} else if (expiredRule !== null) {
			ruleId = expiredRule.id;
			primaryCode = "review-expired";
			reasons.push({
				code: "review-expired",
				severity: strict ? "refuse" : "warn",
				message: `宿主复核已过期：规则「${ruleId}」复核于 ${expiredRule.reviewedAt ?? "未写"}，于 ${expiredRule.expiresAt ?? "未写"} 到期（默认 ${table?.defaultTtlDays ?? DEFAULT_TTL_DAYS} 天有效期，过期即失效，不永久背书）。请重新实测该宿主后更新 compat/reviewed-hosts.json 的 reviewedAt / expiresAt。`
			});
		} else {
			primaryCode = "unreviewed-host";
			reasons.push({
				code: "unreviewed-host",
				severity: strict ? "refuse" : "warn",
				message: `未验证宿主：${host.form} 形态 / 内核 ${host.kernelVersion} 不在 reviewed-hosts 复核表内（表内 ${rules.length} 条规则均未覆盖）。`
			});
		}
	}

	// ② 目标包维度：engines.dsh / DSH peer（宿主自己的加载判定，硬事实）
	// 宿主内核版本读不到时不做 requirements 判定（拿 null 去比范围只会得出误导性的「不满足」，
	// 结论已由 ① 的 host-version-unavailable 给出）。
	const unmet = kernelParsed === null ? [] : unmetRequirementsOf(target, host.kernelVersion);
	for (const item of unmet) {
		reasons.push({ code: item.code, severity: "refuse", message: item.message });
	}
	if (unmet.length > 0) {
		primaryCode = "requirements-unmet";
		ruleId = null;
	}

	// ③ 缺失 DSH peer：只 warn（找不到不等于宿主不接受，可能是宿主内置提供）
	for (const peer of kernelParsed === null ? [] : missingDshPeersOf(target, host.kernelVersion, opts.peerInstalled)) {
		reasons.push({
			code: "peer-missing",
			severity: "warn",
			message: `目标包 ${labelOf(target)} 依赖的 peer ${peer.name}（${JSON.stringify(peer.range)}）在本机找不到：插件可能启动失败，建议先确认该 peer 是否由宿主内置提供。`
		});
	}

	// ④ 取不到目标清单：warn 不拦（绝不因取不到证据就拒绝安装）
	if (target === null || target.metadataKnown === false) {
		reasons.push({
			code: "target-metadata-unavailable",
			severity: "warn",
			message: `取不到目标包${target === null ? "" : ` ${labelOf(target)}`}的 engines / peerDependencies（registry 元数据或归档清单不可读），本次只校验宿主维度，不因此拦截安装。`
		});
		if (primaryCode === "gate-pass") primaryCode = "target-metadata-unavailable";
	}

	// ⑤ 汇总三态 + force
	const refusedReasons = reasons.filter((reason) => reason.severity === "refuse");
	let forced = false;
	if (refusedReasons.length > 0 && force) {
		forced = true;
		reasons.push({
			code: "force-applied",
			severity: "warn",
			message: `已按 ${opts.force === true && envForce === false ? "调用方 --force 参数" : `${FORCE_ENV}=1`} 强制放行（原本应拒绝：${refusedReasons.map((reason) => reason.code).join("、")}）；每次强制都会追加审计（<DSH_HOME>/.drydock/${AUDIT_FILENAME}），不构成对该宿主的背书。`
		});
		// 强制生效时主 code 统一为 force-applied（原始拒绝原因仍逐条留在 reasons 里，供审计/UI 展示）
		primaryCode = "force-applied";
	}
	const allowed = refusedReasons.length === 0 || forced;
	const warnReasons = reasons.filter((reason) => reason.severity === "warn");
	const verdict = refusedReasons.length > 0 ? (allowed ? "warn" : "refuse") : warnReasons.length > 0 ? "warn" : "pass";

	const hostOut = { form: host.form, kernel: { version: host.kernelVersion }, shell: host.shellGiven ? { version: host.shellVersion } : null };
	const targetOut = target === null ? null : { name: target.name, version: target.version, engines: target.engines, peerDependencies: target.peerDependencies };
	const tool = toolOf(opts.tool);
	const evaluatedAt = nowDate.toISOString();
	const entry = {
		at: evaluatedAt,
		host: { form: hostOut.form, kernel: hostOut.kernel.version, shell: hostOut.shell === null ? null : hostOut.shell.version, source: host.source },
		target: targetOut === null ? null : { name: targetOut.name, version: targetOut.version },
		mode,
		verdict,
		code: primaryCode,
		ruleId,
		forced,
		force: { env: envForce, requested: force, source: opts.force === true && envForce === false ? "param" : envForce ? `env:${FORCE_ENV}` : "none" },
		reasons: reasons.map((reason) => reason.code),
		tool
	};

	return {
		verdict,
		allowed,
		forceRequired: refusedReasons.length > 0,
		forced,
		code: primaryCode,
		ruleId,
		reasons,
		host: hostOut,
		target: targetOut,
		evaluatedAt,
		audit: { shouldRecord: forced, entry }
	};
}

/**
 * 追加一条门禁审计（JSONL，失败不抛）。默认落 `<DSH_HOME>/.drydock/compat-audit.jsonl`。
 * @param {{entry?: object, file?: string, dshHome?: string, env?: object, fsx?: object, now?: Date|Function}} [options]
 * @returns {{ok: boolean, file: string, entry: object, message: string}}
 */
export function recordGateAudit({ entry, file, dshHome = null, env = process.env, fsx, now = () => new Date() } = {}) {
	const f = resolveFsx(fsx);
	const target = typeof file === "string" && file.trim() !== "" ? file.trim() : join(resolveHome({ dshHome, env }), ".drydock", AUDIT_FILENAME);
	const at = toDate(typeof now === "function" ? now() : now) ?? new Date();
	const record = { at: at.toISOString(), ...(isPlainObject(entry) ? entry : {}) };
	try {
		f.mkdirSync(dirname(target), { recursive: true });
		f.appendFileSync(target, `${JSON.stringify(record)}\n`, "utf8");
		return { ok: true, file: target, entry: record, message: `已追加兼容门禁审计：${target}` };
	} catch (error) {
		return {
			ok: false,
			file: target,
			entry: record,
			message: `兼容门禁审计写入失败（不影响本次安装）：${target}（${error instanceof Error ? error.message : String(error)}）`
		};
	}
}

/**
 * T1 宿主描述（descriptor）→ 门禁所需的宿主事实（只读适配，不 import T1 模块）。
 * 社区客户端（`product=desktop-community` 或 `readOnly=true`）一律按 `unknown` 处理：
 * 只读识别不等于桌面宿主，不能拿桌面规则给它放行。
 * @param {object} descriptor
 * @returns {{form: "web"|"desktop"|"unknown", kernel: {version: string|null}, shell: {version: string|null}|null}}
 */
export function hostFromDescriptor(descriptor) {
	const raw = isPlainObject(descriptor) ? descriptor : {};
	const community = raw.product === "desktop-community" || raw.readOnly === true;
	const form = community ? "unknown" : raw.form === "web" || raw.form === "desktop" ? raw.form : "unknown";
	const kernelVersion = typeof raw?.kernel?.version === "string" && raw.kernel.version.trim() !== "" ? raw.kernel.version.trim() : null;
	const shell = isPlainObject(raw.shell) ? { version: typeof raw.shell.version === "string" && raw.shell.version.trim() !== "" ? raw.shell.version.trim() : null } : null;
	return { form, kernel: { version: kernelVersion }, shell };
}

//#endregion
