#!/usr/bin/env node
/**
 * self-update.mjs — **drydock 自己的更新流程**（1.1.0-desktop.1 起）。
 *
 * 目标（用户口径）：从**权威源**（或用户显式选择的本地 tgz）拿到**合法**包之后，自己完成升级与重启，
 * 重启前用「现在 / 稍后」提示让人做主 —— 而不是让人去翻 npm / 手动敲 pnpm。
 *
 * 合法性怎么算（fail-closed，任何一条不满足就拒绝，不下载、不落盘、不改 profile）：
 *   1. **权威源**：只认 `https://registry.npmjs.org` 的 packument；`dist-tags` 决定"该通道的当前版本"
 *      （web → `latest`、desktop → `desktop`；未知形态按 web 处理，宁可少更新也不擅自升桌面通道）。
 *   2. **名字要对**：packument 的 `name` 必须等于本包名（防同名镜像/拼写劫持）。
 *   3. **版本要新**：必须严格高于当前版本；降级需显式 `allowDowngrade`（回滚走单独路径，不走更新）。
 *   4. **摘要必须给且必须对上**：用 npm 的 `dist.integrity`（SRI，sha512 优先）作为期望摘要，
 *      下载时逐字节校验（复用 `lib/downloader.js` 的三道门禁：明文 http 拒 / 无摘要拒 / 不匹配删文件）。
 *   5. **tarball 必须 https**：http 一律拒（含 https→http 降级）。
 *   6. **本地 tgz**：没有权威源可对照 → 必须由人**显式**指定（`--accept-local <文件>`），
 *      落盘时记录 sha512 + `source: "local-file"`，并在提示里明写"未经权威源比对"。
 *
 * 谁能真正装：只有 **web 形态**（`engineLifecycle === "own"`）。桌面形态的 profile 由 Electron 独占
 * （官方 CLI 对 `profile "desktop"` 直接报错），所以桌面形态**只提示、不自动装**，把选择权交给人。
 *
 * 状态文件：`<DSH_HOME>/.drydock/self-update.json`（原子写；坏数据自愈为"无待处理更新"，绝不沿用半截状态）。
 * 状态 schema 1.2.0 起是 **2**；`readState` 同时接受 1（1.1.x 写的）→ 迁移成「无 shadow 字段」的内存态，
 * 不误判旧状态，也不在只读路径上写盘。
 *
 * 1.2.0（B2）新增的更新流程顺序（全部可注入，`test-self-update.mjs` 覆盖）：
 *   校验暂存包 → **phase 0 活跃 turn 探测**（`lib/active-turn.mjs`；`active`/`unknown` 默认拒绝，
 *   `--force-restart` 才继续并在回执写 `bypass`）→ **phase 1 shadow boot**（`lib/shadow-boot.mjs`，
 *   在隔离 home/端口把新版本完整起一次；失败或超时**正式引擎全程未停**）→ phase 2 停引擎 →
 *   phase 3 装 → phase 4 起+健康（失败回滚，旧语义不变）→ **phase 5 写回执**
 *   （`drydock-update-receipt/1` 落 `<DSH_HOME>/.drydock/self-update/receipts/<id>.json`，
 *   原子写、保留 20 份、不含凭据/绝对家目录）。`--skip-shadow` 可显式跳过预演。
 *
 * 全部外部依赖可注入（`getJson` / `download` / `run` / `fsx` / `now` / `spawn` / `detectActiveTurns` /
 * `shadowBoot`），所以 `test-self-update.mjs` 能在无网络、无 pnpm、无真实进程、无真 zstd 的情况下
 * 跑完整个状态机。
 */
import { execFileSync, spawn as nodeSpawn, spawnSync as nodeSpawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { homedir, uptime as osUptime } from "node:os";
import https from "node:https";
import { compareVersions } from "./compare-versions.js";
import { downloadUrl } from "./downloader.js";
import { SHADOW_DEFAULT_TIMEOUT_MS, SHADOW_REUSE_TTL_MS } from "./shadow-budget.mjs";
import { releaseEngineIntentFile, writeEngineIntentFile } from "./watchdog.mjs";

// ── 1.3.2（issue #28）：进程树结束 + 平台裁剪参数 ───────────────────────────────
/** 结束整棵进程树后，最多等多久让它真正死透（避免杀树卡住把超时返回时间拉长）。 */
export const KILL_TREE_GRACE_MS = 5000;
/** 轮询间隔：判断子进程是否已退出。 */
const KILL_TREE_POLL_MS = 100;

/**
 * pid 是否还活着。注入 `isAlive`（测试用）；默认用 `process.kill(pid, 0)`：
 * ESRCH → 死；EPERM（存在但无权限）→ 活着；其它错误 → 当作活着（保守，等宽限结束）。
 */
export function pidStillAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return Boolean(error) && error.code === "EPERM";
	}
}

/**
 * 结束整棵进程树（**只用于自己刚 spawn 的子进程树**，禁止用于随便的 pid）：
 *   · Windows：`taskkill /PID <pid> /T /F`（cmd.exe → node dsh → pnpm.mjs 一并结束）；
 *   · POSIX：子进程以 `detached: true` 起过 → `process.kill(-pid, 'SIGKILL')` 杀进程组；失败再退回 `process.kill(pid)`。
 * 可注入 `killTreeImpl(pid)`（返回 `{ok, detail}` 或 undefined）；默认不等待，等待由 {@link waitTreeDead} 做。
 * @returns {{ok:boolean, detail:string}}
 */
export function killProcessTree(pid, { killTreeImpl = null, platform = process.platform } = {}) {
	if (!Number.isInteger(pid) || pid <= 0) return { ok: false, detail: "无效 pid" };
	if (typeof killTreeImpl === "function") {
		try {
			const r = killTreeImpl(pid);
			if (r && typeof r === "object") return { ok: r.ok === true, detail: String(r.detail ?? "") };
			return { ok: r !== false, detail: "" };
		} catch (error) {
			return { ok: false, detail: msgOf(error) };
		}
	}
	try {
		if (platform === "win32") {
			const r = nodeSpawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, encoding: "utf8", timeout: 15000 });
			return { ok: r.status === 0, detail: String(r.stderr || r.stdout || "").trim() };
		}
		try {
			process.kill(-pid, "SIGKILL");
			return { ok: true, detail: "" };
		} catch (error) {
			// 进程组不可用（非 detached 起 / ESRCH）→ 退回单 pid
			try {
				process.kill(pid, "SIGKILL");
				return { ok: true, detail: `group-kill失败(${error.message})，已退回单 pid` };
			} catch (inner) {
				return { ok: false, detail: msgOf(inner) };
			}
		}
	} catch (error) {
		return { ok: false, detail: msgOf(error) };
	}
}

/** 等 pid（进程树根）真的消失，最多 `graceMs`；返回是否已死透。可注入 `isAlive`（默认 {@link pidStillAlive}）。 */
export async function waitTreeDead(pid, { graceMs = KILL_TREE_GRACE_MS, isAlive = pidStillAlive, sleep = (ms) => new Promise((done) => setTimeout(done, ms)) } = {}) {
	if (!Number.isInteger(pid) || pid <= 0) return true;
	const deadline = Date.now() + Math.max(0, graceMs);
	for (;;) {
		if (!isAlive(pid)) return true;
		if (Date.now() >= deadline) return false;
		await sleep(KILL_TREE_POLL_MS);
	}
}

/**
 * 超时后结束整棵进程树并等其死亡（`defaultRun` / `shadow-boot.spawnAndCollect` 共用口径）。
 * 杀树动作 + 等待都受 `graceMs` 约束：就算信号/句柄没死透，也不会让超时返回时间无限拖长。
 * @returns {Promise<{dead:boolean, detail:string}>}
 */
export async function reapProcessTree(pid, { graceMs = KILL_TREE_GRACE_MS, killTreeImpl = null, isAlive = pidStillAlive, platform = process.platform, sleep = null } = {}) {
	if (!Number.isInteger(pid) || pid <= 0) return { dead: true, detail: "无有效 pid" };
	const killed = killProcessTree(pid, { killTreeImpl, platform });
	// 杀树动作本身可能有上限（taskkill 默认 15s）；等待再加 graceMs。总上界 ~= 15s + 5s。
	const dead = await waitTreeDead(pid, { graceMs, isAlive, ...(typeof sleep === "function" ? { sleep } : {}) });
	return { dead, detail: killed.detail };
}

/**
 * 1.3.2（issue #29）：给 `pnpm add` 追加的平台裁剪 + 缓存偏好参数。
 *   · `--os <process.platform>` / `--cpu <process.arch>`：只装本平台可选包（不再解析/下载 sharp 的外平台包）；
 *   · `--prefer-offline`：缓存未过期就不回源（缺的仍会请求；**不改**完整性校验）。
 * 刻意**不加** `--offline`（miss 即失败）、`--trust-lockfile`（跳过既有 lockfile 供应链校验）、`--ignore-scripts`（可能破坏带 postinstall 的插件）。
 * 用空格分隔的两段式（而不是 `--os=win32`）与 `lib/shadow-boot.mjs` 同形。可注入平台/架构（测试用）。
 */
export function pnpmPlatformArgs({ platform = process.platform, arch = process.arch } = {}) {
	return ["--os", String(platform), "--cpu", String(arch), "--prefer-offline"];
}

/** 一次 `dsh plugin ... add` 的参数：平台裁剪 + 最小发布年龄豁免（两处安装/回滚共用）。 */
export function pluginAddArgs({ profileDir, target, platform = process.platform, arch = process.arch } = {}) {
	return ["plugin", "--profile", profileNameOf(profileDir), "add", target, "--config.minimumReleaseAge=0", ...pnpmPlatformArgs({ platform, arch })];
}

export const NPM_REGISTRY = "https://registry.npmjs.org";
export const SELF_UPDATE_SCHEMA = 2;
/** 兼容读取的旧状态 schema：1.1.x 写 1；1 → 迁移成「无 shadow 字段」（B2 要求，避免旧状态把 UI 卡死）。 */
export const ACCEPTED_SELF_UPDATE_SCHEMAS = Object.freeze([1, 2]);
/**
 * 形态 → 该形态该跟的 dist-tag。
 * 1.3.x 起桌面也跟核心 `latest` 通道（`desktop` 通道停在 1.2.3-desktop.1 等旧件，见 docs/版本与轨道.md）；
 * 未知形态按 web（`latest`）处理。注意：桌面「不自装」由 canSelfApply 判定，与通道无关。
 */
export const DIST_TAG_BY_FORM = Object.freeze({ web: "latest", desktop: "latest", unknown: "latest" });
/**
 * 更新阶段（状态机）。`running` 是不可中断的中间态：worker 崩了会被 `--status` 判成 failed 并给回滚建议。
 * 1.2.0（B2）加 `shadowing`：隔离预演进行中（**正式引擎此时还没停**，UI 用它显示「预演中」）。
 */
export const PHASES = Object.freeze(["pending", "running", "shadowing", "applied", "failed", "cancelled"]);
/** 回执 schema 标识（落盘 JSON 的 `schema` 字段）。 */
export const RECEIPT_SCHEMA = "drydock-update-receipt/1";
/** 回执保留份数（超过就删最旧的）。 */
export const RECEIPT_KEEP = 20;
/**
 * shadow boot 的整体预算（毫秒）：1.2.5 起与 UI / CLI / shadow-boot 统一为共享常量 180s
 * （`lib/shadow-budget.mjs`，P2-1/W-6：旧 worker 默认 90s 比 CLI 的 180s 短一半），可用 deps.shadowTimeoutMs 覆盖。
 */
export const DEFAULT_SHADOW_TIMEOUT_MS = SHADOW_DEFAULT_TIMEOUT_MS;
/** 自更新预演的固定 spec 前缀（宿主、worker 共用同一口径，避免两边拼串不一致导致永不命中复用）。 */
export const SELF_UPDATE_TEST_SPEC_PACKAGE = "dsh-drydock";

/**
 * 版本号白名单（1.2.5 安全修复 B-01）：semver 风格，只允许 `[0-9A-Za-z.+-]`。
 * 拒空白、控制字符与 cmd / PowerShell 元字符（`& | < > ^ ( ) % " ' ;` 等）——版本号会拼进
 * `dsh-drydock@<version>` 安装/回滚命令，绝不能让它携带命令元字符。
 */
const SAFE_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?(?:\+[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/;
export function isSafeVersion(value) {
	return typeof value === "string" && value.length > 0 && value.length <= 128 && SAFE_VERSION_RE.test(value);
}

/**
 * 状态文件里的版本字段：正常版本走 semver 白名单；本地 tgz 候选的 `local:<文件名>` 只用于显示
 * （安装用 stagedFile 路径），但同样不许空白/控制字符/命令元字符。
 */
export function isSafeStateVersion(value) {
	if (isSafeVersion(value)) return true;
	return typeof value === "string" && value.length <= 255 && /^local:[^&|<>^()%"\s\r\n\t\0]+$/.test(value);
}

/**
 * 安装目标（`state.stagedFile`）：要么是 `dsh-drydock@<安全版本>`，要么是本地暂存 tgz 路径。
 * 拒控制字符、`"`、`%`（cmd 在引号内仍展开 %VAR%）等；其余元字符由 defaultRun 的引用规则兜住。
 */
export function isSafeInstallTarget(target) {
	if (typeof target !== "string" || target === "" || target.length > 1024) return false;
	if (/[\0\r\n"%]/.test(target)) return false;
	const prefix = `${SELF_UPDATE_TEST_SPEC_PACKAGE}@`;
	if (target.startsWith(prefix)) return isSafeVersion(target.slice(prefix.length));
	return true;
}

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const nowIso = (now) => new Date(typeof now === "function" ? now() : Date.now()).toISOString();

function resolveFsx(fsx) {
	if (isPlainObject(fsx)) {
		const pick = (k, fallback) => (typeof fsx[k] === "function" ? fsx[k].bind(fsx) : fallback);
		return {
			existsSync: pick("existsSync", existsSync),
			readFileSync: pick("readFileSync", readFileSync),
			mkdirSync: pick("mkdirSync", mkdirSync),
			writeFileSync: pick("writeFileSync", writeFileSync),
			renameSync: pick("renameSync", renameSync),
			rmSync: pick("rmSync", rmSync),
			readdirSync: pick("readdirSync", readdirSync)
		};
	}
	return { existsSync, readFileSync, mkdirSync, writeFileSync, renameSync, rmSync, readdirSync };
}

/** 该形态该跟哪个 dist-tag。 */
export function distTagForForm(form) {
	return DIST_TAG_BY_FORM[form] ?? DIST_TAG_BY_FORM.unknown;
}

/** 该形态能否"自己装 + 自己重启"。桌面形态的 profile 由 Electron 独占 → 只能提示。 */
export function canSelfApply(form) {
	return form === "web";
}

/** 状态文件路径（机器级：一份安装就是一个待处理更新）。 */
export function statePath(dshHome) {
	return join(dshHome, ".drydock", "self-update.json");
}

/** 待处理更新的暂存目录（tgz 落这儿，升级装的就是它）。 */
export function stagingDir(dshHome) {
	return join(dshHome, ".drydock", "self-update");
}

/** 自更新回执目录（B2）：`<DSH_HOME>/.drydock/self-update/receipts/`。 */
export function receiptsDir(dshHome) {
	return join(stagingDir(dshHome), "receipts");
}

/**
 * 读状态；不存在 / 坏 JSON / schema 不认识 / 阶段非法 → `null`（自愈，不沿用半截状态）。
 *
 * 1.2.0（B2）：schema 2 是当前格式；`schema: 1`（1.1.x 写的）按「无 shadow 字段」迁移成内存态，
 * 并打 `legacyProcess: true`，供 `--status` 显示「旧版流程，无预演记录」。
 * 读路径**只读**：迁移结果不写盘（否则每次 `--status` 都改一次文件）。
 */
export function readState({ dshHome, fsx = null } = {}) {
	const f = resolveFsx(fsx);
	if (typeof dshHome !== "string" || dshHome === "") return null;
	const file = statePath(dshHome);
	try {
		if (!f.existsSync(file)) return null;
		const parsed = JSON.parse(String(f.readFileSync(file, "utf8")));
		if (!isPlainObject(parsed) || !ACCEPTED_SELF_UPDATE_SCHEMAS.includes(parsed.schema)) return null;
		// B-01：状态里的目标版本会拼进安装/回滚命令 —— 非法版本号直接按坏状态丢弃（自愈为「无待处理更新」）。
		if (typeof parsed.targetVersion !== "string" || !isSafeStateVersion(parsed.targetVersion) || !PHASES.includes(parsed.phase)) return null;
		if (parsed.schema === SELF_UPDATE_SCHEMA) return parsed;
		// v1：1.1.x 的自更新流程没有 shadow / 回执字段。只做内存态迁移，不误判、不写盘。
		return { ...parsed, schema: SELF_UPDATE_SCHEMA, legacyProcess: true, shadow: null };
	} catch {
		return null;
	}
}

/** 原子写状态；失败返回 `{ok:false,error}`，不抛（更新状态写不进去也不该把流程炸掉）。 */
export function writeState(state, { dshHome, fsx = null } = {}) {
	const f = resolveFsx(fsx);
	if (typeof dshHome !== "string" || dshHome === "") return { ok: false, error: "缺少 dshHome" };
	// B-01 复核修复：目标版本会拼进安装/回滚命令 —— 非法值不写盘（否则写出的状态会被 readState 自愈丢弃）。
	if (state?.targetVersion !== undefined && !isSafeStateVersion(state.targetVersion)) {
		return { ok: false, error: `targetVersion 不安全，拒绝写入状态：${JSON.stringify(String(state.targetVersion))}` };
	}
	const file = statePath(dshHome);
	const tmp = `${file}.tmp-${process.pid}`;
	try {
		f.mkdirSync(dirname(file), { recursive: true });
		f.writeFileSync(tmp, `${JSON.stringify({ ...state, schema: SELF_UPDATE_SCHEMA }, null, 2)}\n`, "utf8");
		f.renameSync(tmp, file);
		return { ok: true, file };
	} catch (error) {
		try {
			f.rmSync(tmp, { force: true });
		} catch {
			/* 清理失败不影响主结论 */
		}
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

export function clearState({ dshHome, fsx = null } = {}) {
	const f = resolveFsx(fsx);
	try {
		f.rmSync(statePath(dshHome), { force: true });
		return { ok: true };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

// ---------------------------------------------------------------- 预演结果复用（1.2.5 / W-1）
/**
 * 预演 spec 口径：`dsh-drydock@<targetVersion>`。
 * 宿主 `lib/index.js` 的 `writeSelfUpdateTestResult` / `selfUpdateTestResultReusable` 与 worker 的复用判定
 * 必须用同一个函数，否则 spec 永远对不上（复用失效或误复用）。
 */
export function selfUpdateTestSpec(state) {
	const version = isPlainObject(state) && typeof state.targetVersion === "string" ? state.targetVersion.trim() : "";
	return version === "" || !isSafeStateVersion(version) ? null : `${SELF_UPDATE_TEST_SPEC_PACKAGE}@${version}`;
}

/**
 * 这份 `state.testResult` 能不能让 worker 跳过隔离预演（P1-1/W-1，fail-closed）：
 *   · `ok === true`；· `spec` 与当前目标完全一致；· `at` 是有限毫秒且 `0 <= now - at <= SHADOW_REUSE_TTL_MS`。
 * 任何一项不满足（或字段类型不对）→ false，worker 照常重跑预演。
 *
 * 1.2.5 安全修复 B-02：`state.testResult` 写在普通 JSON 文件里，同用户进程可随意伪造，**不能自证**。
 * 只有调用方拿到「本次进程内真实预演」的凭据（`proven: true`，由进程内内存表在 shadow-boot
 * 真正通过时签发）才可能返回 true；worker 侧恒不传 proven → 恒 false → 照常重跑 Phase 1。
 */
export function testResultReusable(state, { now = Date.now(), ttlMs = SHADOW_REUSE_TTL_MS, proven = false } = {}) {
	if (proven !== true) return false;
	if (!isPlainObject(state)) return false;
	const result = state.testResult;
	if (!isPlainObject(result) || result.ok !== true) return false;
	const expected = selfUpdateTestSpec(state);
	if (expected === null || result.spec !== expected) return false;
	if (!Number.isFinite(result.at)) return false;
	const nowMs = typeof now === "function" ? now() : Number.isFinite(now) ? now : Date.now();
	const age = nowMs - result.at;
	const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : SHADOW_REUSE_TTL_MS;
	return age >= 0 && age <= ttl;
}

// ---------------------------------------------------------------- 进程级更新锁（1.2.5 / W-3）
/** 锁文件 schema（落盘 JSON 的 `schema` 字段）。 */
export const SELF_UPDATE_LOCK_SCHEMA = "drydock-self-update-lock/1";
/** 锁的租约：30 分钟没结束视为陈旧（worker 崩溃 / 被强杀后可接管；P1-7）。 */
export const SELF_UPDATE_LOCK_TTL_MS = 30 * 60 * 1000;

/** 更新锁路径：`<DSH_HOME>/.drydock/self-update.lock`。 */
export function lockPath(dshHome) {
	return join(dshHome, ".drydock", "self-update.lock");
}

function pidAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return Boolean(error) && error.code === "EPERM";
	}
}

/** 读锁文件；不存在 / 坏 JSON → null（附带 mtimeMs 供陈旧判定）。 */
export function readSelfUpdateLock({ dshHome } = {}) {
	if (typeof dshHome !== "string" || dshHome === "") return null;
	const file = lockPath(dshHome);
	try {
		if (!existsSync(file)) return null;
		const parsed = JSON.parse(String(readFileSync(file, "utf8")));
		if (!isPlainObject(parsed)) return null;
		return parsed;
	} catch {
		return null;
	}
}

/** 读写锁的原始快照（B-03）：区分「不存在 / 坏 JSON / 不认识的 schema / 正常」四种状态。 */
function readLockRaw(file) {
	let raw;
	try {
		if (!existsSync(file)) return { exists: false, raw: null, parsed: null, state: "missing" };
		raw = String(readFileSync(file, "utf8"));
	} catch {
		return { exists: true, raw: null, parsed: null, state: "unreadable" };
	}
	let parsed = null;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { exists: true, raw, parsed: null, state: "corrupt" };
	}
	if (!isPlainObject(parsed)) return { exists: true, raw, parsed: null, state: "corrupt" };
	if (parsed.schema !== SELF_UPDATE_LOCK_SCHEMA) return { exists: true, raw, parsed, state: "unknown-schema" };
	return { exists: true, raw, parsed, state: "ok" };
}

const serializeLock = (payload) => `${JSON.stringify(payload, null, 2)}\n`;

function newLockNonce() {
	return randomBytes(12).toString("hex");
}

/** 开机标识（用「当前时间 - uptime」近似开机时刻，模块加载时算一次、按分钟取整）：pid 复用窗口内也不会把别人的锁误判成自己的。 */
const BOOT_ID = (() => {
	try {
		return String(Math.round((Date.now() - osUptime() * 1000) / 60000));
	} catch {
		return null;
	}
})();
function currentBootId() {
	return BOOT_ID;
}

function lockPayload({ role, pid, target, nowMs, previous = null, bootId = null, nonce = null }) {
	const startedAtMs = Number.isFinite(previous?.startedAtMs) ? previous.startedAtMs : nowMs;
	return {
		schema: SELF_UPDATE_LOCK_SCHEMA,
		role: role === "worker" ? "worker" : "cli",
		pid: Number.isInteger(pid) && pid > 0 ? pid : process.pid,
		...(bootId === null ? {} : { bootId }),
		nonce: nonce ?? newLockNonce(),
		startedAt: new Date(startedAtMs).toISOString(),
		startedAtMs,
		...(typeof target === "string" && target !== "" ? { target } : {})
	};
}

/** 锁活跃判定：pid 活着、同一开机会话、且未超过 30 分钟租约（pid 死/换机/租约过期 → 可接管）。 */
function lockIsActive(lock, nowMs, bootId = null) {
	if (!isPlainObject(lock)) return false;
	if (typeof lock.bootId === "string" && lock.bootId !== "" && bootId !== null && lock.bootId !== bootId) return false;
	const pid = Number(lock.pid);
	const age = nowMs - (Number.isFinite(lock.startedAtMs) ? lock.startedAtMs : Date.parse(String(lock.startedAt ?? "")));
	if (!pidAlive(pid)) return false;
	if (!Number.isFinite(age) || age >= SELF_UPDATE_LOCK_TTL_MS) return false;
	return true;
}

/** 把被 rename 走的旧锁放回原位（只在原位置仍空着时）；否则丢弃这份旧快照。 */
function restoreClaimedLock(file, claimPath) {
	try {
		if (!existsSync(file)) renameSync(claimPath, file);
		else rmSync(claimPath, { force: true });
	} catch {
		try {
			rmSync(claimPath, { force: true });
		} catch {
			/* 清理失败不影响主结论 */
		}
	}
}

/**
 * 条件替换锁文件（B-03，CAS）：`expectedRaw` 是判定时读到的锁文件原文。
 *   1. 先把新内容写进唯一临时文件；
 *   2. `rename(file → claim)` 原子地把旧锁「拿走」（同一时刻只有一个进程能拿走）；
 *   3. 核对拿走的原文 === expectedRaw（否则说明判定后锁被换过 → 放回/丢弃，按 lock-changed 重试）；
 *   4. 用 `wx` 原子创建新锁（别的进程抢先创建则 EEXIST → 让出，按 lock-changed 重试）。
 * 任何一步失败都不会覆盖别人的活跃锁，也不会留下半截 JSON。
 */
function replaceLockIfUnchanged({ file, expectedRaw, content, nonce }) {
	const claimPath = `${file}.claim-${nonce}`;
	const tmpPath = `${file}.new-${nonce}`;
	try {
		writeFileSync(tmpPath, content, "utf8");
		try {
			renameSync(file, claimPath);
		} catch (error) {
			return { ok: false, code: "lock-changed", error: msgOf(error) };
		}
		let claimedRaw = null;
		try {
			claimedRaw = String(readFileSync(claimPath, "utf8"));
		} catch {
			claimedRaw = null;
		}
		if (claimedRaw !== expectedRaw) {
			restoreClaimedLock(file, claimPath);
			return { ok: false, code: "lock-changed", error: "更新锁在判定与接管之间被其他进程改写" };
		}
		try {
			writeFileSync(file, content, { encoding: "utf8", flag: "wx" });
		} catch (error) {
			restoreClaimedLock(file, claimPath);
			if (error && error.code === "EEXIST") return { ok: false, code: "lock-changed", error: "其他进程抢先取得更新锁" };
			return { ok: false, code: "lock-unavailable", error: msgOf(error) };
		}
		try {
			rmSync(claimPath, { force: true });
		} catch {
			/* 旧快照清理失败不影响新锁 */
		}
		return { ok: true };
	} catch (error) {
		return { ok: false, code: "lock-unavailable", error: msgOf(error) };
	} finally {
		try {
			rmSync(tmpPath, { force: true });
		} catch {
			/* 临时文件清理失败不影响主结论 */
		}
	}
}

/**
 * 获取更新锁（P1-7/W-3）：`wx` 原子创建；已存在则读出来判活跃。
 *   · 同一 pid 重复获取 → `{ok:true, alreadyHeld:true}`；
 *   · `role:"cli"`：任何**活跃**锁都拒绝（防连点 `--now` / 两个入口同时跑）；
 *   · `role:"worker"`：锁是 `role:"cli"`（`--now` 交给它）→ 接管；锁是另一个活 worker → 拒绝；
 *   · pid 已死或租约超过 30 分钟 → 接管（重写锁文件）。
 */
export function acquireSelfUpdateLock({ dshHome, role = "cli", pid = process.pid, target = null, now = Date.now } = {}) {
	if (typeof dshHome !== "string" || dshHome === "") return { ok: false, code: "no-home", message: "缺少 dshHome，无法加更新锁" };
	const file = lockPath(dshHome);
	const wantedRole = role === "worker" ? "worker" : "cli";
	const wantedPid = Number.isInteger(pid) && pid > 0 ? pid : process.pid;
	const bootId = currentBootId();
	try {
		mkdirSync(dirname(file), { recursive: true });
	} catch (error) {
		return { ok: false, code: "lock-unavailable", message: `无法创建更新锁（${msgOf(error)}）` };
	}
	// 并发接管时可能被别的进程抢先改写 → 有限次重试（每次重新读盘判定）。
	for (let attempt = 0; attempt < 6; attempt += 1) {
		const nowMs = atOf(now);
		// ① 原子创建（wx）：文件已存在则 EEXIST 进入判定
		const fresh = lockPayload({ role: wantedRole, pid: wantedPid, target, nowMs, bootId });
		try {
			writeFileSync(file, serializeLock(fresh), { encoding: "utf8", flag: "wx" });
			return { ok: true, lock: fresh, takenOver: false, message: "已取得更新锁" };
		} catch (error) {
			if (!error || error.code !== "EEXIST") return { ok: false, code: "lock-unavailable", message: `无法创建更新锁（${msgOf(error)}）` };
		}
		// ② 读当前锁（快照原文 + 状态）
		const snap = readLockRaw(file);
		if (snap.state === "missing") continue;
		if (snap.state === "unreadable") {
			return { ok: false, code: "lock-corrupt", message: `更新锁文件读不出来（${file}）：按忙处理，不接管` };
		}
		if (snap.state === "corrupt") {
			// B-03：坏 / 半截 JSON 一律先按「忙」处理（可能另一个进程正在写或被截断），绝不立刻接管；
			// 只有 mtime 超过 TTL 才视为陈旧坏锁，允许按 CAS 替换。
			let age = Infinity;
			try {
				age = nowMs - statSync(file).mtimeMs;
			} catch {
				age = Infinity;
			}
			if (!(Number.isFinite(age) && age >= 0 && age >= SELF_UPDATE_LOCK_TTL_MS)) {
				return {
					ok: false, code: "lock-corrupt",
					message: `更新锁文件损坏或正在写入（${file}）：按忙处理，不接管；确认没有升级在跑且超过 ${Math.round(SELF_UPDATE_LOCK_TTL_MS / 60000)} 分钟后再清理`
				};
			}
			const taken = lockPayload({ role: wantedRole, pid: wantedPid, target, nowMs, bootId });
			const cas = replaceLockIfUnchanged({ file, expectedRaw: snap.raw, content: serializeLock(taken), nonce: newLockNonce() });
			if (cas.ok) return { ok: true, lock: taken, takenOver: true, message: "已接管陈旧损坏的更新锁" };
			if (cas.code === "lock-changed") continue;
			return { ok: false, code: "lock-unavailable", message: `无法接管更新锁（${cas.error}）` };
		}
		const existing = snap.parsed;
		if (snap.state === "unknown-schema") {
			// 不认识格式：按"可能是别的工具/半截写入"处理。mtime 很新则保守拒绝，否则按 CAS 接管。
			let age = Infinity;
			try {
				age = nowMs - statSync(file).mtimeMs;
			} catch {
				age = Infinity;
			}
			// B-03 复核修复：Windows 的 mtimeMs 带小数、Date.now() 取整，刚写入的锁 age 可能为负；
			// 只有明确超过 60 秒（有限且非负）才允许 CAS 接管，其余（负数/NaN/stat 失败）一律保守拒绝。
			if (!Number.isFinite(age) || age < 0 || age < 60_000) {
				return { ok: false, code: "lock-active", message: `更新锁文件格式不认识且刚被写入（${file}）：稍后再试或手工确认` };
			}
		} else {
			const existingPid = Number(existing.pid);
			if (existingPid === wantedPid && lockIsActive(existing, nowMs, bootId)) {
				return { ok: true, lock: existing, alreadyHeld: true, takenOver: false, message: "本进程已持有更新锁" };
			}
			if (lockIsActive(existing, nowMs, bootId)) {
				const holderRole = existing.role === "worker" ? "worker" : "cli";
				if (wantedRole === "cli") {
					return {
						ok: false, code: "lock-active",
						message: `已有升级在进行（pid ${existing.pid}，${holderRole}，${existing.startedAt ?? "时间未知"}）：不重复启动；等它结束或先 dsh-drydock-update --status 查看进度`,
						lock: existing
					};
				}
				if (holderRole !== "cli") {
					return { ok: false, code: "lock-active", message: `已有另一个 worker 在升级（pid ${existing.pid}）：不重复执行`, lock: existing };
				}
				// --now 进程把锁写好后拉起 worker；worker 接管为锁的新主人（CAS）。
				const taken = lockPayload({ role: "worker", pid: wantedPid, target, nowMs, previous: existing, bootId });
				const cas = replaceLockIfUnchanged({ file, expectedRaw: snap.raw, content: serializeLock(taken), nonce: newLockNonce() });
				if (cas.ok) return { ok: true, lock: taken, takenOver: true, message: "已从 CLI 接管更新锁" };
				if (cas.code === "lock-changed") continue;
				return { ok: false, code: "lock-unavailable", message: `无法接管更新锁（${cas.error}）` };
			}
		}
		// ③ 陈旧（pid 死 / 换机 / 超过 30 分钟 / 不认识的旧格式）：按 CAS 接管
		const taken = lockPayload({ role: wantedRole, pid: wantedPid, target, nowMs, previous: existing, bootId });
		const cas = replaceLockIfUnchanged({ file, expectedRaw: snap.raw, content: serializeLock(taken), nonce: newLockNonce() });
		if (cas.ok) return { ok: true, lock: taken, takenOver: true, message: "已接管陈旧的更新锁" };
		if (cas.code === "lock-changed") continue;
		return { ok: false, code: "lock-unavailable", message: `无法接管更新锁（${cas.error}）` };
	}
	return { ok: false, code: "lock-active", message: "更新锁正在被其他进程频繁改写：请稍后重试" };
}

/**
 * `--now` 拉起 worker 后把锁交给 worker（避免 CLI 退出后锁还挂着旧 pid，或与 worker 的接管互相覆盖）：
 * 只有锁还属于 `fromPid` 时才写；worker 已经接管（pid===toPid）则原样返回；别人持有则不动。
 */
export function handoffSelfUpdateLock({ dshHome, fromPid, toPid, target = null, now = Date.now, fromNonce = null } = {}) {
	if (typeof dshHome !== "string" || dshHome === "") return { ok: false, message: "缺少 dshHome，无法交接更新锁" };
	const file = lockPath(dshHome);
	const snap = readLockRaw(file);
	const nowMs = atOf(now);
	if (snap.state === "missing") return { ok: true, message: "更新锁已释放（worker 已结束）" };
	if (snap.state !== "ok") return { ok: false, message: `更新锁文件损坏或格式不认识（${file}）：不交接，等持有者处理` };
	const existing = snap.parsed;
	if (Number(existing.pid) === Number(toPid)) return { ok: true, lock: existing, message: "锁已由 worker 持有" };
	if (Number(existing.pid) !== Number(fromPid)) {
		return { ok: false, message: `更新锁已被 pid ${existing.pid} 接管，不再改写` };
	}
	if (fromNonce !== null && fromNonce !== undefined && existing.nonce !== fromNonce) {
		return { ok: false, message: "更新锁 nonce 不匹配（已被接管），不再交接" };
	}
	const next = lockPayload({ role: "worker", pid: Number(toPid), target, nowMs, previous: existing, bootId: currentBootId() });
	// B-03：交接同样走 CAS（先原子拿走旧锁并核对原文，再 wx 创建新锁），不直接覆盖。
	const cas = replaceLockIfUnchanged({ file, expectedRaw: snap.raw, content: serializeLock(next), nonce: newLockNonce() });
	if (cas.ok) return { ok: true, lock: next, message: "更新锁已交给 worker" };
	return { ok: false, message: `更新锁交接失败（${cas.error ?? "锁已被其他进程改写"}）` };
}

/**
 * 释放锁（B-03）：只删自己持有的锁 —— 校验 pid +（如传入）nonce，且用「rename 拿走 → 核对原文 → 删除」
 * 避免读-判-删之间别人刚接管的新锁被误删；坏 JSON / 不认识的格式一律不删。
 */
export function releaseSelfUpdateLock({ dshHome, pid = process.pid, nonce = null } = {}) {
	if (typeof dshHome !== "string" || dshHome === "") return { ok: false, code: "no-home", message: "缺少 dshHome，无法释放更新锁" };
	const file = lockPath(dshHome);
	const snap = readLockRaw(file);
	if (snap.state === "missing") return { ok: true, message: "更新锁不存在" };
	if (snap.state !== "ok") return { ok: false, code: "lock-corrupt", message: "更新锁文件损坏或格式不认识：不删除（避免误删他人锁）" };
	const existing = snap.parsed;
	if (Number(existing.pid) !== Number(pid)) return { ok: false, message: `更新锁不属于 pid ${pid}（当前 ${existing.pid}），不删除` };
	if (nonce !== null && nonce !== undefined && existing.nonce !== nonce) {
		return { ok: false, code: "lock-not-owner", message: "更新锁 nonce 不匹配（已被接管），不删除" };
	}
	const claimPath = `${file}.release-${newLockNonce()}`;
	try {
		renameSync(file, claimPath);
	} catch (error) {
		return { ok: false, message: `更新锁已被其他进程变更，不删除（${msgOf(error)}）` };
	}
	let claimedRaw = null;
	try {
		claimedRaw = String(readFileSync(claimPath, "utf8"));
	} catch {
		claimedRaw = null;
	}
	if (claimedRaw !== snap.raw) {
		// 判定后锁被换过：把拿走的那份放回原位置（若空着），不删
		restoreClaimedLock(file, claimPath);
		return { ok: false, code: "lock-changed", message: "更新锁在释放期间被其他进程改写，未删除" };
	}
	try {
		rmSync(claimPath, { force: true });
		return { ok: true, message: "已释放更新锁" };
	} catch (error) {
		restoreClaimedLock(file, claimPath);
		return { ok: false, message: `释放更新锁失败（${msgOf(error)}）` };
	}
}

// ---------------------------------------------------------------- 回执（B2）

const atOf = (now) => (typeof now === "function" ? now() : Number.isFinite(now) ? now : Date.now());
const isoOf = (ms) => new Date(ms).toISOString();
const strOrNull = (v) => (typeof v === "string" && v !== "" ? v : null);
const msgOf = (error) => (error instanceof Error ? error.message : String(error));

/** 回执 id：`20261206T013000Z-<pid>`（文件名即时间序，便于「保留最近 N 份」）。 */
export function receiptId(now = Date.now, pid = process.pid) {
	const stamp = isoOf(atOf(now)).replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
	return `${stamp}-${pid}`;
}

/**
 * 回执脱敏（深度遍历字符串）：把 DSH_HOME / 用户家目录替换成 `<profile>`，`token=…` 打码。
 * 需求（B2-11）：回执**不含**凭据与绝对家目录 —— 路径统一用 `<profile>` 形式。
 */
export function scrubReceipt(value, { dshHome = null, homeDir = null } = {}) {
	const home = typeof homeDir === "string" && homeDir !== "" ? homeDir : (() => {
		try {
			return homedir();
		} catch {
			return "";
		}
	})();
	const clean = (text) => {
		let out = String(text);
		if (typeof dshHome === "string" && dshHome !== "") out = out.split(dshHome).join("<profile>");
		if (home !== "") out = out.split(home).join("~");
		out = out.replace(/(token=)[^\s&"']+/gi, "$1<redacted>");
		return out;
	};
	const walk = (node) => {
		if (typeof node === "string") return clean(node);
		if (Array.isArray(node)) return node.map(walk);
		if (isPlainObject(node)) {
			const out = {};
			for (const [key, value] of Object.entries(node)) out[clean(key)] = walk(value);
			return out;
		}
		return node;
	};
	return walk(value);
}

/**
 * 原子写回执 + 只留最近 `keep` 份。
 * 失败返回 `{ok:false,error}` 不抛：回执写不进去不该把升级结论带崩（B2 方案 §3.5.4 阶段 5）。
 */
export function writeReceipt(receipt, { dshHome, fsx = null, keep = RECEIPT_KEEP } = {}) {
	const f = resolveFsx(fsx);
	if (typeof dshHome !== "string" || dshHome === "") return { ok: false, error: "缺少 dshHome" };
	if (!isPlainObject(receipt)) return { ok: false, error: "receipt 必须是对象" };
	const id = typeof receipt.id === "string" && receipt.id !== "" ? receipt.id : receiptId();
	const dir = receiptsDir(dshHome);
	const file = join(dir, `${id}.json`);
	const tmp = `${file}.tmp-${process.pid}`;
	const payload = scrubReceipt({ ...receipt, schema: RECEIPT_SCHEMA, id }, { dshHome });
	try {
		f.mkdirSync(dir, { recursive: true });
		f.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
		// rename 是原子的：进程在写回执时被杀只会留下 .tmp，不会产生半截 JSON（B2-08）
		f.renameSync(tmp, file);
		pruneReceipts({ dshHome, fsx: f, keep });
		return { ok: true, file, id };
	} catch (error) {
		try {
			f.rmSync(tmp, { force: true });
		} catch {
			/* 清理失败不影响结论 */
		}
		return { ok: false, error: msgOf(error) };
	}
}

/** 删掉最旧的多余回执（只认 `*.json`；`.tmp` 不碰）。失败只忽略。 */
function pruneReceipts({ dshHome, fsx, keep }) {
	const limit = Number.isInteger(keep) && keep > 0 ? keep : RECEIPT_KEEP;
	const dir = receiptsDir(dshHome);
	try {
		const names = fsx
			.readdirSync(dir)
			.filter((name) => typeof name === "string" && name.endsWith(".json") && !name.endsWith(".tmp.json"))
			.sort();
		for (const name of names.slice(0, Math.max(0, names.length - limit))) {
			try {
				fsx.rmSync(join(dir, name), { force: true });
			} catch {
				/* 单份删不掉不影响其他份 */
			}
		}
		return { ok: true, removed: Math.max(0, names.length - limit) };
	} catch {
		return { ok: false, removed: 0 };
	}
}

/** 读回执列表（新 → 旧；坏文件跳过，不抛）。 */
export function readReceipts({ dshHome, fsx = null, limit = RECEIPT_KEEP } = {}) {
	const f = resolveFsx(fsx);
	const max = Number.isInteger(limit) && limit > 0 ? limit : RECEIPT_KEEP;
	const out = [];
	try {
		if (typeof dshHome !== "string" || dshHome === "") return out;
		const dir = receiptsDir(dshHome);
		const names = f
			.readdirSync(dir)
			.filter((name) => typeof name === "string" && name.endsWith(".json"))
			.sort()
			.reverse();
		for (const name of names) {
			if (out.length >= max) break;
			try {
				const parsed = JSON.parse(String(f.readFileSync(join(dir, name), "utf8")));
				if (isPlainObject(parsed) && parsed.schema === RECEIPT_SCHEMA) out.push(parsed);
			} catch {
				/* 单份坏掉不影响整体 */
			}
		}
	} catch {
		/* 目录不存在 / 不可读 → 空列表 */
	}
	return out;
}

/** 最近一份回执（`--status` / 3080 自更新栏用；没有就 `null`）。 */
export function readLatestReceipt({ dshHome, fsx = null } = {}) {
	return readReceipts({ dshHome, fsx, limit: 1 })[0] ?? null;
}

/**
 * `--now` 的前置判定（纯函数，B2 方案 §3.5.4（3）策略表）：
 *   · `idle`            → 继续；
 *   · `active`          → 拒绝，code `active-turn`；`--force-restart` 才继续（bypass=active-turn）；
 *   · `unknown` / 其它 → 拒绝，code `turn-unknown`；`--force-restart` 才继续（bypass=turn-unknown）。
 * 返回 `{ok, code, bypass}`；**不含任何写盘动作**（拒绝时调用方直接退出，状态文件一个字节都不动）。
 */
export function nowPreflight({ turn, forceRestart = false } = {}) {
	const turnState = isPlainObject(turn) && typeof turn.state === "string" ? turn.state : "unknown";
	if (turnState === "idle") return { ok: true, code: "idle", bypass: null };
	const forced = forceRestart === true;
	if (turnState === "active") {
		return forced
			? { ok: true, code: "forced", bypass: "active-turn" }
			: { ok: false, code: "active-turn", bypass: null };
	}
	return forced
		? { ok: true, code: "forced", bypass: "turn-unknown" }
		: { ok: false, code: "turn-unknown", bypass: null };
}

/** 解析 `DSH_HOME`（显式 env > `~/.dsh`）。 */
export function resolveDshHome({ env = process.env, homeDir = null } = {}) {
	const raw = typeof env?.DSH_HOME === "string" ? env.DSH_HOME.trim() : "";
	if (raw !== "") return raw;
	const home = typeof homeDir === "string" && homeDir.trim() !== "" ? homeDir.trim() : homedir();
	return join(home, ".dsh");
}

/** 极简 HTTPS GET JSON（可注入替换；不跟随到 http、超时后失败）。 */
export function httpsGetJson(url, { timeoutMs = 8000 } = {}) {
	return new Promise((resolvePromise, rejectPromise) => {
		if (!/^https:\/\//i.test(url)) {
			rejectPromise(new Error(`拒绝非 https 请求：${url}`));
			return;
		}
		const req = https.get(url, { headers: { accept: "application/json" } }, (res) => {
			if (res.statusCode !== 200) {
				res.resume();
				rejectPromise(new Error(`HTTP ${res.statusCode}：${url}`));
				return;
			}
			const chunks = [];
			res.on("data", (c) => chunks.push(c));
			res.on("end", () => {
				try {
					resolvePromise(JSON.parse(Buffer.concat(chunks).toString("utf8")));
				} catch (error) {
					rejectPromise(new Error(`返回不是合法 JSON：${error instanceof Error ? error.message : String(error)}`));
				}
			});
		});
		req.setTimeout(timeoutMs, () => req.destroy(new Error(`请求超时（${timeoutMs}ms）：${url}`)));
		req.on("error", rejectPromise);
	});
}

/**
 * 评估候选版本（纯函数）：把"这个候选能不能更新"的所有门禁集中在一处。
 * @returns {{ok: boolean, code: string, message: string, target?: object, currentVersion: string, channel: string}}
 */
export function evaluateCandidate({ name, currentVersion, form, packument, registry = NPM_REGISTRY, allowDowngrade = false }) {
	const channel = distTagForForm(form);
	const fail = (code, message) => ({ ok: false, code, message, currentVersion, channel });

	if (!isPlainObject(packument)) return fail("bad-packument", "权威源返回的 packument 不是对象，已中止");
	if (packument.name !== name) return fail("name-mismatch", `packument 的 name 是 ${JSON.stringify(packument.name)}，期望 ${name}（可能被同名镜像/写法劫持）`);
	const tags = isPlainObject(packument["dist-tags"]) ? packument["dist-tags"] : {};
	const target = typeof tags[channel] === "string" ? tags[channel] : null;
	if (target === null) return fail("no-channel-version", `该源上没有 dist-tag「${channel}」指向的版本（可能还没发这个通道）`);
	// B-01：dist-tag 的值来自远端 packument，后面会拼进 `dsh-drydock@<version>` 安装/回滚命令 ——
	// 只允许 semver 风格字符集，拒空白/控制字符/& | < > ^ ( ) % 等命令元字符。
	if (!isSafeVersion(target)) {
		return fail("bad-version", `dist-tag「${channel}」的版本号不合法（只允许 semver 字符集）：${JSON.stringify(target)}`);
	}

	const versions = isPlainObject(packument.versions) ? packument.versions : {};
	const meta = isPlainObject(versions[target]) ? versions[target] : null;
	if (meta === null) return fail("missing-version-meta", `packument 里没有 ${name}@${target} 的元数据`);

	const dist = isPlainObject(meta.dist) ? meta.dist : {};
	const tarball = typeof dist.tarball === "string" ? dist.tarball : "";
	const integrity = typeof dist.integrity === "string" ? dist.integrity.trim() : "";
	if (!/^https:\/\//i.test(tarball)) return fail("tarball-not-https", `tarball 不是 https：${tarball || "（空）"}（明文或缺失一律拒）`);
	if (!/^(sha512|sha384|sha256)-/.test(integrity)) return fail("no-integrity", `${name}@${target} 的 dist.integrity 缺失或不是 SRI（${JSON.stringify(dist.integrity ?? null)}）—— 没有摘要就无法发现替换，拒`);

	const cmp = compareVersions(target, currentVersion);
	if (cmp === 0) return fail("up-to-date", `已经是最新（${channel} 通道 = ${target}）`);
	if (cmp < 0 && !allowDowngrade) return { ok: false, code: "downgrade-refused", message: `目标 ${target} 低于当前 ${currentVersion}：更新流程不做降级（回滚请走 --rollback，或显式 allowDowngrade）`, currentVersion, channel };

	return {
		ok: true,
		code: "update-available",
		message: `${currentVersion} → ${target}（通道 ${channel}）`,
		currentVersion,
		channel,
		target: {
			name,
			version: target,
			tarball,
			integrity,
			shasum: typeof dist.shasum === "string" ? dist.shasum : null,
			size: Number.isInteger(dist.unpackedSize) ? null : typeof dist.size === "number" ? dist.size : null,
			registry
		}
	};
}

/** 查权威源并评估（网络在 `getJson` 里，可注入）。 */
export async function checkForUpdate({ name, currentVersion, form, registry = NPM_REGISTRY, getJson = httpsGetJson, allowDowngrade = false }) {
	const packument = await getJson(`${registry.replace(/\/$/, "")}/${encodeURIComponent(name)}`);
	return evaluateCandidate({ name, currentVersion, form, packument, registry, allowDowngrade });
}

/**
 * 下载器成功时的 `status` 词表。
 *
 * 1.1.2 修（**真机实测的假失败**）：`lib/downloader.js` 成功返回的是 `status: "downloaded"`，
 * 而这里 1.1.0/1.1.1 只认 `ok` / `success`，于是「sha512 校验已通过」的下载被当成失败：
 * `--fetch` 打印「下载/校验失败：已通过 HTTP 直链下载（已通过 sha512 摘要校验）」，自更新永远走不到安装步。
 * 现在按下载器的**真实词表**判定，并保留旧词兼容（注入式 download 可能仍返回 ok/success）。
 */
const DOWNLOAD_OK_STATUSES = new Set(["downloaded", "ok", "success"]);

/**
 * 把候选包下载到暂存目录并**逐字节校验**（复用 downloader 的三道门禁）。
 * @returns {Promise<{ok: boolean, code?: string, message?: string, file?: string, bytes?: number}>}
 */
export async function stageCandidate({ candidate, dshHome, download = downloadUrl, log = () => {}, fsx = null }) {
	const f = resolveFsx(fsx);
	if (!candidate?.target?.tarball || !candidate?.target?.integrity) return { ok: false, code: "bad-candidate", message: "候选缺少 tarball / integrity，拒" };
	const dir = stagingDir(dshHome);
	try {
		f.mkdirSync(dir, { recursive: true });
	} catch (error) {
		return { ok: false, code: "staging-unwritable", message: `暂存目录不可写：${error instanceof Error ? error.message : String(error)}` };
	}
	const result = await download(
		candidate.target.tarball,
		log,
		{ expect: { integrity: candidate.target.integrity, size: candidate.target.size ?? void 0 }, allowUnverified: false, allowInsecure: false }
	);
	const status = typeof result?.status === "string" ? result.status : result?.ok === true ? "ok" : "failed";
	if (DOWNLOAD_OK_STATUSES.has(status) === false) {
		return { ok: false, code: `download-${status}`, message: result?.message ?? "下载/校验失败（未落盘或已删除）" };
	}
	const file = result?.file ?? result?.path ?? null;
	if (typeof file !== "string" || file === "") return { ok: false, code: "download-no-file", message: "下载器报告成功但没有给出文件路径" };
	// 1.1.3 修：下载器把文件放在**系统临时目录**（`%TEMP%\dsh-dl-*`），而「稍后 → 明天再点现在」时
	// 临时目录可能已被系统清理 → worker 装到一半报 ENOENT。这里立刻把它落到
	// `<DSH_HOME>/.drydock/self-update/`（暂存目录）里，并让 state.stagedFile 指向这个稳定路径。
	const stagedName = basename(file) === "package.tgz" ? `${candidate?.name ?? "dsh-drydock"}-${candidate.target.version ?? "unknown"}.tgz` : basename(file);
	const stagedFile = join(dir, stagedName);
	try {
		if (resolve(file) !== resolve(stagedFile)) {
			try {
				f.renameSync(file, stagedFile);
			} catch {
				// 跨卷（temp 与 DSH_HOME 不同盘）→ 复制后删源；复制失败要把真实原因带出去
				f.writeFileSync(stagedFile, f.readFileSync(file));
				try {
					f.rmSync(file, { force: true });
				} catch {
					/* 源文件删不掉不影响暂存结果 */
				}
			}
		}
	} catch (error) {
		return { ok: false, code: "stage-move-failed", message: `下载已校验，但无法落到暂存目录（${stagedFile}）：${error instanceof Error ? error.message : String(error)}` };
	}
	// 注意：这里只校验**字节**（integrity 来自权威 packument，等于"就是发布者发的那份字节"）。
	// 内容层面的包名/版本校验在安装时由 pnpm + profile 的 package.json 落实；本地 tgz 没有摘要可比，只能靠人确认。
	return { ok: true, message: `已校验并暂存：${stagedFile}`, file: stagedFile, bytes: result?.bytes ?? null };
}

/**
 * 从本地 tgz **文件名**里取版本号（`dsh-drydock-1.2.0.tgz` / `dsh-drydock-1.1.0-desktop.2.tgz`）。
 * 取不到就退回 `local:<文件名>` —— 绝不假装知道版本（UI 里那一行是要给人看的）。
 */
export function versionFromLocalTarball(file) {
	const base = String(file ?? "").split(/[\\/]/).pop() ?? "";
	const m = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?)\.tgz$/i.exec(base);
	return m === null ? null : m[1];
}

/**
 * 本地 tgz 候选（用户显式给文件时的路径）。没有权威源可对照 —— 必须由人显式承认。
 */
export async function localCandidate({ file, name, currentVersion, form, acceptLocal = false, dshHome, fsx = null }) {
	if (!acceptLocal) return { ok: false, code: "local-needs-ack", message: "本地 tgz 没有权威源可对照：请显式加 --accept-local 表示你确认该文件来源" };
	const f = resolveFsx(fsx);
	const abs = resolve(file);
	if (!f.existsSync(abs)) return { ok: false, code: "local-missing", message: `本地文件不存在：${abs}` };
	try {
		f.mkdirSync(stagingDir(dshHome), { recursive: true });
	} catch {
		/* 目录已存在即可 */
	}
	const guessed = versionFromLocalTarball(abs);
	// B-01 复核修复：解析不出版本时用 `local:<文件名>` 做显示版本；文件名可能含空格/括号（如
	// `dsh-drydock-1.2.6 (1).tgz`），必须先清洗成 isSafeStateVersion 允许的字符集，否则状态写进去也会被丢弃。
	const baseName = abs.split(/[\\/]/).pop() ?? abs;
	const safeBaseName = baseName.replace(/[^0-9A-Za-z._-]/g, "_").replace(/^[._]+/, "").slice(0, 180) || "tarball";
	const localVersion = `local:${safeBaseName}`;
	return {
		ok: true,
		code: "local-candidate",
		message: `本地 tgz：${abs}（未经权威源比对，按你显式确认处理${guessed === null ? "" : `；文件名解析出版本 ${guessed}`}）`,
		currentVersion,
		channel: distTagForForm(form),
		target: {
			name,
			version: guessed ?? localVersion,
			tarball: abs,
			integrity: null,
			local: true,
			versionFromFilename: guessed !== null,
			registry: null
		}
	};
}

/** 生成「现在 / 稍后」提示文本（UI、CLI、issue 里共用同一段文案）。 */
export function promptText(state, { canApply = null } = {}) {
	if (!isPlainObject(state)) return "";
	// applied / stale（目标 ≤ 已装版本）→ 已经没有"待处理更新"，绝不能再弹提示
	if (state.phase === "applied" || state.stale === true) return "";
	const apply = canApply === null ? canSelfApply(state.form) : canApply;
	const lines = [
		`drydock 有新版本：${state.currentVersion} → ${state.targetVersion}（通道 ${state.channel}）`
	];
	if (state.source === "local-file") lines.push("  ⚠ 来源：本地 tgz（未经权威源比对，按你显式确认处理）");
	else lines.push(`  来源：${state.registry ?? NPM_REGISTRY}（摘要已校验：${String(state.integrity ?? "").slice(0, 24)}…）`);
	if (apply) {
		lines.push("  现在升级 = 隔离预演新版本（失败/超时不停正式引擎）→ 停引擎 → 安装新包 → 健康检查 → 重启引擎（3080 会短暂不可用，约 10–30 秒；失败自动回滚）");
		lines.push("  预演前会探测活跃 turn：有任务在跑默认拒绝（--force-restart 才打断）；急着跳过预演可加 --skip-shadow");
		lines.push("  [现在] dsh-drydock-update --now      [稍后] dsh-drydock-update --later");
	} else {
		lines.push("  ⚠ 当前是桌面形态：profile 由官方应用独占，drydock 不会自己装/重启。");
		lines.push("     请从系统托盘完全退出桌面版，再用桌面版自带 CLI 安装该版本（见 docs/版本与轨道.md）。");
		lines.push("  [知道了] dsh-drydock-update --later");
	}
	return lines.join("\n");
}

/**
 * 1.3.2-rc.2（B）：桌面 delegated 下的「现在 / 稍后」提示文案。
 * 与网页的 CLI 自装不同：桌面由官方插件管理器（pluginManager.updateBundle）安装 drydock 自身，
 * drydock 不会自己退出或拉起 Electron。`state` 是 self-update.json 的（已做陈旧投影的）状态。
 */
export function desktopDelegatedPromptText(state) {
	if (!isPlainObject(state)) return "";
	if (state.phase === "applied" || state.stale === true) return "";
	const lines = [
		`drydock 有新版本：${state.currentVersion} → ${state.targetVersion}（通道 ${state.channel}）`
	];
	if (state.source === "local-file") lines.push("  ⚠ 来源：本地 tgz（未经权威源比对，按你显式确认处理）");
	else lines.push(`  来源：${state.registry ?? NPM_REGISTRY}（摘要已校验：${String(state.integrity ?? "").slice(0, 24)}…）`);
	lines.push("  现在升级 = 在桌面应用内经官方插件管理器（updateBundle）安装；drydock 不会自己退出或拉起 Electron。");
	lines.push("  失败时官方会尝试恢复旧版本；生效方式（立即生效或需要重启）以官方返回的结果为准。");
	lines.push("  [现在] 在 drydock 的更新弹窗里确认安装   [稍后] 下次启动再提醒");
	return lines.join("\n");
}

/** 记录决策（pending → now / later）。 */
export function decide(state, decision, { now = Date.now } = {}) {
	if (!isPlainObject(state)) return { ok: false, code: "no-state", message: "没有待处理更新" };
	if (decision !== "now" && decision !== "later") return { ok: false, code: "bad-decision", message: `决策只能是 now / later，收到 ${JSON.stringify(decision)}` };
	if (!canSelfApply(state.form) && decision === "now") {
		return { ok: false, code: "desktop-delegated", message: "桌面形态不能自己装：profile 由官方应用独占。请按提示手动安装，或先 --later。" };
	}
	return { ok: true, state: { ...state, decision, decidedAt: nowIso(now) } };
}

/**
 * 回执摘要（人读一行）：版本 / 停机 / 回滚点 / 预演结果。
 * 3080 自更新栏、`--status`、CLI 输出共用，避免三处各写一份文案。
 */
export function receiptSummary(receipt) {
	if (!isPlainObject(receipt)) return null;
	const from = typeof receipt.from === "string" ? receipt.from : "?";
	const to = typeof receipt.to === "string" ? receipt.to : "?";
	const parts = [`上次升级：${from} → ${to}`];
	const downtime = Number.isFinite(receipt.downtimeMs) ? receipt.downtimeMs : null;
	if (downtime !== null) parts.push(`停机 ${(downtime / 1000).toFixed(1)}s`);
	const rollback = isPlainObject(receipt.rollback) ? receipt.rollback : null;
	if (rollback?.applied === true) parts.push(`已回滚到 ${rollback.to ?? from}`);
	else parts.push(`回滚点 ${from}`);
	if (isPlainObject(receipt.shadow)) {
		if (receipt.shadow.skipped === true || receipt.shadow.cleanup === "skipped") parts.push("预演已跳过");
		else if (receipt.shadow.cleanup === "reused") parts.push("预演已通过（复用）");
		else if (receipt.shadow.ok === true) parts.push("预演通过");
		else if (receipt.shadow.ok === false) parts.push("预演未通过");
	}
	if (typeof receipt.bypass === "string" && receipt.bypass !== "") parts.push(`bypass=${receipt.bypass}`);
	return parts.join(" · ");
}

/** `--status` 的人读摘要（不改状态）。`receipt` 可选：有就追加一行最近回执。 */
export function statusText(state, { now = Date.now, receipt = null } = {}) {
	if (state === null) {
		const latest = receiptSummary(receipt);
		return latest === null ? "没有待处理的自更新（self-update.json 不存在或已失效）" : `没有待处理的自更新（self-update.json 不存在或已失效）\n  ${latest}`;
	}
	if (state.phase === "applied" || state.stale === true) {
		const base = `没有待处理的自更新（当前已是 ${state.targetVersion ?? "已装版本"}）`;
		const latest = receiptSummary(receipt);
		return latest === null ? base : `${base}\n  ${latest}`;
	}
	const ageMin = Math.max(0, Math.round((now() - Date.parse(state.decidedAt ?? state.fetchedAt ?? new Date().toISOString())) / 60000));
	// B2：预演阶段的文案必须区分「正式引擎没停」与「正在重启」，并用旧 schema 标记提示「无预演记录」
	const shadowLine = state.phase === "shadowing"
		? "  预演：进行中（隔离环境启动新版本；正式引擎未停）"
		: state.phase === "running" && (state.shadow === null || state.shadow === void 0)
			? "  预演：旧版流程，无预演记录（1.1.x 的状态文件，升级完成后会写新版回执）"
			: isPlainObject(state.shadow)
				? `  预演：${state.shadow.cleanup === "reused" ? "已通过（复用）" : state.shadow.ok === true ? "已通过" : state.shadow.ok === false ? "未通过" : "已跳过"}${Number.isFinite(state.shadow.ms) ? `（${Math.round(state.shadow.ms / 100) / 10}s）` : ""}`
				: "";
	return [
		`待处理更新：${state.currentVersion} → ${state.targetVersion}（通道 ${state.channel}，形态 ${state.form}）`,
		`  阶段：${state.phase}${state.decision ? `，决策：${state.decision}` : "，决策：未决定"}`,
		`  暂存：${state.stagedFile ?? "（未下载）"}`,
		`  时间：${ageMin} 分钟前${state.phase === "running" ? "（running 是中间态：若进程已不在，请用 --status 判定并手动回滚）" : ""}`,
		shadowLine,
		state.lastError ? `  最近错误：${state.lastError}` : "",
		receiptSummary(receipt) === null ? "" : `  ${receiptSummary(receipt)}`
	]
		.filter(Boolean)
		.join("\n");
}

/**
 * 进程内读取自更新状态（1.1.4，A1）——与 `bin/drydock-update.mjs --status` **同源**，一条逻辑两处用：
 *   · 读 `<DSH_HOME>/.drydock/self-update.json`（`readState` 自带坏数据自愈）；
 *   · 陈旧状态（target ≤ 已装版本）按「无待处理更新」投影成 `phase=applied` + `stale=true`（不删文件、不静默改盘）；
 *   · `prompt` / `channel` / `canApply` 全由本模块的纯函数生成，保证 UI、CLI、issue 文案一致。
 *
 * 只读：不写盘、不联网、**不起子进程**（这是 A1 要消掉的 113–243ms/次开销）。
 *
 * @param {object} opts
 * @param {string} opts.dshHome      DSH_HOME（状态文件所在机器级目录）
 * @param {string|null} opts.currentVersion 当前已装版本（用于陈旧判定；读不到可传 null）
 * @param {string|null} [opts.form]  当前宿主形态（web/desktop）；**显式传入**时按它算 `canApply`（CLI 走这条），
 *                                   不传则用状态里记录的形态（更贴合 `decide()` 的裁决口径，host 走这条）
 * @param {object|null} [opts.fsx]   可注入 fs（测试用）
 */
export function readSelfUpdateStatus({ dshHome, currentVersion = null, form = null, fsx = null } = {}) {
	const raw = readState({ dshHome, fsx });
	const state = isStaleState(raw, currentVersion) ? { ...raw, phase: "applied", stale: true } : raw;
	const stateForm = typeof state?.form === "string" && state.form !== "" ? state.form : null;
	const effectiveForm = typeof form === "string" && form !== "" ? form : (stateForm ?? "unknown");
	return {
		dshHome,
		currentVersion,
		form: effectiveForm,
		channel: distTagForForm(effectiveForm),
		canApply: canSelfApply(effectiveForm),
		state,
		// B2：最近一次升级回执（读目录里最新一份；没有就是 null）。给 `--status --json` 与宿主 RPC 用。
		receipt: readLatestReceipt({ dshHome, fsx }),
		// 提示文案按**状态里记录的形态**渲染（与 --status 历史行为一致）：桌面暂存的包不能在网页机器上被渲染成「现在」按钮
		prompt: promptText(state, { canApply: canSelfApply(stateForm ?? effectiveForm) })
	};
}

/**
 * 后台 worker：真正执行更新流程（B2 后的固定顺序）：
 *
 *   校验暂存包 → ① 引擎健康探测 → ② **phase 0 活跃 turn 探测**（active/unknown 默认拒绝，
 *   `--force-restart` 才继续并写 `bypass`）→ ③ **phase 1 shadow boot**（隔离 home/端口起新版本；
 *   失败/超时 → `failed` + 回执，**正式引擎全程未停**）→ ④ 停引擎 → ⑤ 装包 → ⑥ 起+健康
 *   （失败回滚，旧语义不变）→ ⑦ 写回执（`drydock-update-receipt/1`）。
 *
 * 全部动作可注入（`run` / `stopEngine` / `startEngine` / `health` / `detectActiveTurns` / `shadowBoot` /
 * `writeReceipt` / `now` / `fsx`），所以单测能在无网络、无 pnpm、无真实进程、无真 zstd 的情况下
 * 跑完整个状态机并断言顺序/回执。
 */
export async function runWorker({
	state,
	dshHome,
	profileDir,
	dshCmd = "dsh",
	deps = {},
	log = () => {}
} = {}) {
	const {
		run = defaultRun,
		stopEngine = null,
		startEngine = null,
		health = null,
		waitForEngine = null,
		writeState: write = (s) => writeState(s, { dshHome }),
		detectActiveTurns: detectTurns = null,
		shadowBoot = null,
		shadowTimeoutMs = DEFAULT_SHADOW_TIMEOUT_MS,
		shadowHome = null,
		shadowDshBin = null,
		skipShadow = false,
		alreadyTested = false,
		forceRestart = false,
		receiptMode = "write",
		writeReceipt: writeReceiptFile = null,
		now = Date.now,
		fsx = null,
		// 1.3.2（issue #28）：维护意图（<profile>/.drydock/engine-intent.json），看门狗在窗口内让路；
		// worker 异常消失后看门狗按 maintenanceInflightMs 过期接管拉起。写失败只记录不影响升级。
		writeEngineIntent: writeIntentImpl = (profileDir, payload) => writeEngineIntentFile(profileDir, payload),
		releaseEngineIntent: releaseIntentImpl = (profileDir) => releaseEngineIntentFile(profileDir, { source: "self-update" })
	} = deps;

	const steps = [];
	const startedMs = atOf(now);
	const record = (name, ok, detail) => {
		steps.push({ name, ok, at: isoOf(atOf(now)), detail: detail === void 0 ? null : detail });
		log(`  ${ok ? "✓" : "✘"} ${name}${detail ? ` — ${detail}` : ""}`);
	};

	if (!isPlainObject(state)) return { ok: false, code: "no-state", message: "没有待处理更新", steps };
	if (!canSelfApply(state.form)) return { ok: false, code: "desktop-delegated", message: "桌面形态不自己装（profile 由官方应用独占）", steps };

	/**
	 * 1.3.2（issue #28）：维护意图（看门狗让路/过期接管）。
	 * 只在真正要停正式引擎时写 `maintenance`（预演期间引擎还活着，不该让路）；
	 * 停引擎前写 → 停引擎 → 安装/回滚 → 拉起成功后写 `start`；失败/异常收尾 `releaseIntent()` 写 releasedAt。
	 * 写失败不影响升级（看门狗只认 intent 文件）。
	 */
	let intentWritten = false;
	const writeIntent = (action, extra = {}) => {
		try {
			const ok = writeIntentImpl(profileDir, { action, source: "self-update", at: isoOf(atOf(now)), ...extra });
			if (action === "maintenance") intentWritten = true;
			return ok !== false;
		} catch (error) {
			log(`  ⚠ 写引擎意图失败（不影响升级）：${msgOf(error)}`);
			return false;
		}
	};
	const releaseIntent = ({ reason = null } = {}) => {
		if (!intentWritten) return false;
		try {
			const ok = releaseIntentImpl(profileDir);
			return ok !== false;
		} catch (error) {
			log(`  ⚠ 释放引擎意图失败（看门狗将按过期窗口接管）：${msgOf(error)}`);
			return false;
		}
	};

	const current = { ...state, phase: "running", startedAt: isoOf(startedMs), steps: [] };
	// W-7：`--now` 已经把 running 写进状态后才拉起 worker；worker 再写一次同样的 running 是重复 IO。
	// 只有状态还不是 running（例如 --rollback 直接调 runWorker）才落第一次盘。
	if (state.phase !== "running") write(current);

	// 回执（B2）：字段与方案 §3.5.4（5）一致；路径/凭据在 writeReceipt 里脱敏
	const receipt = {
		schema: RECEIPT_SCHEMA,
		id: receiptId(now),
		from: strOrNull(state.currentVersion),
		to: strOrNull(state.targetVersion),
		channel: strOrNull(state.channel),
		form: strOrNull(state.form),
		startedAt: isoOf(startedMs),
		finishedAt: null,
		downtimeMs: null,
		activeTurn: null,
		bypass: null,
		shadow: { ok: null, ms: null, port: null, cleanup: null },
		steps: [],
		rollback: { applied: false, to: null, ok: null },
		evidence: evidenceOf(state),
		exitCode: null
	};
	let engineStopped = false;
	let stopMark = null;
	let receiptFileWritten = null;

	const finishReceipt = async (exitCode) => {
		receipt.exitCode = exitCode;
		receipt.finishedAt = isoOf(atOf(now));
		receipt.steps = steps.map((step) => ({ name: String(step.name), ok: step.ok === true, at: step.at }));
		receipt.downtimeMs = engineStopped === true && stopMark !== null ? Math.max(0, Math.round(atOf(now) - stopMark)) : 0;
		if (receiptMode === "none") return receipt;
		try {
			if (typeof writeReceiptFile === "function") {
				const written = await writeReceiptFile(receipt);
				if (isPlainObject(written) && written.ok === false) log(`  ⚠ 回执写失败（不影响升级结论）：${written.error ?? "未知原因"}`);
			} else {
				const written = writeReceipt(receipt, { dshHome, fsx });
				if (written.ok !== true) log(`  ⚠ 回执写失败（不影响升级结论）：${written.error ?? "未知原因"}`);
				else receiptFileWritten = written.file;
			}
		} catch (error) {
			log(`  ⚠ 回执写失败（不影响升级结论）：${msgOf(error)}`);
		}
		return receipt;
	};

	/** 失败收尾：写 failed 状态 + 回执，返回统一形状（不抛）。 */
	const fail = async ({ code, message, lastError = null, rollback = null }) => {
		if (rollback !== null) receipt.rollback = { applied: true, to: strOrNull(rollback.version), ok: rollback.ok === true };
		await finishReceipt(1);
		write({
			...current,
			phase: "failed",
			...(lastError === null ? {} : { lastError }),
			...(rollback === null ? {} : { rollback }),
			steps,
			shadow: receipt.shadow,
			...(receipt.bypass === null ? {} : { bypass: receipt.bypass }),
			...(receiptMode === "write" ? { receiptId: receipt.id } : {})
		});
		// 1.3.2（issue #28）：维护意图收尾。失败也要释放，看门狗才能在引擎没被拉起时接管；
		// 正常成功/回滚成功另有 release（成功路径见下方 applied 分支）。
		try { releaseIntent({ reason: "failed" }); } catch { /* 意图释放失败不影响升级结论 */ }
		return { ok: false, code, message, steps, rollback, receipt };
	};

	const target = state.stagedFile;
	if (typeof target !== "string" || target === "") {
		record("检查暂存包", false, "没有 stagedFile（--fetch 没成功？）");
		return await fail({ code: "no-staged-file", message: "缺少暂存包", lastError: "缺少暂存包" });
	}
	// B-01：安装目标（暂存 tgz 路径 / `dsh-drydock@<version>`）会作为 `dsh plugin ... add` 的参数 ——
	// 拒绝控制字符、`"`、`%`；`dsh-drydock@<version>` 的版本段必须是白名单 semver。
	if (!isSafeInstallTarget(target)) {
		record("检查暂存包", false, `安装目标含非法字符：${JSON.stringify(target)}`);
		return await fail({ code: "bad-install-target", message: "安装目标含非法字符（版本号或暂存路径不合法），已中止", lastError: "bad-install-target" });
	}

	// ① 引擎是否在跑（决定后面要不要拉起来）
	let engineWasRunning = false;
	if (typeof health === "function") {
		try {
			const r = await health();
			engineWasRunning = r === true || (isPlainObject(r) && r.ok === true);
		} catch {
			engineWasRunning = false;
		}
	}
	record("探测引擎状态", true, engineWasRunning ? "在跑" : "未运行");

	// ② phase 0：活跃 turn 探测（fail-closed：active/unknown 默认都拒绝）
	let turn = null;
	if (typeof detectTurns === "function") {
		try {
			turn = await detectTurns({ dshHome, profileDir });
		} catch (error) {
			turn = { state: "unknown", reason: `探测抛错：${msgOf(error)}` };
		}
	} else {
		try {
			const mod = await import("./active-turn.mjs");
			turn = await mod.detectActiveTurns({ dshHome });
		} catch (error) {
			turn = { state: "unknown", reason: `活跃 turn 探测模块不可用：${msgOf(error)}` };
		}
	}
	const turnState = isPlainObject(turn) && typeof turn.state === "string" ? turn.state : "unknown";
	const turnReason = isPlainObject(turn) && typeof turn.reason === "string" && turn.reason !== "" ? turn.reason : null;
	receipt.activeTurn = { state: turnState, reason: turnReason === null ? null : scrubReceipt(turnReason, { dshHome }) };
	record("探测活跃 turn", turnState === "idle", turnState === "idle" ? "没有进行中的 turn" : `${turnState}${turnReason === null ? "" : `：${turnReason}`}`);
	const forced = forceRestart === true || state.forceRestart === true;
	if (turnState !== "idle") {
		const pre = nowPreflight({ turn, forceRestart: forced });
		if (!pre.ok) {
			const message = turnState === "active"
				? "检测到正在进行的 turn：现在升级要停引擎，会打断它（正式引擎未停）。等它结束，或加 --force-restart 显式打断。"
				: `无法确认是否有活跃 turn（${turnReason ?? "未知原因"}）：按 fail-closed 不自动升级（正式引擎未停）。确认没有任务时加 --force-restart。`;
			return await fail({ code: pre.code, message, lastError: message });
		}
		receipt.bypass = pre.bypass;
		record("活跃 turn 已显式绕过", true, `bypass=${pre.bypass}（--force-restart）`);
	}

	// ③ phase 1：shadow boot —— 新版本先在隔离 home/端口完整起一次；失败/超时都不碰正式引擎
	// 1.2.5（P1-1/W-1）：宿主在本进程启动前刚做过同一 spec 的预演并通过（≤10 分钟）时，
	// 仅在 `--already-tested` 显式标志 + `testResult` 校验通过才复用；否则一律 fail-closed 重跑。
	// 1.2.5 安全修复 B-02：`state.testResult` 与 `state.skipShadow` 都写在同用户可改的 JSON 里，不可自证：
	//   · `--already-tested` 不再能跳过 Phase 1（进程内没有可验证的预演凭证 → 一律重跑）；
	//   · 跳过预演只认本次调用显式传入的 `skipShadow`（CLI 的 `--skip-shadow`），不信持久化的 state.skipShadow。
	const requestedSkip = skipShadow === true;
	if (alreadyTested === true) {
		record("预演新版本", true, "--already-tested 已忽略：持久化 testResult 不可信、进程内没有预演凭证，照常重跑隔离预演");
	}
	if (requestedSkip) {
		receipt.shadow = { ok: null, ms: 0, port: null, cleanup: "skipped" };
		record("预演新版本", true, "已显式跳过（--skip-shadow）：本次没有证明新版本能启动");
	} else {
		current.phase = "shadowing";
		write(current);
		let runner = shadowBoot;
		if (typeof runner !== "function") {
			try {
				const mod = await import("./shadow-boot.mjs");
				runner = mod.runShadowBoot;
			} catch {
				runner = null;
			}
		}
		if (typeof runner !== "function") {
			return await fail({
				code: "shadow-unavailable",
				message: "预演模块不可用（lib/shadow-boot.mjs 加载失败）：未做预演，正式引擎未停",
				lastError: "预演模块不可用"
			});
		}
		const shadowMark = atOf(now);
		let shadowResult = null;
		try {
			shadowResult = await runner({
				spec: target,
				timeoutMs: Number.isFinite(shadowTimeoutMs) && shadowTimeoutMs > 0 ? shadowTimeoutMs : DEFAULT_SHADOW_TIMEOUT_MS,
				keep: false,
				...(shadowHome === null ? {} : { dshHome: shadowHome }),
				...(typeof shadowDshBin === "string" && shadowDshBin !== "" ? { dshBin: shadowDshBin } : {})
			});
		} catch (error) {
			shadowResult = { ok: false, reason: `预演抛错：${msgOf(error)}` };
		}
		const elapsed = Math.max(0, Math.round(atOf(now) - shadowMark));
		receipt.shadow = {
			ok: isPlainObject(shadowResult) && shadowResult.ok === true,
			ms: isPlainObject(shadowResult) && Number.isFinite(shadowResult.ms) ? Math.round(shadowResult.ms) : elapsed,
			port: isPlainObject(shadowResult) && Number.isInteger(shadowResult.port) ? shadowResult.port : null,
			cleanup: shadowCleanupOf(shadowResult)
		};
		const timedOut = isPlainObject(shadowResult) && (shadowResult.timedOut === true || /超时|预算|timeout/i.test(String(shadowResult.reason ?? "")));
		const shadowReason = isPlainObject(shadowResult) && typeof shadowResult.reason === "string" && shadowResult.reason !== "" ? shadowResult.reason : null;
		if (receipt.shadow.ok !== true) {
			record("预演新版本", false, `${timedOut ? "超时" : "失败"}：${shadowReason ?? "未知原因"}`);
			const message = timedOut
				? "预演超时：没能在预算内证明新版本可启动。正式引擎**未停**（要跳过预演请显式加 --skip-shadow）。"
				: `预演失败（正式引擎未停）：${shadowReason ?? "未知原因"}`;
			return await fail({ code: timedOut ? "shadow-timeout" : "shadow-failed", message, lastError: message });
		}
		record("预演新版本", true, `通过（${(receipt.shadow.ms / 1000).toFixed(1)}s，端口 ${receipt.shadow.port ?? "?"}，清理 ${receipt.shadow.cleanup ?? "?"}）`);
		current.phase = "running";
		write(current);
	}

	// ③.5 停引擎前复核活跃 turn（W-8）：隔离预演可能跑几十秒，期间用户可能已经开了新 turn。
	// 预演前那次探测不能代表「现在」；这一步必须发生在 stopEngine 之前（正式引擎还没停，拒绝零代价）。
	if (!requestedSkip) {
		let lateTurn = null;
		if (typeof detectTurns === "function") {
			try {
				lateTurn = await detectTurns({ dshHome, profileDir });
			} catch (error) {
				lateTurn = { state: "unknown", reason: `探测抛错：${msgOf(error)}` };
			}
		} else {
			try {
				const mod = await import("./active-turn.mjs");
				lateTurn = await mod.detectActiveTurns({ dshHome });
			} catch (error) {
				lateTurn = { state: "unknown", reason: `活跃 turn 探测模块不可用：${msgOf(error)}` };
			}
		}
		const lateState = isPlainObject(lateTurn) && typeof lateTurn.state === "string" ? lateTurn.state : "unknown";
		const lateReason = isPlainObject(lateTurn) && typeof lateTurn.reason === "string" && lateTurn.reason !== "" ? lateTurn.reason : null;
		record("停引擎前复核活跃 turn", lateState === "idle", lateState === "idle" ? "没有进行中的 turn" : `${lateState}${lateReason === null ? "" : `：${lateReason}`}`);
		if (lateState !== "idle") {
			const latePre = nowPreflight({ turn: lateTurn, forceRestart: forced });
			if (!latePre.ok) {
				receipt.activeTurn = { state: lateState, reason: lateReason === null ? null : scrubReceipt(lateReason, { dshHome }) };
				const message = lateState === "active"
					? "预演期间出现了新的活跃 turn：现在停引擎会打断它（正式引擎未停）。等它结束，或加 --force-restart 显式打断。"
					: `预演后无法确认是否有活跃 turn（${lateReason ?? "未知原因"}）：按 fail-closed 不自动升级（正式引擎未停）。确认没有任务时加 --force-restart。`;
				return await fail({ code: latePre.code, message, lastError: message });
			}
			if (receipt.bypass === null) receipt.bypass = latePre.bypass;
			record("活跃 turn 已显式绕过", true, `bypass=${latePre.bypass}（停引擎前复核，--force-restart）`);
		}
	}

	// ④ 停引擎（必须成功，否则装包会撞文件锁）
	// 1.3.2（issue #28）：停引擎前写维护意图 maintenance → 看门狗在窗口内让路、不抢拉；
	// worker 异常消失/超时后看门狗按 maintenanceInflightMs 过期接管拉起。
	// 只有真的调用 stopEngine 才写（没 stopEngine 注入的纯状态机/测试不写盘）。
	if (typeof stopEngine === "function") {
		writeIntent("maintenance", { reason: `安装 ${state.targetVersion}（${state.currentVersion} → ${state.targetVersion}）` });
	}
	stopMark = atOf(now);
	if (typeof stopEngine === "function") {
		try {
			const r = await stopEngine(profileDir);
			const ok = r === true || (isPlainObject(r) && r.ok === true);
			record("停止引擎", ok, isPlainObject(r) ? r.message ?? null : null);
			if (ok) engineStopped = true;
			if (!ok && engineWasRunning) {
				return await fail({ code: "stop-failed", message: "停止引擎失败，已中止（未安装任何东西）", lastError: "停止引擎失败" });
			}
		} catch (error) {
			record("停止引擎", false, msgOf(error));
			return await fail({ code: "stop-failed", message: "停止引擎抛错，已中止", lastError: `停止引擎抛错：${msgOf(error)}` });
		}
	}

	// ⑤ 装新包（唯一改 profile 的动作；失败即回滚）
	// 1.3.2（issue #28）：注入的 run 可能抛（真实 defaultRun 不会），也必须走回滚+恢复引擎，不能逃出 worker。
	let install;
	try {
		install = await run(dshCmd, pluginAddArgs({ profileDir, target }));
	} catch (error) {
		install = { ok: false, code: error && typeof error.code === "number" ? error.code : -1, output: msgOf(error) };
	}
	const installTail = typeof install.output === "string" ? install.output.trim().slice(-600) : "";
	record("安装新版本", install.ok, install.ok ? null : `退出码 ${install.code}${installTail ? `：${installTail}` : ""}`);
	if (!install.ok) {
		const rollback = await rollbackTo({ run, dshCmd, profileDir, version: state.currentVersion, log, record });
		// 1.3.2（issue #28）：旧行为只回滚文件、不拉引擎 → 升级失败后用户看到「打不开」。
		// 回滚失败（撞锁）也要尽力把当前已装版本拉起来（本次 1.3.1 文件是完整的，拉起即可）。
		await restoreEngine({ startEngine, profileDir, record, log });
		return await fail({ code: "install-failed", message: "安装新版本失败", lastError: `安装失败（退出码 ${install.code}）`, rollback });
	}

	// ⑥ 拉起并等健康
	if (typeof startEngine === "function") {
		try {
			// 1.2.5（P1-6/W-9）：不等两层。`startEngine` 自己已经等端口就绪（enginectl.waitForEngine，最多 20s）；
			// 旧代码再调一次 `waitForEngine` 是第二层等待——引擎不健康时要白等 ~40s 才回滚。
			// 健康检查以 `startEngine` 的返回为准：ok===false 即不健康 → 回滚。
			const started = await startEngine(profileDir);
			const ok = isPlainObject(started) ? started.ok !== false : true;
			const healthy = ok;
			record("重启引擎", ok, isPlainObject(started) ? started.message ?? null : null);
			if (!ok) {
				const rollback = await rollbackTo({ run, dshCmd, profileDir, version: state.currentVersion, log, record });
				await restoreEngine({ startEngine, profileDir, record, log });
				return await fail({ code: "unhealthy", message: "新版本启动后健康检查失败，已回滚", lastError: "重启后健康检查失败", rollback });
			}
		} catch (error) {
			record("重启引擎", false, msgOf(error));
			// 1.1.3 修：重启**抛错**时也必须回滚（旧行为直接落 failed，把用户留在「新版已装、引擎停着」的状态）
			const rollback = await rollbackTo({ run, dshCmd, profileDir, version: state.currentVersion, log, record });
			await restoreEngine({ startEngine, waitForEngine, profileDir, record, log });
			return await fail({ code: "start-failed", message: "重启抛错，已回滚并尝试拉起旧版本", lastError: `重启抛错：${msgOf(error)}`, rollback });
		}
	}

	// ⑦ 完成：写回执 + applied；维护意图收尾为 start（看门狗看到引擎健康即 recovered）
	writeIntent("start", { reason: "自更新完成" });
	record("完成", true, `${state.currentVersion} → ${state.targetVersion}`);
	await finishReceipt(0);
	write({
		...current,
		phase: "applied",
		finishedAt: isoOf(atOf(now)),
		steps,
		shadow: receipt.shadow,
		...(receipt.bypass === null ? {} : { bypass: receipt.bypass }),
		...(receiptMode === "write" ? { receiptId: receipt.id } : {})
	});
	return { ok: true, code: "applied", message: `已升级到 ${state.targetVersion}`, steps, receipt };
}

/** 预演清理结果归一成回执里的 `cleanup` 词表：removed / kept / leftover（读不懂就是 null）。 */
function shadowCleanupOf(result) {
	if (!isPlainObject(result) || !isPlainObject(result.cleanup)) return null;
	if (result.cleanup.kept === true) return "kept";
	if (result.cleanup.ok === true) return "removed";
	return "leftover";
}

/** 回执里的证据引用（A4 会在 state 上写 `evidence:{file,verdict}`；没有就是 null）。 */
function evidenceOf(state) {
	const evidence = isPlainObject(state?.evidence) ? state.evidence : null;
	const file = typeof evidence?.file === "string" && evidence.file !== "" ? evidence.file : (typeof state?.evidenceFile === "string" && state.evidenceFile !== "" ? state.evidenceFile : null);
	const verdict = typeof evidence?.verdict === "string" && evidence.verdict !== "" ? evidence.verdict : (typeof state?.evidenceVerdict === "string" && state.evidenceVerdict !== "" ? state.evidenceVerdict : null);
	return file === null && verdict === null ? null : { file, verdict };
}

/**
 * 回滚之后把引擎重新拉起来（尽力而为，失败只记录不抛）。
 * 不这么做的话，回滚只把**文件**退回去、引擎还停着 —— 用户看到的是「升级失败 + 打不开」。
 */
async function restoreEngine({ startEngine, profileDir, record, log }) {
	if (typeof startEngine !== "function") return;
	try {
		// 1.2.5（P1-6/W-9）：与正式重启同理，只等 startEngine 一层（它内部已等端口就绪）。
		const started = await startEngine(profileDir);
		const ok = isPlainObject(started) ? started.ok !== false : true;
		record("回滚后拉起引擎", ok, isPlainObject(started) ? started.message ?? null : null);
		if (!ok) log("  ⚠ 回滚后引擎仍未就绪：请用 3081 兜底页 / `npx dsh-drydock-boot` 手动拉起");
	} catch (error) {
		record("回滚后拉起引擎", false, error instanceof Error ? error.message : String(error));
		log("  ⚠ 回滚后拉起引擎抛错：请用 3081 兜底页 / `npx dsh-drydock-boot` 手动拉起");
	}
}

/**
 * 把 `lib/enginectl.mjs` 的启停函数适配成 `runWorker` 需要的形状（1.1.3 修）。
 *
 * `runWorker` 按**位置**把 `profileDir` 传给 `stopEngine` / `startEngine`；
 * 而 `enginectl.startEngine` 收的是**选项对象** `{profileDir, ...}`。直接透传时它会拿到一个字符串，
 * 解构出 `profileDir: undefined` → 内部 `join(undefined, ...)` 抛
 * `The "path" argument must be of type string. Received undefined`，
 * 表现为「装完新版本、重启抛错、引擎停着」。这里统一包装，并支持「只装不重启」。
 *
 * @param {{startEngine?: Function, stopEngine?: Function, waitForEngine?: Function, engineHealth?: Function, noRestart?: boolean}} [options]
 * @returns {{stopEngine?: Function, startEngine?: Function, waitForEngine?: Function, health?: Function}}
 */
export function engineDeps({ startEngine = null, stopEngine = null, waitForEngine = null, engineHealth = null, noRestart = false, port = null } = {}) {
	const portArg = Number.isInteger(port) && port > 0 ? port : null;
	const deps = {};
	if (typeof stopEngine === "function") deps.stopEngine = (profileDir) => stopEngine(profileDir, portArg === null ? void 0 : { port: portArg });
	if (typeof engineHealth === "function") deps.health = () => engineHealth(portArg === null ? void 0 : portArg);
	if (noRestart !== true) {
		if (typeof startEngine === "function") deps.startEngine = (profileDir) => startEngine({ profileDir, ...(portArg === null ? {} : { port: portArg }) });
		if (typeof waitForEngine === "function") deps.waitForEngine = () => waitForEngine(portArg === null ? void 0 : portArg);
	}
	return deps;
}

async function rollbackTo({ run, dshCmd, profileDir, version, log, record }) {
	log(`  ↩ 回滚到 ${version}`);
	// B-01：回滚版本来自状态文件（可被本机改写）—— 拼进 `dsh-drydock@<version>` 前先过白名单。
	if (!isSafeVersion(version)) {
		record("回滚", false, `回滚版本号不合法（只允许 semver 字符集）：${JSON.stringify(version ?? null)}`);
		return { ok: false, version: version ?? null, code: -3 };
	}
	// 1.3.2（issue #29）：回滚安装同样只装本平台可选包（--os/--cpu/--prefer-offline）。
	// 1.3.2（issue #28）：回滚的 run 抛错（锁超时/进程被杀）必须被收住 → 返回 {ok:false}，
	// 让调用方继续走 restoreEngine；旧行为会让异常逃出 runWorker，引擎停在「已停」状态。
	let r;
	try {
		r = await run(dshCmd, pluginAddArgs({ profileDir, target: `dsh-drydock@${version}` }));
	} catch (error) {
		const message = msgOf(error);
		record("回滚", false, `回滚执行抛错：${message}`);
		return { ok: false, version, code: error && typeof error.code === "string" ? error.code : 1, error: message };
	}
	const tail = typeof r.output === "string" ? r.output.trim().slice(-600) : "";
	record("回滚", r.ok, r.ok ? version : `退出码 ${r.code}${tail ? `：${tail}` : ""}`);
	return { ok: r.ok, version, code: r.ok ? 0 : r.code };
}

/**
 * 状态是否已「过期」：目标版本 ≤ 当前已装版本。
 *
 * 2026-11-29 实测：用显式版本直装把 profile 升到 1.1.0 之后，`.drydock/self-update.json`
 * 里仍留着早先失败的 pending/failed 记录（target=1.1.0、current=1.1.0-desktop.3），
 * 3080 管理台因此继续提示「1.1.0-desktop.3 → 1.1.0」。陈旧状态必须按"无待处理更新"处理，
 * 否则用户会被永远提示一个已经装好的版本。
 *
 * 2026-11-30 修（1.1.3）：`running` 且**刚起步**（默认 10 分钟内）不算陈旧 ——
 * 否则「装完新版本、还没重启完」的那个窗口里，状态会被误报成 applied，
 * UI 在重启/回滚尚未完成时就显示「已是最新」。只有久拖不动的 running（worker 崩了）才判陈旧。
 */
export function isStaleState(state, currentVersion, { now = Date.now(), runningGraceMs = 10 * 60 * 1000 } = {}) {
	if (state === null || typeof state !== "object") return false;
	// 1.2.0（B2）：shadowing 与 running 同属「刚起步的中间态」，同一个宽限期判定
	if (!["pending", "running", "shadowing", "failed"].includes(state.phase)) return false;
	if (state.phase === "running" || state.phase === "shadowing") {
		const started = Date.parse(typeof state.startedAt === "string" ? state.startedAt : "");
		const age = Number.isFinite(started) ? now - started : Infinity;
		if (Number.isFinite(age) && age >= 0 && age < runningGraceMs) return false;
	}
	const target = typeof state.targetVersion === "string" ? state.targetVersion : "";
	const current = typeof currentVersion === "string" ? currentVersion : "";
	if (target === "" || current === "") return false;
	return compareVersions(target, current) <= 0;
}


/**
 * `dsh plugin --profile` 只认**profile 名**（如 `web`），不认绝对目录。
 * 2026-11-29 真机失败原因：worker 把 `~/.dsh/profiles/web` 整条路径传给了 `--profile`，
 * dsh 直接报 `dsh: invalid profile name "C:\\...\\profiles\\web"`（安装与回滚都失败）。
 * 这里统一从目录取末段；空值/`profiles`/`.` 这类明显不是 profile 名的值直接抛错，绝不猜。
 */
export function profileNameOf(profileDir) {
	const dir = String(profileDir ?? "").trim();
	if (dir === "") throw new Error("profileDir 为空，无法推导 profile 名");
	const name = basename(dir.replace(/[\\/]+$/, ""));
	if (name === "" || name === "." || name === ".." || name === "profiles" || name === "node_modules") {
		throw new Error(`无法从 ${dir} 推导合法的 profile 名（dsh plugin --profile 需要的是 web / desktop 这样的名字）`);
	}
	return name;
}


/**
 * Windows cmd.exe 单参数安全引用（1.2.5 安全修复 B-01）：
 *   · 拒 NUL / CR / LF / `"`（会破坏引号配对）；· 拒 `%`（cmd 在双引号内仍展开 `%VAR%`）；
 *   · 只在含空白或 cmd 元字符 `& | < > ^ ( )` 时加引号（引号内的这些字符按字面处理）。
 */
export function quoteCmdArg(value) {
	const text = String(value);
	if (/[\0\r\n"]/.test(text)) throw new Error(`参数含引号/换行/NUL，拒绝拼进 cmd 命令行：${JSON.stringify(text)}`);
	if (text.includes("%")) throw new Error(`参数含 %（cmd 在引号内仍会展开环境变量），拒绝拼进 cmd 命令行：${JSON.stringify(text)}`);
	return /[\s&|<>^()]/.test(text) ? `"${text}"` : text;
}

/** 把 `[cmd, ...args]` 拼成 `cmd.exe /d /s /c` 的整条命令（整条再包一层引号，`/s` 会剥掉最外层）。 */
export function windowsCmdSpawnSpec(cmd, args) {
	const parts = [quoteCmdArg(cmd), ...args.map((arg) => quoteCmdArg(arg))];
	return { command: "cmd.exe", args: ["/d", "/s", "/c", `"${parts.join(" ")}"`] };
}

/**
 * 默认子进程执行器：Windows 上 `.cmd` 不能裸 spawn（CVE-2024-27980），统一走 `cmd.exe /d /s /c`；
 * 1.2.5（B-01）：旧实现只按空白/引号加引号，`& | < > ^ ( ) %` 可注入命令 → 现在逐参数安全引用 +
 * `windowsVerbatimArguments`（整条命令自己控制引号配对）；`.exe/.com` 直接 spawn 不经 shell。
 *
 * 1.3.2（issue #28）：超时后**结束整棵进程树并等其死亡**再判失败。
 *   旧实现只 `spawnImpl.kill()` 杀最外层 cmd.exe，`dsh CLI → cmd.exe → pnpm.mjs` 的 node 子进程继续跑，
 *   随后回滚撞同一个 package.json.lock（FILE_LOCK_TIMEOUT）——本次事故的直接根因。
 *   现在：Windows `taskkill /PID <pid> /T /F`；POSIX 进程组 `detached: true` + `process.kill(-pid, 'SIGKILL')`；
 *   等待有上限（{@link KILL_TREE_GRACE_MS}，总上界 taskkill 15s + grace 5s），无论如何都会以 `{ok:false,code:-2}` 收尾。
 * 可注入 `spawn` / `killTree` / `isAlive` / `graceMs`（测试用；不注入就用真实实现）。
 */
export function defaultRun(cmd, args, {
	cwd = process.cwd(),
	timeoutMs = 300000,
	spawn = null,
	killTree = null,
	isAlive = null,
	graceMs = KILL_TREE_GRACE_MS,
	platform = process.platform,
	sleep = null
} = {}) {
	return new Promise((resolvePromise) => {
		const isWin = platform === "win32";
		const spawnFn = typeof spawn === "function" ? spawn : nodeSpawn;
		let spawnImpl;
		try {
			if (isWin && !/\.(?:exe|com)$/i.test(String(cmd))) {
				const spec = windowsCmdSpawnSpec(cmd, args);
				spawnImpl = spawnFn(spec.command, spec.args, {
					cwd,
					windowsHide: true,
					windowsVerbatimArguments: true,
					stdio: ["ignore", "pipe", "pipe"]
				});
			} else {
				// POSIX：detached → 自成进程组，超时可 process.kill(-pid, 'SIGKILL') 整组结束。
				// Windows 的 .exe/.com 直接 spawn（不经 cmd）；detached 在 Windows 无害但不需要。
				spawnImpl = spawnFn(cmd, args, { cwd, windowsHide: true, detached: !isWin, stdio: ["ignore", "pipe", "pipe"] });
			}
		} catch (error) {
			// 参数含非法字符（`%` / 引号 / 换行）→ 拒绝执行，不把元字符交给 shell
			resolvePromise({ ok: false, code: -3, output: `拒绝执行（参数不合法）：${error instanceof Error ? error.message : String(error)}` });
			return;
		}
		let done = false;
		let output = "";
		let timeoutHandle = null;
		const append = (chunk) => {
			output += String(chunk);
			// 只留尾部（诊断用）：命令失败时把真实报错带进 self-update.json / worker 日志，而不是只有一个退出码
			if (output.length > 16384) output = output.slice(-8192);
		};
		spawnImpl.stdout?.setEncoding?.("utf8");
		spawnImpl.stderr?.setEncoding?.("utf8");
		spawnImpl.stdout?.on?.("data", append);
		spawnImpl.stderr?.on?.("data", append);
		const finish = (code) => {
			if (done) return;
			done = true;
			if (timeoutHandle !== null) clearTimeout(timeoutHandle);
			resolvePromise({ ok: code === 0, code, output: output.trim().slice(-4000) });
		};
		spawnImpl.on?.("error", () => finish(-1));
		spawnImpl.on?.("exit", (code) => finish(code === null ? -1 : code));
		timeoutHandle = setTimeout(() => {
			if (done) return;
			// 1.3.2（issue #28）：超时 → 结束整棵进程树并等它真正死掉（有上限）→ 再判失败。
			const pid = spawnImpl.pid;
			if (!Number.isInteger(pid) || pid <= 0) {
				try { spawnImpl.kill?.(); } catch { /* 已退出 */ }
				finish(-2);
				return;
			}
			// 先关闭管道，避免孙进程持有 stdout/stderr 句柄把 exit/close 事件无限挂住（Windows 上 handle 继承会让父等不到 exit）
			try { spawnImpl.stdout?.destroy?.(); spawnImpl.stderr?.destroy?.(); } catch { /* 忽略 */ }
			reapProcessTree(pid, {
				graceMs,
				...(typeof killTree === "function" ? { killTreeImpl: killTree } : {}),
				...(typeof isAlive === "function" ? { isAlive } : {}),
				platform,
				...(typeof sleep === "function" ? { sleep } : {})
			}).finally(() => finish(-2));
		}, timeoutMs);
	});
}

/** Windows 命令行参数引用（WMI Create 只接一个 CommandLine 字符串）。 */
function winQuoteArg(value) {
	const text = String(value);
	return /[\s"]/.test(text) ? `"${text.replace(/"/g, '\\"')}"` : text;
}

/** PowerShell 单引号字面量转义。 */
function psSingleQuote(value) {
	return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * Windows：经 WMI `Win32_Process.Create` 起进程（由 WmiPrvSE 持有，子进程**不属于**当前进程的 Job Object）。
 * 背景（1.2.4 实测）：DSH 在 Windows 用 Job Object（KILL_ON_JOB_CLOSE）执行工具子进程；若 `--now` 是由
 * 工具命令（或 Job 内的子进程）拉起的，worker 即便 `detached:true` 也仍继承该 Job，引擎一停 Job 句柄关闭
 * → worker 被连带杀掉，3080 停在「stopping」直到看门狗把旧版拉回来。WMI 创建出的进程在 Job 之外，能活到
 * 预演→停引擎→装→重启全程结束。会话仍落在当前交互会话（Session 1），环境变量正常（PATH 含 node）。
 */
function spawnOutsideJobWindows({ selfPath, dshHome, logFile, alreadyTested = false, skipShadow = false }) {
	const args = [selfPath, "--worker", "--home", dshHome];
	if (logFile !== null) args.push("--log", logFile);
	if (alreadyTested === true) args.push("--already-tested");
	if (skipShadow === true) args.push("--skip-shadow");
	const commandLine = [process.execPath, ...args].map(winQuoteArg).join(" ");
	const script = [
		"$ErrorActionPreference = 'Stop'",
		`$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${psSingleQuote(commandLine)}; CurrentDirectory = ${psSingleQuote(dshHome)} }`,
		"[pscustomobject]@{ ReturnValue = [int]$r.ReturnValue; ProcessId = [int]$r.ProcessId } | ConvertTo-Json -Compress"
	].join("; ");
	const encoded = Buffer.from(script, "utf16le").toString("base64");
	const stdout = execFileSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], {
		encoding: "utf8",
		windowsHide: true,
		// 1.2.5（P2-4/W-5）：WMI/PowerShell 冷启动实测 0.5–2s；旧值 30s 让 --now 卡 30s 才回退。
		// 8s 内起不来就当场回退 detached spawn（Spawning worker 只需 ~0.1s）。
		timeout: 8000,
		stdio: ["ignore", "pipe", "pipe"]
	});
	const parsed = JSON.parse(String(stdout).trim());
	if (parsed.ReturnValue !== 0 || !Number.isFinite(Number(parsed.ProcessId)) || Number(parsed.ProcessId) <= 0) {
		return { ok: false, error: `WMI Win32_Process.Create 返回 ReturnValue=${parsed.ReturnValue}` };
	}
	return { ok: true, pid: Number(parsed.ProcessId) };
}

/**
 * 起一个**脱离父进程**的 worker（父进程可能是正在被替换的引擎 → 必须 detached）。
 *
 * 1.2.4：Windows 上改走 WMI 创建（脱离 Job Object）；不传注入 `spawn` 时生效。
 * 其它平台 / 测试注入 `spawn` → 仍用 `detached: true` 的 node spawn；WMI 不可用时同样回退到该路径。
 * 返回 `{ ok, pid, via }`（via: "wmi" | "spawn"）。
 */
export function spawnDetachedWorker({ selfPath, dshHome, spawn = null, logFile = null, platform = process.platform, alreadyTested = false, skipShadow = false, log = () => {} }) {
	if (platform === "win32" && spawn === null) {
		try {
			const wmi = spawnOutsideJobWindows({ selfPath, dshHome, logFile, alreadyTested: alreadyTested === true, skipShadow: skipShadow === true });
			if (wmi.ok) return { ok: true, pid: wmi.pid, via: "wmi" };
			log(`⚠ WMI 拉起 worker 未成功（${wmi.error}），回退 detached spawn`);
		} catch (error) {
			/* WMI / PowerShell 不可用 → 回退到普通 detached spawn */
			log(`⚠ WMI 拉起 worker 失败（${msgOf(error)}），回退 detached spawn`);
		}
	}
	const args = [selfPath, "--worker", "--home", dshHome];
	if (logFile !== null) args.push("--log", logFile);
	if (alreadyTested === true) args.push("--already-tested");
	if (skipShadow === true) args.push("--skip-shadow");
	const spawnImpl = spawn ?? nodeSpawn;
	try {
		let out = "ignore";
		if (logFile !== null) {
			mkdirSync(dirname(logFile), { recursive: true });
			out = openSync(logFile, "a");
		}
		const child = spawnImpl(process.execPath, args, { detached: true, stdio: ["ignore", out, out], windowsHide: true });
		child.unref();
		return { ok: true, pid: child.pid ?? null, via: "spawn" };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}
