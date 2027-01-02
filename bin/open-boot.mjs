#!/usr/bin/env node
/**
 * open-boot.mjs — 浏览器访问即触发自检启动（网页启动器 / 3081 常驻入口）。
 *
 * 在 3081 端口提供常驻网页入口：打开 http://127.0.0.1:3081/ →
 * 自动 verify → 有问题自动 fix（隔离坏 bundle）→ 拉起 `dsh web` → 跳转 3080。
 *
 * 设计取舍：
 *  - 1.0.3（安全性能审查 S3/S4/P1/P2）：
 *    · **Host 头校验（S3）**：请求入口只接受 `127.0.0.1:<port>` / `localhost:<port>` / `[::1]:<port>`
 *      （带端口、大小写不敏感），其余 421 JSON —— 挡住"攻击者域名解析到 127.0.0.1 后同源读接口"
 *      的 DNS 重绑定；校验在**路由之前**。
 *    · **统一安全响应头（S4）**：CSP（default-src 'none' + script/style 'unsafe-inline' + connect-src 'self'
 *      + frame-ancestors 'none' + base-uri 'none'）、X-Frame-Options DENY、nosniff、Referrer-Policy
 *      no-referrer，覆盖 sendHtml/sendJson/救援页/404/421；页面内联脚本样式照常可跑。
 *    · **bundles GET 也过 Origin+令牌（S3 附带）**：已装插件清单不再裸奔（页面 api() 本就带令牌）。
 *    · **updates 缓存 + 单飞（P1）**：30 分钟缓存（key=profile，另存 pnpm-lock.yaml 的 mtime+size 失效）、
 *      并发共用 in-flight Promise（不再重复起 pnpm）、`pnpm --version` 成功结果进程内缓存 → 热调用 < 10ms。
 *    · **runPnpm 有界缓冲（P2）**：stdout/stderr 只保末尾 16KB + `<...已截断 N 字节>` 标记，长驻守护不再堆峰值。
 *    · **启动页 log() 改逐行 DOM（S4）**：textContent 追加，不再 innerHTML 拼接。
 *  - 3081 独立入口，无端口争抢（v0.7.0 的 3080 接管模式已移除）。
 *  - **平时隐藏，拉起引擎时弹窗**：常驻守护自身无任何窗口；
 *    只有当引擎（3080）真的不在时，才弹出一个**可见的启动窗口**，
 *    显示 自检 → 修复 → 启动 的进度，结束后按任意键关闭（--no-window 可关掉）。
 *  - 常驻守护用 `--supervise`：只做「端口不可用 → 二次确认 → 隐藏拉起」，
 *    并靠锁端口保证同一时间只有一个守护。
 *  - v0.9.1（审计③ R13 / R7 / L11 / P1-5）：
 *    · **`--uninstall` 卸载闭环（R13）**：按 profile 停本 profile 的守护（`.open-boot.pid` + 锁端口
 *      `port+1000` + 进程镜像三重校验，不过就拒绝且不动别的 profile 的进程、绝不 `taskkill /T` 整棵树）
 *      → 删 `HKCU\...\Run` 下**所有** `DSHWeb*` 值（含历史 `DSHWebRescue`，并打印键名）
 *      → 删 profile 内 `open-boot-*.vbs` shim → 清 `.open-boot.pid`（日志默认保留）；幂等 exit 0。
 *    · **本地写接口防护（L11）**：`POST /api/boot` 与救援写接口三道检查 ——
 *      Origin（为空或同源 `http://127.0.0.1:<port>`，其他 403）/ 一次性令牌（页面 meta
 *      `dsh-pm-token` + 请求头 `X-DSH-PM-Token`，不匹配 401）/ 单飞（并发第二个 409）。
 *      读取类接口（GET /api/status）保持开放，`launcherHealth` 身份握手不受影响。
 *    · **健康留痕（P1-5）**：`--status` 每次都往 `<profile>/health.log` 追加一行
 *      `ISO 时间 OK/FAIL boot=… engine=…`（保留最近 7 天 / 最多 1000 行），控制台新增「最近自检：…」。
 *    · **救援入口与端口分工（R7）**：3081 是唯一网页入口，open-boot 自身提供完整救援能力
 *      （`/rescue` 页面 + `/rescue/api/*`，复用 rescue-daemon 的 handleApi，挂在独立前缀下，
 *      不影响 `/api/status` 的身份语义）；`rescue-daemon` 默认端口改为 3082。端口被占时明确报错，不漂移。
 *  - v0.9.1-rc2（兼容性审计 C-05，high）：
 *    · **弹窗启动不再静默假成功**：命令构造抽成纯函数 `bootWindowPlan()`（macOS 用 `.command` 脚本 +
 *      `open`/`osascript`；Linux 按终端特性给 `--`/`-e` + 兜底链），并**校验子进程退出码/error 事件**
 *      （`launchViaCandidates`/`verifyLauncherExit`），失败逐个记原因后返回 ok:false → 退回静默启动。
 *      旧实现的 `open -a Terminal <shell 命令行>`（open 只接受文件/URL）与 `gnome-terminal -e`
 *      （GNOME 42+ 已移除）在用户机器上直接报错却被告知"已弹出启动窗口"。
 *  - v0.9.0-2（审计③ 修复 L2/L3/L4/L6/L7/L8）：
 *    · 健康判定 = **HTTP 握手 + 身份校验**（裸 TCP 监听器一律判不健康）；
 *      3081 被非本工具进程占用时**明确报错**，不再"假健康"、也不再静默漂移端口。
 *    · 守护补 `uncaughtException/unhandledRejection/exit` 落盘 + 周期性心跳日志；
 *      新增 `--status`（pid 存活 + HTTP 握手 + 端口归属）；`--autostart-status`
 *      同时校验包装脚本存在与守护存活。
 *    · 参数解析修掉 `--wait-ms` 多跳一个 token 的 bug；新增 `--help/--status/--heartbeat-min/--cwd`。
 *    · 引擎/启动器使用**稳定 cwd**（默认用户主目录），不再锁住本包目录。
 *    · 包装 .vbs 改为**运行时自解析路径**（正文纯 ASCII）+ 回读校验，
 *      中文用户名等非 ASCII profile 路径不再乱码。
 *
 * 用法：
 *   node bin/open-boot.mjs [--profile <dir>] [--port <n>] [--dsh <cmd>] [--no-window] [--cwd <dir>]
 *   node bin/open-boot.mjs --ensure         确保 3081 有服务（一次性，供桌面快捷方式用）
 *   node bin/open-boot.mjs --supervise [--interval <秒>] [--heartbeat-min <分钟>] [--quiet]
 *   node bin/open-boot.mjs --status         打印启动器/守护/引擎状态（退出码 0=启动器健康；写 health.log）
 *   node bin/open-boot.mjs --install-autostart | --uninstall-autostart | --autostart-status
 *   node bin/open-boot.mjs --uninstall [--profile <dir>] [--port <n>]   卸载启动器（停守护 + 清自启 + 删 shim + 清 pid）
 *   node bin/open-boot.mjs --help
 *
 * 零新依赖（复用 lib/preflight.mjs 与 lib/enginectl.mjs）。
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createLockServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyProfile, fixProfile, isolateFailedEntries } from "../lib/preflight.mjs";
import { removePatchEntriesFor } from "../lib/patch-clean.mjs";
import { DRYDOCK_FAVICON_LINK, drydockLogoMarkSvg, handleApi as handleRescueApi, rescuePageCsp, rescuePageHtml } from "./rescue-daemon.mjs";
import { entryUrlOf, launcherPortFromEnv, lockPortOf, rescuePortFromEnv } from "../lib/ports.mjs";
import {
	ENGINE_PORT, LAUNCHER_APP, bootWindowPlan, chdirStable, corsPreflightResponse, corsResponseHeaders, createSingleFlight, detectAvailableTerminals, engineHealth,
	guardWriteRequest, isAlive, killTreeForce, launchViaCandidates, launcherHealth, looksLikeProfileDir, newApiToken, portOwner,
	portOwnerProbe, probe, processCommandLine, processImage, processImageProbe, readPidInfo, refreshEnginePid, resolveEngineCwd, startEngineWithQuarantine, stopEngine,
	readEngineLog,
	validateCliValue, validateIntegerValue, validatePortValue, waitForEngine, writeOriginPolicyFromEnv
} from "../lib/enginectl.mjs";
// 1.1.0（2026-11-28）：引擎"外灾"看门狗（纯函数；判定与状态收敛都可在假时钟下单测）。
import {
	WATCHDOG_DEFAULTS, applyHealthCheck, applyStartAttempt, decideWatchdogAction,
	emptyWatchdogState, isOwnLauncherOwner, normalizeWatchdogState, watchdogStatus
} from "../lib/watchdog.mjs";
// 1.1.0：官方 bundle 目录（三分区）+ 核心组件判定，与 3080 管理台同源（不再两页各算一套）。
import { DRYDOCK_LOCKED_CORE_PACKAGES, FALLBACK_HIDDEN_BUNDLES, FALLBACK_OPTIONAL_BUNDLES, bundleNameOf, classifyBundle, isEngineProvidedBundle, officialCatalog } from "../lib/bundles-official.mjs";
// 1.1.0：启动配置快照 + 启动前差异告警（对齐 docs/review/DESIGN_1.0.5_启动配置差异感知.md）
import { captureEngineState, classifyDiff, diffEngineState, engineKeyOf, readBootSnapshot, updateEngineSnapshot, writeBootSnapshot } from "../lib/boot-snapshot.mjs";
// 1.1.0：首启环境探测（把宿主形态写进 `<DSH_HOME>/.drydock/host-profile.json`，供各进程按形态剥离模块）。
import { ensureHostProfile } from "../lib/host-profile.mjs";
// 1.1.0：自更新提醒（只读状态；executing 永远在 bin/drydock-update.mjs 里，不在启动器里）。
import { readState as readSelfUpdateState, resolveDshHome as resolveSelfUpdateHome } from "../lib/self-update.mjs";
// 1.2.0 E2（§3.7.4）：自启自愈 —— 三项校验 / 防抖 / 连续失败停止 / 墓碑，全部在纯模块里判定，
// 本文件只做接线与真实依赖注入（注册表探针、真实 fs、真实时钟）。
import {
	AUTOSTART_HEAL_DEFAULTS, emptyHealState, healStatus,
	normalizeHealState, parseShimTarget, runHealCycle
} from "../lib/autostart-heal.mjs";
// 1.2.0 E1（§3.7.3）：救援层外部化 —— 外置副本的复制 / 三方比对 / 原子刷新 / 清理（fs 与时钟可注入）。
import {
	cleanupExternal, externalRootFor, externalShimPath, externalStatus,
	profileNameOf, profilePathForName, readExternalMarker, refreshExternal, writeExternalMarker
} from "../lib/rescue-external.mjs";
// 1.2.0 A1（§3.1）：last-good 判定（纯模块；快照写不进只记日志，永不拦守护）。
import { maybeCertify } from "../lib/last-good.mjs";
// 1.2.0 A3（§3.3）：崩溃签名表（A1 的 R3 消费；未接 = 「无签名」fail-open）。
import { matchSignatures } from "../lib/crash-signatures.mjs";
// 1.2.0 E3/E4（§3.7.5/6）：备份能力只读探测 + 救援页「数据恢复（外部备份）」区块。
import { detectBackupCapability } from "../lib/backup-detect.mjs";
// 1.2.0 E5：profile 最小快照（4 文件 / 去重 / 20 份；fail-open，绝不阻断启停）。
import { snapshotProfile } from "../lib/profile-snapshot.mjs";
// 1.2.0 体验同步：卸载后置条件与 3080 host 共用同一套判定（目标条件 + 仅新问题才算失败）。
import { collectUninstallBaseline, evaluateUninstall, formatUninstallOutcome, pnpmRemoveArgs } from "../lib/uninstall-verify.mjs";
// 1.3.0（P5 桌面控制面）：desktop profile 的引擎生命周期由桌面应用托管，持锁时 profile 只读。
// 判定集中在 lib/desktop-console.mjs，与 3082 rescue-daemon 共用同一套口径与响应体。
import { desktopConsoleStatus, engineManagementBlock, isDesktopLocked, isDesktopProfile, profileWriteBlock } from "../lib/desktop-console.mjs";
// 1.3.1（P2/P3）：INI 策略。consolePolicy 在 console 入口给出策略拒绝（如 forced-safe→409）；configuredPort 让 [drydock] 的端口配置生效（env/--port 优先）。
import {configuredPort, consolePolicy} from "../lib/dd13-runtime.mjs";

const PROFILE_DEFAULT = join(homedir(), ".dsh", "profiles", "web");
const SELF = fileURLToPath(import.meta.url);
const AUTOSTART_NAME = "DSHWebFront";
/**
 * 自启注册表键。**生产路径 = HKCU Run 键**（下面这条默认值，语义与退出码契约都不变）。
 *
 * `DSH_PM_RUN_KEY` 是**测试注入点**（t10 测试卫生）：套件默认把作用域指向
 * `HKCU\Software\DSHPluginManagerTest\Run-<pid>` 这样的测试专用子键，从而
 * 「默认跑测试绝不动用户的真实自启项」，同时仍然走**完全相同的 reg.exe 代码路径**
 * （作用域判定 / 死指针清理 / 归属未确认 exit 2 的语义一条都不少）。
 * 只接受 `HKCU\` 下的路径 —— 防止被误指向 HKLM/HKCR 等全局位置或畸形键名；
 * 未设该环境变量时行为与历史版本逐字节一致（默认值见下）。
 */
const RUN_KEY = (() => {
	const override = process.env.DSH_PM_RUN_KEY;
	if (typeof override === "string" && /^HKCU\\/i.test(override.trim())) return override.trim();
	return "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
})();
/** 自启注册表值前缀：本工具写过的一律归它管（含历史遗留 `DSHWebRescue`，审计③ R13）。 */
const RUN_VALUE_PREFIX = /^DSHWeb/i;
const SUP_LOG = "open-boot-supervisor.log";
/** P1-5 健康留痕：`--status` 每次追加一行，保留最近 7 天 / 最多 1000 行。 */
const HEALTH_LOG = "health.log";
const HEALTH_MAX_LINES = 1000;
const HEALTH_MAX_AGE_DAYS = 7;
/** R7 端口分工：本启动器 = 唯一网页入口（默认 3081），rescue-daemon = 独立备份入口（默认 3082）。 */
const RESCUE_DAEMON_PORT = rescuePortFromEnv();

function readVersion() {
	try { return JSON.parse(readFileSync(join(dirname(SELF), "..", "package.json"), "utf8")).version || null; }
	catch { return null; }
}

// ── 引擎意图 / 看门狗状态（2026-11-28）────────────────────────────────────────
// 为什么放 profile 下：3081 / 3082 / 看门狗 / 管理台可能在不同进程里动作，
// 需要一份跨进程可见的"用户意图"（start / stop / restart）与"看门狗战绩"。
// 写入一律原子（tmp → rename），坏 JSON 一律当"没有状态"处理，绝不让读状态失败拖垮启动。
const DRYDOCK_STATE_DIR = ".drydock";
const ENGINE_INTENT_FILE = "engine-intent.json";
const WATCHDOG_STATE_FILE = "watchdog.json";
/** 1.2.0 E2：自启自愈状态（防抖 / 连续失败计数 / stopped）与安装标记。 */
const AUTOSTART_HEAL_FILE = "autostart-heal.json";
const AUTOSTART_MARKER_FILE = "autostart-installed.json";
/** 1.2.0 E2：显式卸载墓碑（存在时自愈**不得**复活自启）。 */
const AUTOSTART_TOMBSTONE = "autostart.disabled";

function statePathOf(args, file) {
	return join(args.profile, DRYDOCK_STATE_DIR, file);
}

function writeJsonAtomic(file, value) {
	try {
		mkdirSync(dirname(file), { recursive: true });
		const tmp = `${file}.tmp-${process.pid}`;
		writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
		renameSync(tmp, file);
		return true;
	} catch { return false; }
}

/** 读"引擎意图"：{action:"start"|"stop"|"restart", at, source}。坏数据/缺失 → null。 */
function readEngineIntent(args) {
	const raw = readJsonFile(statePathOf(args, ENGINE_INTENT_FILE));
	if (raw === null || typeof raw !== "object" || typeof raw.action !== "string") return null;
	return { action: raw.action, at: typeof raw.at === "string" ? raw.at : null, source: typeof raw.source === "string" ? raw.source : null };
}

/** 写"引擎意图"。只记事实，不做判定（判定在 lib/watchdog.mjs）。 */
function writeEngineIntent(args, action, extra = {}) {
	return writeJsonAtomic(statePathOf(args, ENGINE_INTENT_FILE), {
		action, at: new Date().toISOString(), source: extra.source ?? null, ...extra
	});
}

function readWatchdogState(args) {
	const raw = readJsonFile(statePathOf(args, WATCHDOG_STATE_FILE));
	return normalizeWatchdogState(raw ?? emptyWatchdogState());
}

function writeWatchdogState(args, state) {
	return writeJsonAtomic(statePathOf(args, WATCHDOG_STATE_FILE), state);
}

/**
 * 看门狗动作：引擎不健康时按 `decideWatchdogAction` 的判定决定是否直达拉起。
 * 直达 = `startEngineWithQuarantine`（与「重启引擎」同一条路，不弹窗、不走 dsh-boot 窗口）——
 * 这正是 2026-11-28 事故里唯一验证过能成功的路径。
 * @returns {Promise<{ok:boolean, skipped:boolean, decision:object, start?:object}>}
 */
async function runWatchdogStart(args) {
	// 1.3.0 P5：desktop profile 的引擎由桌面应用托管——看门狗不拉起、不写状态/意图。
	const managed = engineManagementBlock(args.profile, "看门狗自动拉起引擎");
	if (managed !== null) {
		return { ok: false, skipped: true, decision: null, code: managed.code, message: managed.error };
	}
	const state = readWatchdogState(args);
	const intent = readEngineIntent(args);
	const decision = decideWatchdogAction({ now: Date.now(), engineOk: false, state, intent });
	if (decision.action !== "start") {
		// 只记"值得记"的：观察中/让路/限流；避免每分钟刷日志
		if (decision.action === "rate-limited" || (decision.action === "wait" && decision.retryAt !== null)) {
			supLog(args, `【看门狗】暂不拉起：${decision.reason}`);
		}
		return { ok: false, skipped: true, decision };
	}
	supLog(args, `【看门狗】${decision.reason}；直达启动（不弹窗、不走 dsh-boot）…`);
	let start = null;
	try {
		start = await startEngineWithQuarantine({ profileDir: args.profile, dshCmd: args.dsh, waitMs: args.waitMs, cwd: args.cwd });
	} catch (error) {
		start = { ok: false, message: error instanceof Error ? error.message : String(error) };
	}
	const next = applyStartAttempt(readWatchdogState(args), {
		now: Date.now(), ok: start.ok === true, error: start.ok ? null : start.message, trigger: "watchdog"
	});
	writeWatchdogState(args, next);
	if (start.ok) {
		writeEngineIntent(args, "start", { source: "watchdog" });
		recordStartedSnapshot(args, { ok: true });
		supLog(args, `【看门狗】引擎已自动拉起（pid ${start.pid ?? "?"}）。`);
	} else {
		supLog(args, `【看门狗】自动拉起失败：${String(start.message ?? "").slice(0, 300)}`);
	}
	return { ok: start.ok === true, skipped: false, decision, start };
}

/**
 * 开关表（t24 表驱动解析）：**解析器的唯一事实来源**。每项声明
 *   - `name` / `aliases`：精确匹配的开关名（**大小写敏感**：`--UNINSTALL` 不是已知开关 → 拒绝 + did-you-mean）
 *   - `kind`：`"value"`（需要取值）/ `"mode"`（选择子命令/模式，互斥）/ `"flag"`（普通布尔）
 *   - `validate`：取值校验（返回值见 `lib/enginectl.mjs` 的共享件），所有取值开关都必须声明
 *   - `mode`：模式名（仅 kind="mode"，用于互斥检查）
 *   - `apply(args, value?)`：把解析结果写进 args
 *
 * 解析规则（结构上堵死"静默回落默认目标"这一类，前三次入口分别是 t14-F1 / t18-F1 / t21-F1）：
 *   ① 取值开关的取值 **缺失 / 全空白 / 以 `-` 开头** → 用法错误。最后一类是关键：`--dsh --profile`
 *      以前会把 `--profile` 吞成 `--dsh` 的取值，让后面的开关"凭空消失"、`args.unknown` 保持为空，
 *      于是静默回落到**默认 profile + 3081** 并对全局 `DSHWeb*` 执行删除后报成功。
 *   ② 任何以 `-` 开头且不在表里的 token → **所有模式**一律用法错误 + did-you-mean（不再"警告并忽略"）。
 *   ③ 不以 `-` 开头的 token 是**位置参数**：保留原状 —— 全局子命令拒绝（见 unknownTokenPolicy），
 *      其余模式警告并忽略（可被未知拼写的调用方脚本容忍）。
 *   ④ 取值开关统一支持 `--flag=值` 内联写法（不再只有 `--profile=` 例外）；非取值开关写 `=` → 明确报错。
 *   ⑤ 模式开关互斥：同时出现多个不同模式（`--help` 除外，help 优先）→ 用法错误并列出冲突的开关。
 */
const SWITCH_TABLE = [
	// ---- 取值开关（kind: "value"）：取值必须过共享校验件 ----
	{
		name: "--profile", kind: "value",
		validate: (raw) => validateCliValue(raw, { flag: "--profile", hint: "写法：--profile <目录> 或 --profile=<目录>" }),
		apply: (args, value) => { args.profile = resolve(value.trim()); args.profileExplicit = true; }
	},
	{
		// 1.2.0 E1：外置 .vbs 只用 `--profile-name <名>`（ASCII）表达目标 profile，
		// 运行时按 `DSH_HOME` 或 `~/.dsh` 解析 —— 正文因此不含任何非 ASCII 绝对路径（中文用户名不会乱码）。
		name: "--profile-name", kind: "value",
		validate: (raw) => validateProfileName(raw),
		apply: (args, value) => { args.profileName = value.trim(); args.profile = profilePathForName(args.profileName); }
	},
	{
		// 1.2.0 E1：救援层外置根逃生口（企业环境禁止写 %LOCALAPPDATA% 时用）。
		name: "--external-dir", kind: "value",
		validate: (raw) => validateCliValue(raw, { flag: "--external-dir", hint: "写法：--external-dir <目录> 或 --external-dir=<目录>" }),
		apply: (args, value) => { args.externalDir = resolve(value.trim()); }
	},
	{
		name: "--port", kind: "value",
		validate: (raw) => validatePortValue(raw),
		apply: (args, value) => { args.port = Number(value.trim()); }
	},
	{
		name: "--dsh", kind: "value",
		validate: (raw) => validateCliValue(raw, { flag: "--dsh", hint: "写法：--dsh <命令>，例如 --dsh \"npx dsh\"" }),
		apply: (args, value) => { args.dsh = value.trim(); }
	},
	{
		name: "--cwd", kind: "value",
		validate: (raw) => validateCliValue(raw, { flag: "--cwd", hint: "写法：--cwd <目录>" }),
		apply: (args, value) => { args.cwd = resolve(value.trim()); }
	},
	{
		name: "--interval", kind: "value",
		validate: (raw) => validateIntegerValue(raw, { flag: "--interval", min: 5, max: 86400 }),
		apply: (args, value) => { args.interval = Number(value.trim()); }
	},
	{
		name: "--wait-ms", kind: "value",
		validate: (raw) => validateIntegerValue(raw, { flag: "--wait-ms", min: 1, max: 86400000 }),
		apply: (args, value) => { args.waitMs = Number(value.trim()); }
	},
	{
		name: "--heartbeat-min", kind: "value",
		validate: (raw) => validateIntegerValue(raw, { flag: "--heartbeat-min", min: 1, max: 1440 }),
		apply: (args, value) => { args.heartbeatMin = Number(value.trim()); }
	},
	// ---- 模式开关（kind: "mode"）：互斥 ----
	{ name: "--uninstall", kind: "mode", mode: "uninstall", apply: (args) => { args.uninstall = true; } },
	{ name: "--install-autostart", kind: "mode", mode: "autostart:install", apply: (args) => { args.autostart = "install"; } },
	{ name: "--uninstall-autostart", kind: "mode", mode: "autostart:uninstall", apply: (args) => { args.autostart = "uninstall"; } },
	{ name: "--autostart-status", kind: "mode", mode: "autostart:status", apply: (args) => { args.autostart = "status"; } },
	{ name: "--status", kind: "mode", mode: "status", apply: (args) => { args.status = true; } },
	{ name: "--supervise", kind: "mode", mode: "supervise", apply: (args) => { args.supervise = true; } },
	{ name: "--ensure", kind: "mode", mode: "ensure", apply: (args) => { args.ensure = true; } },
	{ name: "--help", kind: "mode", mode: "help", aliases: ["-h"], apply: (args) => { args.help = true; } },
	// ---- 普通布尔开关（kind: "flag"）----
	{ name: "--quiet", kind: "flag", apply: (args) => { args.quiet = true; } },
	{ name: "--no-window", kind: "flag", apply: (args) => { args.window = false; } },
	{ name: "--front", kind: "flag", legacy: true, apply: () => { /* v0.7.1 起已移除 3080 接管模式，忽略该参数 */ } }
];

/** 开关名 → 规格（精确匹配，大小写敏感）。 */
const SWITCH_BY_NAME = new Map();
for (const spec of SWITCH_TABLE) {
	SWITCH_BY_NAME.set(spec.name, spec);
	for (const alias of spec.aliases ?? []) SWITCH_BY_NAME.set(alias, spec);
}

/** 已知开关名列表（did-you-mean 的候选集；只列主名，便于提示）。 */
const KNOWN_SWITCH_NAMES = SWITCH_TABLE.map((spec) => spec.name);

/** Levenshtein 距离（did-you-mean 用；token 很短，成本可忽略）。 */
function editDistance(a, b) {
	const rows = a.length + 1;
	const cols = b.length + 1;
	let prev = Array.from({ length: cols }, (_, j) => j);
	for (let i = 1; i < rows; i++) {
		const cur = [i];
		for (let j = 1; j < cols; j++) {
			const cost = a[i - 1] === b[j - 1] ? 0 : 1;
			cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
		}
		prev = cur;
	}
	return prev[cols - 1];
}

/**
 * did-you-mean：给出最接近的已知开关（比较时**忽略大小写**，但匹配本身大小写敏感）。
 * 前缀关系（`--uninstal` ⊂ `--uninstall`）也算接近，避免长开关被距离阈值挡掉。
 */
export function suggestClosestSwitch(token, { max = 3 } = {}) {
	const needle = String(token).toLowerCase();
	const scored = KNOWN_SWITCH_NAMES.map((name) => {
		const lower = name.toLowerCase();
		let score = editDistance(needle, lower);
		if (lower.startsWith(needle) || needle.startsWith(lower)) score = Math.min(score, 1);
		return { name, score };
	}).sort((a, b) => a.score - b.score || a.name.localeCompare(b.name));
	const limit = Math.max(2, Math.floor(needle.length / 3));
	return scored.filter((item) => item.score <= limit).slice(0, max).map((item) => item.name);
}

/** 未知开关的报错文案（含 did-you-mean 与大小写敏感说明）。 */
function unknownSwitchMessage(token) {
	const suggestions = suggestClosestSwitch(token);
	const tail = suggestions.length > 0
		? `；是否想输入 ${suggestions.join(" 或 ")}？（开关名匹配**大小写敏感**）`
		: "（开关名匹配大小写敏感；用 --help 查看全部开关）";
	return `未知开关：${token}${tail}`;
}

/**
 * `--profile-name` 的取值校验（E1）：只接受 ASCII 的 profile 片段。
 * 它存在的唯一理由是「外置 .vbs 正文必须纯 ASCII，且不能写死非 ASCII 的用户目录」——
 * 运行时由 `profilePathForName()` 按 DSH_HOME / ~/.dsh 解析，因此这里必须拒绝路径分隔符、
 * 控制字符与 `..`（否则等于把任意路径塞进名字里）。
 */
function validateProfileName(raw) {
	const text = typeof raw === "string" ? raw.trim() : "";
	if (text === "") return "--profile-name 缺少取值（写法：--profile-name web）";
	if (text.startsWith("-")) return "--profile-name 的取值不能以 - 开头（那是被吞掉的下一个开关）";
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(text) || text.includes("..")) {
		return `--profile-name 只接受 ASCII 的 profile 名（字母/数字/._-，最长 64，不含路径分隔符与 ..）：${text}`;
	}
	return null;
}

/**
 * 位置参数策略（t20 起，t24 收窄为**只处理位置参数**：开关形态的未知 token 已在解析阶段一律拒绝）。
 *
 * 三个**全局子命令**（`--uninstall` / `--install-autostart` / `--uninstall-autostart`）会写或删
 * `HKCU\...\Run` 下的 `DSHWeb*`、并可能停进程：它们的 `--profile` 缺省值是**默认 profile**（合法目标），
 * 所以多余的位置参数（往往是拼错的开关留下的残渣）必须拒绝，否则一次笔误就是一次全局改动。
 * 其余模式（server/`--ensure`/`--supervise`/`--status`/`--autostart-status`）保持"警告并忽略"，
 * 以免打断既有的调用方脚本。
 */
export function unknownTokenPolicy(args) {
	if (!args || !Array.isArray(args.unknown) || args.unknown.length === 0) return { reject: false, message: null };
	const tokens = args.unknown.join(" ");
	const isGlobal = Boolean(args.uninstall) || args.autostart === "install" || args.autostart === "uninstall";
	if (isGlobal) {
		return {
			reject: true,
			message: `全局子命令不接受多余的位置参数：${tokens}（请检查开关拼写；这三个子命令会改动全局自启项，`
				+ `多余的 token 不会被静默忽略，也不会回落到默认 profile）`
		};
	}
	return { reject: false, message: `无法识别的位置参数（已忽略）：${tokens}（这些模式允许位置参数存在；用 --help 查看用法）` };
}

/**
 * 解析命令行（表驱动，见 SWITCH_TABLE）。
 *
 * 取值校验统一走 `lib/enginectl.mjs` 的共享件；任何用法错误都记为 `args.usageError` 并**立即停止解析**，
 * 由 `main()` 在任何动作之前打印用法并 exit 1（零副作用）。
 */
function parseArgs(argv) {
	// 1.0.0-rc.1 可迁移性：启动器端口可用 DSH_LAUNCHER_PORT 覆盖（默认仍 3081），
	// 整机迁移/多实例时不再依赖写死端口；CLI --port 仍然优先。推导见 lib/ports.mjs。
	const defaultLauncherPort = launcherPortFromEnv();
	const args = {
		profile: PROFILE_DEFAULT, port: defaultLauncherPort, dsh: "dsh", cwd: null,
		supervise: false, ensure: false, status: false, help: false,
		interval: 60, heartbeatMin: 10, quiet: false, window: true, waitMs: 90000,
		autostart: null, uninstall: false, usageError: null, unknown: [], modes: [],
		// 1.2.0 E1 / E2：
		profileName: null, profileExplicit: false, externalDir: null
	};
	/** 记录用法错误并立刻停止解析（不做任何后续动作）。 */
	const fail = (message) => { args.usageError = message; return args; };

	for (let i = 0; i < argv.length; i++) {
		const token = argv[i];
		let spec = SWITCH_BY_NAME.get(token) ?? null;
		let inlineValue;
		// ④ `--flag=值` 内联写法（取值开关统一支持；非取值开关写 = 明确报错）
		if (!spec && /^--[A-Za-z][A-Za-z0-9-]*=/.test(token)) {
			const head = token.slice(0, token.indexOf("="));
			const rest = token.slice(token.indexOf("=") + 1);
			const inlineSpec = SWITCH_BY_NAME.get(head) ?? null;
			if (inlineSpec) {
				if (inlineSpec.kind !== "value") return fail(`开关 ${head} 不接受取值（写法：${head}）`);
				spec = inlineSpec;
				inlineValue = rest;
			}
		}
		if (!spec) {
			// ② 像开关的未知 token：所有模式一律拒绝 + did-you-mean
			if (typeof token === "string" && token.startsWith("-")) return fail(unknownSwitchMessage(token));
			// ③ 位置参数：交给 unknownTokenPolicy 按模式处理
			args.unknown.push(token);
			continue;
		}
		if (spec.kind === "value") {
			let raw = inlineValue;
			if (raw === void 0) {
				const error = spec.validate(argv[i + 1]); // ① 缺失/空白/以 - 开头 → 用法错误（开关不会被吞）
				if (error) return fail(error);
				raw = argv[i + 1];
				i++;
			} else {
				const error = spec.validate(raw);
				if (error) return fail(error);
			}
			spec.apply(args, raw);
			continue;
		}
		spec.apply(args);
		if (spec.kind === "mode") args.modes.push({ flag: spec.name, mode: spec.mode });
	}

	// ⑤ 模式互斥：多个不同模式同时出现 → 用法错误（列出冲突开关）；`--help` 优先，不参与冲突
	if (args.help !== true) {
		const chosen = args.modes.filter((item) => item.mode !== "help");
		const distinct = [...new Set(chosen.map((item) => item.mode))];
		if (distinct.length > 1) {
			return fail(`互斥的子命令/模式同时出现：${chosen.map((item) => item.flag).join(" + ")}（一次只能选一个；用 --help 查看用法）`);
		}
	}
	// ⑥ 1.2.0 E1：--profile 与 --profile-name 指向同一件事，同时给出只可能是笔误 → 用法错误（零副作用）
	if (args.profileName !== null && args.profileExplicit === true) {
		return fail("--profile 与 --profile-name 互斥（--profile-name 是「<DSH_HOME>/profiles/<名>」的 ASCII 简写，外置自启用它；二者只能选一个）");
	}
	if (!process.env.DSH_LAUNCHER_PORT && !argv.some(v=>/^--port(?:=|$)/.test(v))) args.port = configuredPort(args.profile,"controlPort",args.port);
	return args;
}

const HELP_TEXT = `浏览器启动器 / 3081 常驻入口（dsh-drydock 引擎船坞）

用法：
  node bin/open-boot.mjs [选项]                 启动 3081 网页入口（前台）
  node bin/open-boot.mjs --supervise            常驻守护：静默确保 3081 有服务（推荐自启）
  node bin/open-boot.mjs --ensure               一次性确保 3081 有服务（桌面快捷方式用）
  node bin/open-boot.mjs --status               打印启动器/守护/引擎状态（退出码 0=启动器健康；追加 health.log）
  node bin/open-boot.mjs --install-autostart    写开机自启（Windows：HKCU Run + 包装 .vbs）
  node bin/open-boot.mjs --uninstall-autostart  只移除开机自启（等价于 --uninstall 的自启部分）
  node bin/open-boot.mjs --autostart-status     查看自启状态（含包装脚本/守护存活校验）
  node bin/open-boot.mjs --uninstall            卸载本次安装的全部痕迹（停守护 → 删 DSHWeb* 自启 → 删 shim → 清 pid）
  node bin/open-boot.mjs --help                 显示本帮助

选项：
  --profile <dir>        profile 目录（默认 ~/.dsh/profiles/web）
  --profile-name <名>    profile 名的 ASCII 简写（等价于 <DSH_HOME>/profiles/<名>；外置自启 .vbs 用它）
  --external-dir <目录>  救援层外置根覆盖（默认 Windows %LOCALAPPDATA%\\dsh-drydock\\<版本>\\）
  --port <n>             启动器端口（默认 3081；被非本工具进程占用时直接报错，不再自动漂移）
  --dsh <cmd>            启动引擎的命令（默认 dsh；含空格的路径也可用）
  --cwd <dir>            引擎/启动器的稳定工作目录（默认用户主目录，避免锁住包目录）
  --no-window            拉起引擎时不弹可见窗口（静默启动）
  --interval <秒>        守护检查间隔（默认 60，最小 5）
  --heartbeat-min <分>   守护心跳日志间隔（默认 10 分钟）
  --quiet                不往控制台打印（日志仍写 profile/open-boot-supervisor.log）

环境变量（端口覆盖，与 --port 同时存在时 --port 优先）：
  DSH_LAUNCHER_PORT      启动器端口（默认 3081）
  DSH_ENGINE_PORT        引擎端口（默认 3080；测试/多实例逃生门）
  DSH_RESCUE_PORT        rescue-daemon 备份入口端口（默认 3082）
  DSH_PM_SCRIPTS_DIR     生成的启动脚本目录（默认 <DSH_HOME>/scripts；测试隔离用）
  DSH_PM_NO_SCRIPTS=1    跳过 dsh-launcher.cmd 生成（只读/受限环境）
  DSH_DRYDOCK_ALLOW_DESKTOP_ORIGIN=1  允许桌面版页面来源 dsh-app://app 的写请求（默认关；网页版不要开）
  DSH_DRYDOCK_DESKTOP_TOKEN=<48hex>   桌面版令牌（宿主用 mintDesktopToken() 生成，同时交给本服务与桌面页面）
  DSH_DRYDOCK_ALLOW_NULL_ORIGIN=1     桌面页面确实发 Origin: null 时再开（需同时开上面第一项；只认桌面令牌）
守护单实例锁端口 = 启动器端口 + 1000（默认 3081 → 4081；--supervise 用它保证单实例）。

救援层外部化（1.2.0 E1，方案 §3.7.3）：
  --install-autostart 会额外把最小运行集（package.json + bin/ + lib/ + 运行期 node_modules/yaml）复制到外置根，
  包装 .vbs 也写在外置根，Run 键**优先指向外置 .vbs** —— 这样整个 ~/.dsh 被删掉后 3081/3082 仍能启动。
  外置 .vbs 正文是纯 ASCII：profile 用 --profile-name <名> 运行时解析，端口写数字，不写非 ASCII 绝对路径。
  启动时三方比对（外置副本 / profile 内 / 自身 package.json）：版本或逐文件 sha256 不一致 → 原子刷新（临时目录 + rename），
  失败只告警不阻断；外置副本缺失 → 回落 profile 内路径（保持 1.1.7 行为）。外置根可用 --external-dir 覆盖。
  注册表处于测试作用域（DSH_PM_RUN_KEY 已设置）时跳过外置复制，避免测试污染真实 %LOCALAPPDATA%。

自启自愈（1.2.0 E2，方案 §3.7.4）：
  --supervise 每个心跳做三项校验：① Run 键存在；② 它指向的 .vbs 存在且能解析出可用的 open-boot.mjs；
  ③ 锁端口（port+1000）持有者是自己。任一失败 → **进程内**重建自启（不 spawn 外部进程），
  并在 <profile>/health.log 记一行 autostart-repaired（含原因/旧值/新值）。
  防抖：同一原因 30 分钟内只修一次；连续失败 3 次停止自愈并告警（autostart-heal-gaveup）；
  显式卸载（--uninstall-autostart，以及装过自启时的 --uninstall）会写墓碑 <profile>/autostart.disabled，
  墓碑存在时**不得复活**，--install-autostart 会清除墓碑。
  自愈只对「装过自启的 profile」（有安装标记）生效，绝不擅自替没装过的用户装自启。

--uninstall 语义（冻结契约，供管理器卸载钩子调用）：
  1) 只停**本 profile 的**守护：依据 .open-boot.pid + 锁端口（--port+1000）+ 进程镜像三重校验；
     校验不过一律拒绝并打印原因（绝不 taskkill /T 整棵树、绝不误杀别的 profile 的守护）。
  2) 删 HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run 下**所有** DSHWeb* 值（含历史 DSHWebRescue），并打印键名。
  3) 删 profile 内 open-boot-autostart.vbs / open-boot-ui.vbs（shim）。
  4) 清理 <profile>\\.open-boot.pid；日志（open-boot*.log / health.log / rescue-daemon.log）默认保留。
  5) 幂等：条件满足时重复执行仍然 exit 0。
  退出码：0=完成（含"无可清理项"、归属校验不通过而跳过他人进程）；
          1=清理过程出错（注册表/脚本删除失败、已确认的进程停不下来、pid 文件删不掉）；
          2=**归属未确认**（netstat/tasklist 探测不可用）：未停止任何进程、**保留** .open-boot.pid、
            不报告"卸载完成"（读不到 ≠ 没有守护）。可换到不受限的会话重跑，或按输出里的人工核对建议处理。

端口分工（v0.9.1 起）：
  3080 = dsh 引擎；3081 = 本启动器（**唯一网页入口**：/ 启动页、/rescue 救援页、/api/* 与 /rescue/api/*）；
  3082 = rescue-daemon（独立备份救援入口，不再与 3081 争抢）。

写接口同源白名单（L11）：http://127.0.0.1:<port> ／ http://localhost:<port> ／ http://[::1]:<port>
  （同机同端口的等价主机名；其他 Origin 一律 403。端口取本服务监听端口。）
  桌面版（1.1.0）：显式设 DSH_DRYDOCK_ALLOW_DESKTOP_ORIGIN=1 时额外允许 dsh-app://app（Electron 页面来源，
  大小写不敏感、允许末尾 "/"），令牌照旧校验；其他 dsh-app 页面与任何 http(s) 第三方源仍然 403。
  CORS 预检（1.1.0 M6）：桌面页带自定义头 X-DSH-PM-Token 跨源 fetch 时浏览器先发 OPTIONS —— 启动器直接
  应答 204 + Access-Control-Allow-Origin/Methods/Headers/Max-Age（只回显被允许的那个 Origin，绝不 *）；
  来源不被允许的 OPTIONS 一律 403 且不回任何 Allow 头。预检排在令牌校验之前（规范要求，不带令牌）。

输入校验（表驱动解析：t14-F1 / t18-F1 / t21-F1 三次实测的"静默回落默认目标"家族）：
  取值开关（--profile / --port / --dsh / --cwd / --interval / --wait-ms / --heartbeat-min）的取值：
    · **缺失 / 全空白 / 以 - 开头** → 用法错误（以 - 开头一定不是真取值，而是被吞掉的下一个开关）；
    · 数值开关还要求纯数字且在范围内（--port 1-65535；--interval 5-86400；--wait-ms 1-86400000；--heartbeat-min 1-1440）；
    · 统一支持内联写法 --flag=值（如 --profile=<目录> / --port=3099）；非取值开关写 = 会明确报错。
  未知开关：任何以 - 开头且不在已知开关表里的 token（**所有模式**，例如 --status --typo）→ 用法错误 + did-you-mean。
    开关名匹配**大小写敏感**（--UNINSTALL 不是 --uninstall，会被拒绝并提示最接近的写法）。
  位置参数（不以 - 开头的多余 token）：全局子命令（--uninstall / --install-autostart / --uninstall-autostart）拒绝；
    其余模式（前台 server / --ensure / --supervise / --status / --autostart-status）**警告并忽略**（兼容既有调用方脚本）。
  互斥：模式开关一次只能选一个（--uninstall / --install-autostart / --uninstall-autostart / --autostart-status /
    --status / --supervise / --ensure），多个同时出现 → 用法错误并列出冲突的开关；--help 例外（优先，直接打用法）。
  所有用法错误统一为：stderr 打印本用法、退出码 1，且**不执行任何动作**（不动注册表 / pid / 进程 / 日志）。
  另外，执行任何**全局性**动作（写或删 HKCU\...\Run 下的 DSHWeb*、写 profile 内 .vbs）之前，
  会先校验目标目录确实像 profile（存在 + 是目录 + 含 package.json / cordis*.yml）：不合法 → 拒绝 + 退出 1。
`;

// ---------------------------------------------------------------- 日志 / 路径
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

function stamp() {
	const d = new Date();
	const pad = (n) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** 守护日志：落到 profile 目录，与 enginectl 的 rescue-daemon.log 同处。 */
function supLog(args, message) {
	const line = `[${stamp()}] ${message}`;
	if (!args.quiet) console.log(line);
	// 1.3.0 P5：desktop profile 不往 profile 目录写日志（应用持锁期间 profile 只读）。
	if (isDesktopProfile(args.profile)) return;
	try { appendFileSync(join(args.profile, SUP_LOG), line + "\n", "utf8"); } catch { /* 日志失败不影响主流程 */ }
}

function supLogRaw(args, line) {
	if (isDesktopProfile(args.profile)) return;
	try { appendFileSync(join(args.profile, SUP_LOG), `${line}\n`, "utf8"); } catch { /* ignore */ }
}

/** 读守护日志尾部若干行（诊断用）。 */
function readSupTail(args, lineCount = 6) {
	try {
		const text = readFileSync(join(args.profile, SUP_LOG), "utf8");
		const lines = text.slice(-8000).split(/\r?\n/).filter((line) => line.trim() !== "");
		return lines.slice(-lineCount).join("\n");
	} catch { return ""; }
}

function lastHeartbeat(args) {
	try {
		const text = readFileSync(join(args.profile, SUP_LOG), "utf8");
		const lines = text.split(/\r?\n/).filter((line) => line.includes("心跳"));
		return lines.length > 0 ? lines[lines.length - 1] : null;
	} catch { return null; }
}

const pidPathOf = (args) => join(args.profile, ".open-boot.pid");
const logPathOf = (args) => join(args.profile, "open-boot.log");
const engineLogPathOf = (args) => join(args.profile, "rescue-daemon.log");
/**
 * W12 诊断状态（只记状态，**绝不记 token 值**）：最近一次 token 校验是否通过及时间。
 * 供 /api/status 的 loginLink 字段做诊断（web.log 有无 / mtime / 最后 token 是否校验通过）。
 */
let lastTokenCheck = { at: null, valid: null };
// 同一个旧 token 的校验结果缓存（只在本进程内存；web.log 追加新 token 后 URL 变化 → 重新校验）
const tokenCheckCache = new Map();

/**
 * 2026-11-24 启动器补丁（自 v0.9.1 运行时补丁移植）：给启动页一个**可直接用的**入口 URL。
 * 引擎每次进程重启都会换新的 launchToken（每进程随机，只打印在自己的 stdout 上），而 web.log
 * 可能是上一个进程写的 → 拿旧 token 去跳只会撞 401。所以必须先验证：0.2.x 有效 token 返回
 * 303（浏览器带 cookie 落地）；无效/陈旧 token 是 401。两者都不是就不给 URL，页面退回旧行为。
 */
async function latestTokenUrl() {
	try {
		const home = process.env.DSH_HOME || join(process.env.USERPROFILE || process.env.HOME || "", ".dsh");
		const text = readFileSync(join(home, "logs", "web.log"), "utf8");
		const tokenRe = new RegExp("http:\\/\\/127\\.0\\.0\\.1:" + ENGINE_PORT + "\\/\\?token=[A-Za-z0-9_\\-.]+", "g");
		const all = [...text.matchAll(tokenRe)].map((m) => m[0]);
		if (!all.length) return null;
		const url = all[all.length - 1];
		const cached = tokenCheckCache.get(url);
		if (cached !== undefined) {
			lastTokenCheck = { at: new Date().toISOString(), valid: cached };
			return cached ? url : null;
		}
		const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(2500) });
		const body = await res.text();
		const valid = res.status === 303 || (res.status === 200 && body.includes("__DSH_BOOT__"));
		if (tokenCheckCache.size > 64) tokenCheckCache.clear();
		tokenCheckCache.set(url, valid);
		lastTokenCheck = { at: new Date().toISOString(), valid };
		return valid ? url : null;
	} catch { return null; }
}

/** web.log 的轻量状态戳（存在性 + size + mtime）；轮询时只在文件变化后才重新读取/校验。 */
function webLogStamp() {
	try {
		const st = statSync(webLogPath());
		return `${st.size}:${st.mtimeMs}`;
	} catch { return "missing"; }
}

/**
 * 诊断用（W12）：只含状态，**不含 token 值与链接**。
 * - exists / mtime：web.log 是否存在与最后修改时间
 * - hasTokenLine：web.log 尾部是否有 token 行（只判有无，不返回值）
 * - lastTokenValid / lastTokenCheckedAt：最近一次 token 校验是否通过
 */
function loginLinkStatus() {
	const file = webLogPath();
	let exists = false, mtime = null, hasTokenLine = false;
	try {
		const st = statSync(file);
		exists = true;
		mtime = new Date(st.mtimeMs).toISOString();
		hasTokenLine = new RegExp("http:\\/\\/127\\.0\\.0\\.1:" + ENGINE_PORT + "\\/\\?token=[A-Za-z0-9_\\-.]+").test(readWebLogTail(256 * 1024));
	} catch { /* 不存在/不可读：保持 exists=false */ }
	return { logPath: file, logFile: basename(String(file)), exists, mtime, hasTokenLine, lastTokenValid: lastTokenCheck.valid, lastTokenCheckedAt: lastTokenCheck.at };
}

/**
 * G03/G04（rc.3 候选·token 链路可靠性）：引擎只在 config.printUrl 时 console.log 登录链接，且
 * announceReady 在连接就绪后才触发 → 重启场景 web.log 可能暂时没有新 token 行，latestTokenUrl()
 * 返回 null。这里在 null 时于 extraWaitMs（W12：默认 10s，原 2s 对慢机/引擎晚打印不够）内轮询 web.log：
 * 只有 web.log 状态变化（出现/追加）才重新读取+校验，避免对同一个旧 token 反复 fetch；
 * 仍拿不到就如实返回 null，**页面走降级指引，绝不渲染假 token 链接**。
 */
async function latestTokenUrlWithRetry(extraWaitMs = 10000) {
	let seen = webLogStamp();
	const first = await latestTokenUrl();
	if (first) return first;
	const startedAt = Date.now();
	while (Date.now() - startedAt < extraWaitMs) {
		await sleep(400);
		const cur = webLogStamp();
		if (cur === seen) continue;
		seen = cur;
		const retry = await latestTokenUrl();
		if (retry) return retry;
	}
	return null;
}
const healthLogPath = (profileDir) => join(profileDir, HEALTH_LOG);

/**
 * 端口上的服务是不是"本启动器"：握手失败时**二次确认**一次。
 * 原因（2026-10-06 实测）：机器负载高时单次 1.5s 握手会偶发超时，而 `--status`/`--autostart-status`
 * 会据此打印"3081 被别人的进程占用"这种**吓人的误报**（并把 FAIL 写进 health.log）。
 * 这里沿用 ensureServer 的同一约定：有监听者但握手失败 → 等 500ms 后用更长的超时再确认。
 */
async function launcherHealthWithRetry(port) {
	const first = await launcherHealth(port);
	if (first.ok) return first;
	if (!(await probe(port))) return first;
	await sleep(500);
	return await launcherHealth(port, 3000);
}

// ---------------------------------------------------------------- 健康留痕（P1-5）
/**
 * 轮转：只保留最近 `maxAgeDays` 天（按行首 ISO 时间判断）且最多 `maxLines` 行。
 * 行首没有可解析时间戳的行按"用户手工内容"处理，不因年龄被丢（仍受行数上限约束）。
 */
export function pruneHealthEntries(lines = [], { maxLines = HEALTH_MAX_LINES, maxAgeDays = HEALTH_MAX_AGE_DAYS, now = Date.now() } = {}) {
	const cutoff = now - maxAgeDays * 24 * 60 * 60 * 1000;
	const kept = [];
	for (const raw of lines) {
		if (typeof raw !== "string") continue;
		const line = raw.trim();
		if (line === "") continue;
		const stamp = /^(\d{4}-\d{2}-\d{2}T\S+)/.exec(line);
		if (stamp) {
			const at = Date.parse(stamp[1]);
			if (Number.isFinite(at) && at < cutoff) continue;
		}
		kept.push(line);
	}
	return maxLines > 0 && kept.length > maxLines ? kept.slice(-maxLines) : kept;
}

/** 追加一行自检结论到 `<profile>/health.log`（不存在则创建；写失败不抛）。 */
export function appendHealthLog(profileDir, entry) {
	const path = healthLogPath(profileDir);
	let existing = [];
	try { existing = readFileSync(path, "utf8").split(/\r?\n/); } catch { /* 首次写入 */ }
	const merged = pruneHealthEntries([...existing, entry]);
	try {
		mkdirSync(profileDir, { recursive: true });
		writeFileSync(path, merged.join("\n") + "\n", "utf8");
	} catch (error) {
		return { ok: false, path, lines: 0, entry, message: `写健康日志失败：${error.message}` };
	}
	return { ok: true, path, lines: merged.length, entry, maxLines: HEALTH_MAX_LINES, maxAgeDays: HEALTH_MAX_AGE_DAYS };
}

/** 读 health.log 的最后一条记录（无文件/空文件 → null）。 */
export function readLastHealthEntry(profileDir) {
	try {
		const lines = pruneHealthEntries(readFileSync(healthLogPath(profileDir), "utf8").split(/\r?\n/));
		return lines.length > 0 ? lines[lines.length - 1] : null;
	} catch { return null; }
}

/** 组装一条自检结论行：`ISO 时间 OK/FAIL boot=<up|down|occupied>@<port> engine=<up|down|occupied>@<enginePort>`。 */
export function healthEntry({ ok, bootState, port, engineState, enginePort }) {
	return `${new Date().toISOString()} ${ok ? "OK" : "FAIL"} boot=${bootState}@${port} engine=${engineState}@${enginePort}`;
}

/** 读一个 JSON 文件（不存在/坏格式返回 null）。 */
function readJsonFile(path) {
	try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

function modeOf(args) {
	if (args.uninstall) return "uninstall";
	if (args.autostart) return `autostart:${args.autostart}`;
	if (args.help) return "help";
	if (args.status) return "status";
	if (args.supervise) return "supervise";
	if (args.ensure) return "ensure";
	return "server";
}

/**
 * 崩溃/退出可观测（审计③ L3）：守护"静默消失"是本次审计里最难归因的问题，
 * 因此这里把未捕获异常、未处理的 Promise 拒绝、进程退出（退出码/模式/cwd）都落盘。
 */
function installCrashLogging(args) {
	try { mkdirSync(args.profile, { recursive: true }); } catch { /* ignore */ }
	const detail = (value) => (value && value.stack ? value.stack : String(value));
	process.on("uncaughtException", (error) => {
		supLogRaw(args, `[${stamp()}] ✗ 未捕获异常（模式 ${modeOf(args)}，pid ${process.pid}）：${detail(error)}`);
		if (!args.quiet) console.error(error);
		process.exit(1);
	});
	process.on("unhandledRejection", (reason) => {
		supLogRaw(args, `[${stamp()}] ✗ 未处理的 Promise 拒绝（模式 ${modeOf(args)}，pid ${process.pid}）：${detail(reason)}`);
	});
	process.on("exit", (code) => {
		supLogRaw(args, `[${stamp()}] 进程退出：code ${code}（模式 ${modeOf(args)}，pid ${process.pid}，cwd ${process.cwd()}）`);
	});
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
		try { process.on(signal, () => { supLogRaw(args, `[${stamp()}] 收到 ${signal}，退出（pid ${process.pid}）`); process.exit(0); }); }
		catch { /* 平台不支持该信号 */ }
	}
}

// ---------------------------------------------------------------- 弹窗启动
/**
 * 弹出一个**可见**的启动窗口跑 dsh-boot 启动序列（自检→修复→启动→等待）。
 * 这是「平时隐藏，拉起引擎时弹窗」约定的落点；失败时返回 ok:false 由调用方退回静默启动。
 *
 * v0.9.1-rc2（兼容性审计 C-05，high）：**不再静默假成功**——
 *  - 命令构造抽成纯函数 `enginectl.bootWindowPlan()`（macOS 用 `.command` 脚本 + `open`/`osascript`，
 *    Linux 按终端特性给 `--`/`-e` 形态与兜底链；旧实现的 `open -a Terminal <shell 命令行>` 与
 *    `gnome-terminal -e` 都是**不成立的命令形态**，会在用户机器上直接报错却被告知"已弹出"）；
 *  - 启动后**校验子进程的 error 事件与退出码**（`launchViaCandidates` + `verifyLauncherExit`），
 *    外加"端口是否真的出现监听者"的正向证据；任何一条候选立刻失败 → 逐个记原因并返回 ok:false。
 * @param {object} args parseArgs 结果（profile/dsh/waitMs/cwd…）
 * @param {object} [deps] 测试注入点：{ platform, execPath, plan, launch, probePort, probeFn, spawnFn }
 */
export async function spawnBootWindow(args, deps = {}) {
	// 1.3.0 P5：desktop profile 不许弹 dsh-boot 启动窗口（该窗口会自检/修复/启动引擎并写 profile）。
	// 拦截发生在写 open-boot-window.command / .stderr.log 之前，持锁时零写入。
	const managed = engineManagementBlock(args.profile, "弹窗启动引擎");
	if (managed !== null) {
		return { ok: false, code: managed.code, managedBy: managed.managedBy, message: managed.error, error: managed.error };
	}
	const bootScript = join(dirname(SELF), "dsh-boot.mjs");
	if (!existsSync(bootScript)) return { ok: false, message: "缺少 bin/dsh-boot.mjs" };
	// 窗口进程的 cwd 用稳定目录（审计③ L2）：不要把 cwd 留在本包/profile 目录里，
	// 否则引擎会继承一个"锁住包目录"的工作目录，pnpm 更新/卸载会 EPERM。
	const workDir = resolveEngineCwd(args.cwd);
	const bootArgs = [bootScript, "--profile", args.profile, "--dsh", args.dsh, "--wait-ms", String(args.waitMs), "--pause"];
	const platform = deps.platform ?? process.platform;
	const execPath = deps.execPath ?? process.execPath;
	const scriptPath = join(args.profile, "open-boot-window.command");
	const plan = deps.plan ?? bootWindowPlan({
		platform, execPath, bootArgs, workDir, scriptPath,
		available: platform === "linux" ? detectAvailableTerminals() : null
	});
	if (!plan.ok) {
		return { ok: false, platform, plan, message: `弹窗启动不可用：${plan.reason}（改为静默启动）` };
	}
	if (plan.script) {
		// macOS：先把命令写成 .command 脚本（chmod 755），再让 open 打开**文件**（C-05 的关键修正）
		try {
			mkdirSync(args.profile, { recursive: true });
			writeFileSync(scriptPath, plan.script, { mode: 0o755 });
			chmodSync(scriptPath, 0o755);
		} catch (error) {
			return { ok: false, platform, plan, message: `无法写 macOS 启动脚本 ${scriptPath}：${error instanceof Error ? error.message : String(error)}（改为静默启动）` };
		}
	}
	const stderrPath = join(args.profile, "open-boot-window.stderr.log");
	const launch = deps.launch ?? launchViaCandidates;
	const result = await launch(plan.candidates, {
		probePort: deps.probePort === void 0 ? ENGINE_PORT : deps.probePort,
		probeFn: deps.probeFn ?? probe,
		spawnFn: deps.spawnFn,
		graceMs: deps.graceMs,
		cwd: workDir,
		stderrPath,
		readStderrText: () => { try { return readFileSync(stderrPath, "utf8"); } catch { return ""; } }
	});
	if (result.ok) {
		return {
			ok: true, platform, plan, via: result.via, attempts: result.attempts, verdict: result.verdict,
			message: `已弹出启动窗口（${plan.kind === "windows" ? "cmd /c start" : result.via}；证据：${result.evidence}）`
		};
	}
	return {
		ok: false, platform, plan, attempts: result.attempts,
		message: `弹窗启动**失败**（不再谎报成功），改为静默启动：${result.reason}`
	};
}

// ---------------------------------------------------------------- boot 流程
/**
 * boot 流程。窗口模式（默认）下由可见窗口负责 自检→修复→启动；
 * --no-window 时退回内部静默启动（含运行期失败条目隔离重试）。
 */
async function boot(args, onLog = () => {}) {
	// 1.3.0 P5：desktop profile 的引擎由桌面应用托管——不探测/不修复/不写快照/不写 engine-intent/不拉起。
	const managed = engineManagementBlock(args.profile, "启动引擎");
	if (managed !== null) {
		onLog(managed.error);
		return { ok: false, code: managed.code, desktop: true, shouldOpen: false, message: managed.error, error: managed.error };
	}
	// 引擎健康 = HTTP 握手 + 身份指纹（审计③ L4）：裸 TCP 可连不算"引擎就绪"
	const health = await engineHealth(ENGINE_PORT);
	if (health.ok) {
		writeEngineIntent(args, "start", { source: "boot" });
		return { ok: true, alreadyRunning: true, healthy: true, entryUrl: await latestTokenUrlWithRetry(), message: `引擎已在 ${ENGINE_PORT} 运行（HTTP 握手正常），直接打开主界面。` };
	}
	if (await probe(ENGINE_PORT)) {
		// 2026-11-24 启动器补丁（自 v0.9.1 运行时补丁移植）：开机时 DSHWebRescue（--no-open 起引擎）
		// 与本启动器会同时动作，3080 **已监听但 HTTP 握手还没就绪**是"正在启动"的正常瞬时状态
		// （0.2.2 先绑端口后注册路由，窗口期内 GET / 是 404）。旧逻辑把它当成"外来进程占用"并要求
		// 用户手动结束进程 → 用户杀掉的正是刚起来的真引擎（"每次重启都得杀 node"的自锁根因）。
		// 新逻辑：监听者是 node.exe 就当作引擎正在启动，先等握手；只有非 node 监听者才报外来占用。
		const owner = portOwner(ENGINE_PORT);
		const ownerImage = owner === null ? null : processImage(owner);
		const ownerIsNode = ownerImage !== null && /^node(\.exe)?$/i.test(ownerImage);
		if (ownerIsNode) {
			onLog(`端口 ${ENGINE_PORT} 上已有 node 进程（pid ${owner}）但握手未就绪：判定为引擎正在启动，最多等待 ${Math.round(args.waitMs / 1000)}s`);
			if (await waitForEngine(ENGINE_PORT, args.waitMs, 500, engineHealth)) {
				return {
					ok: true, alreadyRunning: true, healthy: true, starting: true, entryUrl: await latestTokenUrlWithRetry(),
					message: `引擎正在启动，已就绪（pid ${owner}）。`
				};
			}
			return {
				ok: false, alreadyRunning: false, starting: true, occupied: false, verifyOk: null, issues: [],
				logPath: engineLogPathOf(args),
				message: `引擎进程（pid ${owner}）占着 ${ENGINE_PORT}，但 ${Math.round(args.waitMs / 1000)}s 内 HTTP 握手未就绪。⚠ 不要结束这个进程（它就是真正的引擎）：稍等后刷新本页，或到救援中心查看引擎日志。`
			};
		}
		return {
			ok: false, alreadyRunning: false, occupied: true, portOwner: owner, verifyOk: null, issues: [],
			logPath: engineLogPathOf(args),
			message: `端口 ${ENGINE_PORT} 被${owner ? ` pid ${owner}` : "其他进程"}（${ownerImage ?? "未知映像"}）占用，且它不是 dsh 引擎（HTTP 握手失败）：拒绝跳转到坏页面，也不会重复启动。请先用任务管理器确认并结束该进程。`
		};
	}

	// 自检（窗口模式下只做只读自检：真正的修复交给窗口里的 dsh-boot，避免两处同时改配置）
	const verify = verifyProfile(args.profile);
	let fixed = null;
	if (!args.window && !verify.ok && verify.issues.length > 0) {
		fixed = fixProfile(args.profile);
	}
	onLog(`自检：${verify.ok ? "配置正常" : `发现 ${verify.issues.length} 个问题`}`);

	let windowInfo = null;
	if (args.window) {
		// C-05：spawnBootWindow 现在会**校验子进程的 error/退出码**，只有真的起来才 ok:true
		windowInfo = await spawnBootWindow(args);
		onLog(windowInfo.ok ? windowInfo.message : `弹窗失败（${windowInfo.message}），改为静默启动`);
	}

	if (!args.window || !windowInfo.ok) {
		// 1.1.0（DESIGN_1.0.5 A/D）：拉起前先跟"上次成功启动"比对一次配置，有差异只告警、不拦启动。
		recordPreStartDiff(args);
		const start = await startEngineWithQuarantine({ profileDir: args.profile, dshCmd: args.dsh, isolateFailedEntries, waitMs: args.waitMs, cwd: args.cwd });
		if (start.ok) writeEngineIntent(args, "start", { source: "boot-silent" });
		// 起来之后才写快照：只有真正成功的启动才是下次 diff 的地面真值。
		recordStartedSnapshot(args, { ok: start.ok });
		return {
			ok: start.ok, alreadyRunning: false, verifyOk: verify.ok, issues: verify.issues, fixed,
			window: windowInfo, quarantined: start.quarantined, quarantineMessage: start.quarantineMessage,
			start, logPath: start.log || engineLogPathOf(args),
			entryUrl: start.ok ? await latestTokenUrlWithRetry() : null,
			message: start.message
		};
	}

	// 窗口模式：等窗口里的启动序列把引擎拉起来（同样用 HTTP 健康判定）
	const up = await waitForEngine(ENGINE_PORT, args.waitMs, 300, engineHealth);
	if (up) {
		writeEngineIntent(args, "start", { source: "boot-window" });
		recordStartedSnapshot(args, { ok: true });
		return {
			ok: true, alreadyRunning: false, verifyOk: verify.ok, issues: verify.issues, fixed,
			window: windowInfo, quarantined: [], logPath: engineLogPathOf(args),
			entryUrl: up ? await latestTokenUrlWithRetry() : null,
			message: `引擎已启动并就绪（${ENGINE_PORT}）。`
		};
	}
	// 2026-11-28：窗口路径失败**不再直接判死**——回退到「重启引擎」用的直达启动（同一条 startEngine 路径）。
	// 用户体感：以前"启动"不行、必须点"重启"；现在两条路能力对齐。
	onLog(`窗口路径 ${Math.round(args.waitMs / 1000)}s 内未就绪，回退直达启动（与「重启引擎」同路径）…`);
	recordPreStartDiff(args);
	const fallback = await startEngineWithQuarantine({ profileDir: args.profile, dshCmd: args.dsh, isolateFailedEntries, waitMs: args.waitMs, cwd: args.cwd });
	recordStartedSnapshot(args, { ok: fallback.ok });
	if (fallback.ok) writeEngineIntent(args, "start", { source: "boot-fallback" });
	return {
		ok: fallback.ok, alreadyRunning: false, verifyOk: verify.ok, issues: verify.issues, fixed,
		window: windowInfo, fallback: "direct", quarantined: fallback.quarantined, quarantineMessage: fallback.quarantineMessage,
		start: fallback, logPath: fallback.log || engineLogPathOf(args),
		entryUrl: fallback.ok ? await latestTokenUrlWithRetry() : null,
		message: fallback.ok
			? `可见启动窗口在 ${Math.round(args.waitMs / 1000)}s 内未就绪，已回退直达启动成功：${fallback.message}`
			: `可见启动窗口未就绪；回退直达启动也失败：${fallback.message}`
	};
}

// ---------------------------------------------------------------- 常驻守护
function acquireLock(lockPort) {
	return new Promise((resolveLock) => {
		const server = createLockServer();
		// 同步异常（如端口越界）也要能落到结果里，避免未捕获拒绝
		server.once("error", (error) => resolveLock({ error }));
		try {
			server.listen(lockPort, "127.0.0.1", () => resolveLock(server));
		} catch (error) {
			resolveLock({ error });
		}
	});
}

/**
 * 判定一段进程命令行是不是**本端口、本 profile 的 open-boot 启动器**。
 * 1.3.2 修（PID 复用误杀）：`.open-boot.pid` 只有 pid + app 标记，Windows 把旧 pid 复用给
 * 一个普通的 node（例如 3080 的 dsh web）后，仅凭"映像是 node"就回收会打到别的进程。
 * 必须同时看到 open-boot 脚本名 + `--port <本端口>` + 本 profile 路径（或 --profile-name 简写）。
 * 纯函数，便于单测。
 */
function isOwnLauncherCommandLine(line, args) {
	const text = String(line ?? "");
	// 必须是命令行里的脚本路径段（`\bin\open-boot.mjs` / `bin/open-boot.mjs`），
	// 不能只是别的文件名里恰好带了 open-boot 字样（例如 not-open-boot.mjs）。
	if (!/(?:^|[\\/"\s])open-boot(?:\.mjs)?(?=["'\s]|$)/i.test(text)) return false;
	const port = String(args?.port ?? "");
	if (!port || !new RegExp(`--port(?:=|\\s+)${port}(?:\\s|$)`).test(text)) return false;
	// 只认**参数值**，不能全命令行里 includes —— 安装形态的脚本路径本身就在 profile 目录里
	// （`<profile>\node_modules\dsh-drydock\bin\open-boot.mjs`），那样 profile 校验会恒真。
	const valueOf = (flag) => {
		const m = new RegExp(`${flag}(?:=|\\s+)(?:"([^"]+)"|'([^']+)'|(\\S+))`).exec(text);
		return m ? (m[1] ?? m[2] ?? m[3] ?? null) : null;
	};
	const profileArg = valueOf("--profile");
	if (profileArg !== null) {
		try {
			const a = resolve(String(args?.profile ?? "")).replace(/\\/g, "/").toLowerCase();
			const b = resolve(profileArg).replace(/\\/g, "/").toLowerCase();
			return a !== "" && a === b;
		} catch { return false; }
	}
	// 外置自启/快捷方式形态只写 `--profile-name <目录名>`（open-boot.mjs parseArgs 会展开）
	const nameArg = valueOf("--profile-name");
	if (nameArg === null) return false;
	try { return nameArg.toLowerCase() === basename(String(args?.profile ?? "")).toLowerCase(); } catch { return false; }
}

/** 读启动器 pid 文件并做存活 + 身份校验（取不到可信 pid 返回 null）。 */
function readLivePid(args) {
	try {
		const file = pidPathOf(args);
		if (!existsSync(file)) return null;
		const age = Date.now() - statSync(file).mtimeMs;
		if (age > 24 * 60 * 60 * 1000) return null; // 超过一天的 PID 文件不再可信
		// 2026-11-28 修：这里原本读的是 `readPidInfo()`（= 引擎的 `.rescue-daemon.pid`），
		// 把**引擎 pid 当成启动器 pid**——既会让"卡死启动器回收"判断错对象，也可能误杀引擎。
		// 启动器自己的归属文件是 `.open-boot.pid`，必须读它并校验 app 标记。
		const info = readJsonFile(file);
		if (info === null || typeof info !== "object") return null;
		if (info.app !== LAUNCHER_APP) return null;
		const pid = Number(info.pid);
		if (!Number.isInteger(pid) || pid <= 0) return null;
		if (!isAlive(pid)) return null;
		const image = processImage(pid);
		if (image !== null && !/^node(\.exe)?$/.test(image)) {
			supLog(args, `启动器 pid 文件里的 ${pid} 现在是 ${image}（不是 node），忽略以免误杀`);
			return null;
		}
		// 1.3.2 修：映像是 node 只说明"能跑 JS"，不能证明它还是这个启动器（旧 pid 会被复用给
		// dsh web 等别的 node 进程）——必须再验命令行：open-boot + 本端口 + 本 profile。
		// 读不到命令行时也**不认领**：宁可不回收，也不把别人的进程当卡死启动器结束。
		const cmd = processCommandLine(pid);
		if (!cmd.ok) {
			supLog(args, `无法确认 pid ${pid} 的命令行（${cmd.reason ?? "未知原因"}），不把它当启动器回收`);
			return null;
		}
		if (!isOwnLauncherCommandLine(cmd.line, args)) {
			supLog(args, `启动器 pid 文件里的 ${pid} 命令行不是本端口/本 profile 的 open-boot 启动器，忽略以免误杀`);
			return null;
		}
		return pid;
	} catch { return null; }
}

/**
 * 确保 3081 上有**本启动器**在跑。
 * 审计③ L4：判定用 HTTP 握手 + 身份，而不是"端口能连"；
 *           端口被别的东西占用时明确报错（不假健康、不静默漂移、不杀别人的进程）。
 */
async function ensureServer(args) {
	const health = await launcherHealth(args.port);
	if (health.ok) return { ok: true, alreadyRunning: true, state: "up", identity: health.identity, pid: health.json?.pid ?? null };

	if (await probe(args.port)) {
		await sleep(3000); // 二次确认，避免抖动
		const retry = await launcherHealth(args.port);
		if (retry.ok) return { ok: true, alreadyRunning: true, state: "up", identity: retry.identity, pid: retry.json?.pid ?? null };
		const owner = portOwner(args.port);
		// 2026-11-28 事故：3081 端口被**本工具自己卡死的启动器**占着时，旧逻辑判 "foreign" 永远不回收，
		// 于是守护陪着一起僵住（11:13–13:06 两小时空窗）。这里先核对"占用者 = pid 文件里的自己 + node"，
		// 是就先给 15s 再握手；仍不通才回收重拉。真正的"外人"保持原来的只报告、不动手。
		const recorded = readLivePid(args);
		const ownerImage = owner === null ? null : processImage(owner);
		if (isOwnLauncherOwner({ owner, recordedPid: recorded, image: ownerImage })) {
			supLog(args, `端口 ${args.port} 被本工具的启动器 pid ${owner} 占用但身份握手失败：等待 15s 再确认`);
			if (await waitForEngine(args.port, 15000, 500, launcherHealth)) {
				return { ok: true, alreadyRunning: true, state: "up" };
			}
			supLog(args, `启动器 pid ${owner} 持续无响应，回收后重拉`);
			try {
				process.kill(owner);
			} catch (error) {
				supLog(args, `无法回收 pid ${owner}：${error instanceof Error ? error.message : String(error)}`);
				return { ok: false, alreadyRunning: false, state: "stuck", message: `启动器 pid ${owner} 无响应且无法结束：${error instanceof Error ? error.message : String(error)}` };
			}
			// 等端口真正空出来（Windows 回收进程后监听者通常几百毫秒内消失）
			for (let i = 0; i < 10; i++) {
				if (!(await probe(args.port))) break;
				await sleep(500);
			}
		} else {
			return {
				ok: false, alreadyRunning: false, state: "foreign", portOwner: owner,
				message: `端口 ${args.port} 被非本工具进程占用（pid ${owner ?? "未知"}）：本工具不会在此端口重复拉起，也不会结束别人的进程。请结束该进程或改用 --port（并把浏览器主页改成新端口）。`
			};
		}
	}

	const livePid = readLivePid(args);
	if (livePid) {
		supLog(args, `pid ${livePid} 存活但 ${args.port} 未通过 HTTP 握手，等待 15s`);
		if (await waitForEngine(args.port, 15000, 500, launcherHealth)) return { ok: true, alreadyRunning: true, state: "up" };
		try {
			process.kill(livePid);
			supLog(args, `回收卡死的启动器 pid ${livePid}`);
			await sleep(1000);
		} catch (error) {
			supLog(args, `无法回收 pid ${livePid}：${error.message}`);
			return { ok: false, alreadyRunning: false, state: "stuck", message: `启动器 pid ${livePid} 无响应且无法结束：${error.message}` };
		}
	}

	let logFd = null;
	// 1.3.0 P5：desktop 持锁期间 profile 只读——启动器日志/pid 都不写 profile：
	// 日志改落系统临时目录，pid 文件跳过（--ensure/--supervise 在桌面版运行中也能只读服役）。
	const lockedDesktop = isDesktopLocked(args.profile);
	const launcherLog = lockedDesktop ? join(tmpdir(), `open-boot-desktop-${args.port}.log`) : logPathOf(args);
	try {
		logFd = openSync(launcherLog, "a");
		// 注意：这里**故意不用 windowsHide:true**。libuv 的 windowsHide 会设置
		// STARTF_USESHOWWINDOW/SW_HIDE，而该状态会被子进程继承——那样下面 boot()
		// 弹出的启动窗口也会是隐藏的（"平时隐藏、拉起引擎时弹窗"就失效了）。
		// detached 已经保证它没有控制台、不会闪窗，所以无需 windowsHide。
		// cwd 用稳定目录（审计③ L2）：启动器自己的 cwd 也不能留在本包/profile 目录里。
		const child = spawn(process.execPath, [SELF, "--profile", args.profile, "--port", String(args.port), "--dsh", args.dsh], {
			cwd: resolveEngineCwd(args.cwd), detached: true, stdio: ["ignore", logFd, logFd]
		});
		child.unref();
		if (!lockedDesktop) {
			writeFileSync(pidPathOf(args), JSON.stringify({
				app: LAUNCHER_APP, pid: child.pid, port: args.port, profile: args.profile,
				startedAt: new Date().toISOString(), launcherPid: process.pid
			}) + "\n", "utf8");
		}
		supLog(args, `已拉起启动器 pid ${child.pid}（cwd ${resolveEngineCwd(args.cwd)}）`);
	} catch (error) {
		supLog(args, `拉起失败：${error.message}`);
		return { ok: false, alreadyRunning: false, state: "error", message: `拉起启动器失败：${error.message}` };
	} finally {
		if (logFd !== null) { try { closeSync(logFd); } catch { } }
	}

	const up = await waitForEngine(args.port, 25000, 500, launcherHealth);
	supLog(args, up ? `端口 ${args.port} 就绪（HTTP 握手通过）` : `端口 ${args.port} 超时未就绪（未通过 HTTP 握手）`);
	return { ok: up, alreadyRunning: false, state: up ? "spawned" : "timeout", message: up ? `已在 ${args.port} 拉起启动器。` : `启动器在 25s 内未就绪，见 ${launcherLog}` };
}

/**
 * 上一次守护有没有留下"正常退出"记录？
 * 审计③ L3 的可观测性缺口：Windows 上被 taskkill /F 或杀软强制结束的进程**无法**执行任何退出钩子
 * （Node 的 SIGTERM handler 在 Windows 上也不会被触发），所以"守护静默消失"只能靠**事后对账**发现：
 * 若日志里最后一次"守护启动"之后没有"进程退出"行，就说明上次是被外部强制结束的。
 */
function previousRunWasUnclean(args) {
	try {
		const text = readFileSync(join(args.profile, SUP_LOG), "utf8");
		const lines = text.split(/\r?\n/);
		let lastStart = -1;
		let lastExit = -1;
		for (let i = 0; i < lines.length; i++) {
			if (lines[i].includes("守护启动：")) lastStart = i;
			// 只认"守护模式"自己的退出行：同目录日志里还有 --ensure/--status 等其它模式的退出行，不能混算
			if (lines[i].includes("进程退出：") && lines[i].includes("模式 supervise")) lastExit = i;
		}
		if (lastStart < 0) return null; // 首次运行
		if (lastExit > lastStart) return null; // 上次正常退出过
		return { line: lines[lastStart], index: lastStart };
	} catch { return null; }
}

async function supervise(args) {
	const lockPort = lockPortOf(args.port);
	if (lockPort === null) {
		supLog(args, `✘ 无法推导守护锁端口：启动器端口 ${args.port} + 1000 超过 65535。请改用 1..64535 的端口（默认 3081）。`);
		return 1;
	}
	const lock = await acquireLock(lockPort);
	if (!lock || lock.error) {
		supLog(args, `已有守护占用锁端口 ${lockPort}（${lock?.error?.code || "EADDRINUSE"}），本进程退出`);
		return 0;
	}
	const unclean = previousRunWasUnclean(args);
	if (unclean) {
		supLog(args, `⚠ 上一次守护没有留下正常退出记录（很可能被 taskkill /F 或杀软强制结束，Windows 上这类结束无法写日志）；上次启动于：${unclean.line}`);
	}
	const heartbeatMs = Math.max(60 * 1000, args.heartbeatMin * 60 * 1000);
	supLog(args, `守护启动：每 ${args.interval}s 检查 ${args.port}（锁端口 ${lockPort}，心跳每 ${args.heartbeatMin} 分钟，pid ${process.pid}）`);
	let lastHeartbeatAt = 0;
	let lastState = null;
	let lastEngineOk = null;
	let desktopNoted = false;
	for (;;) {
		try {
			const result = await ensureServer(args);
			// 1.2.0 E2（§3.7.4）：每个心跳做三项自启校验（Run 键 / .vbs 与 open-boot.mjs / 锁端口归属），
			// 任一失败 → 进程内重建自启（不 spawn 外部进程）。防抖/停止/墓碑全在 lib/autostart-heal.mjs 里判定。
			try {
				// 1.3.0 P5：desktop profile 的引擎由桌面应用托管，不跑自启自愈（它会写 profile 的 .drydock 状态与 health.log）。
				if (!isDesktopProfile(args.profile)) await maybeHealAutostart(args);
			} catch (error) {
				supLog(args, `【自启自愈】检查异常（不影响守护）：${error instanceof Error ? error.message : String(error)}`);
			}
			// 2026-11-28：守护除了"保证 3081 有服务"，现在也盯引擎健康（引擎掉线是本次事故的主症状）。
			const engine = await engineHealth(ENGINE_PORT);
			// 1.3.0 P5：desktop profile 持锁期间不写 .drydock/watchdog.json（profile 只读）。
			if (!isDesktopProfile(args.profile)) {
				writeWatchdogState(args, applyHealthCheck(readWatchdogState(args), { now: Date.now(), engineOk: engine.ok }));
			}
			if (engine.ok) {
				// D（§14 六）：引擎被"不写 PID 文件"的路径替换过时，心跳顺手把 PID 文件刷成真实端口主人（只核对后刷新，不杀进程）。
				// 1.3.0 P5：desktop profile 持锁只读，不刷新 profile 内 pid 文件。
				if (!isDesktopProfile(args.profile)) {
					const refreshed = refreshEnginePid(args.profile, ENGINE_PORT);
					if (refreshed.ok && refreshed.changed) {
						supLog(args, `【看门狗】PID 文件陈旧：已刷新为端口主人 pid ${refreshed.pid}（原记录 ${refreshed.previousPid ?? "无"}）。`);
					}
				}
				// ── 1.2.0 A1（§3.1）：last-good 判定 ─────────────────────────────────
				// 每次心跳都调（稳定窗口需要后续心跳"过窗口"）；lib 内部幂等，不会 churn。
				// 任何异常/写失败只记日志 —— 快照**永不**拦守护、不碰 profile。
				try {
					const lastGoodHome = typeof process.env.DSH_HOME === "string" && process.env.DSH_HOME.trim() !== ""
						? process.env.DSH_HOME.trim()
						: join(homedir(), ".dsh");
					const enginePidInfo = readPidInfo(args.profile);
					const startedRaw = enginePidInfo && typeof enginePidInfo.startedAt === "string" ? Date.parse(enginePidInfo.startedAt) : NaN;
					const outcome = await maybeCertify({
						dshHome: resolve(lastGoodHome),
						profileDir: args.profile,
						port: ENGINE_PORT,
						health: engine,
						pid: enginePidInfo && Number.isInteger(enginePidInfo.pid) ? enginePidInfo.pid : null,
						bootStartedAt: Number.isFinite(startedRaw) ? startedRaw : null,
						restarted: lastEngineOk === false,
						bootAttempt: { source: "open-boot", waitedMs: null },
						bootLogTail: readEngineLog(args.profile, 16 * 1024),
						signatures: matchSignatures,
						log: (line) => supLog(args, line)
					});
					if (outcome && outcome.certified) supLog(args, `【last-good】已认证新快照 ${outcome.snapshotId}（${outcome.files} 个文件，稳定 ${outcome.stableMs}ms）`);
				} catch (error) {
					supLog(args, `【last-good】判定异常（不影响守护）：${error instanceof Error ? error.message : String(error)}`);
				}
			} else if (lastEngineOk !== false) {
				supLog(args, `【看门狗】引擎 ${ENGINE_PORT} 不健康（连续第 1 次）——继续观察（阈值 ${WATCHDOG_DEFAULTS.downThreshold} 次）。`);
			}
			const stateKey = `${result.state}:${result.identity || ""}`;
			if (stateKey !== lastState) {
				const detail = result.state === "up"
					? `${args.port} 正常（${result.identity}${result.pid ? ` pid ${result.pid}` : ""}）`
					: result.state === "foreign" ? `⚠ ${result.message}`
						: result.state === "spawned" ? "已拉起启动器"
							: result.state === "timeout" ? `⚠ 启动器未就绪：${result.message || ""}`
								: `⚠ ${result.message || result.state}`;
				supLog(args, `状态变化：${detail}`);
				lastState = stateKey;
				lastHeartbeatAt = Date.now();
			} else if (Date.now() - lastHeartbeatAt >= heartbeatMs) {
				const wd = readWatchdogState(args);
				const lastRestart = wd.lastRestartAt === null ? "" : `（最近 ${new Date(wd.lastRestartAt).toLocaleString("zh-CN", { hour12: false })}）`;
				supLog(args, `心跳：${args.port} ${result.ok ? "正常" : "异常"}（${result.identity || result.state}）；引擎 ${ENGINE_PORT} ${engine.ok ? "正常" : "未就绪"}；自动拉起 ${wd.autoRestarts} 次${lastRestart}；pid ${process.pid}`);
				lastHeartbeatAt = Date.now();
			}
			if (!engine.ok) {
				// 1.3.0 P5：desktop profile 的引擎由桌面应用托管，看门狗不得自动拉起（也不写状态/意图）。
				if (isDesktopProfile(args.profile)) {
					if (!desktopNoted) {
						supLog(args, `【看门狗】桌面 profile：引擎由桌面应用托管，跳过自动拉起（不 spawn/kill、不写状态）。`);
						desktopNoted = true;
					}
				} else {
					// 判定/退避/上限全在 lib/watchdog.mjs（假时钟可单测）；这里只负责执行与落日志。
					await runWatchdogStart(args);
				}
			}
			lastEngineOk = engine.ok;
		} catch (error) {
			supLog(args, `检查异常：${error.message}`);
			lastState = null;
		}
		await sleep(args.interval * 1000);
	}
}

// ---------------------------------------------------------------- 状态自检
/**
 * `--status`：一次性打印启动器/守护/引擎的真实状态（审计③ L3）。
 * 退出码：0 = 本启动器健康；1 = 启动器未就绪（被占用/未运行）。
 */
async function reportStatus(args) {
	const lockPort = lockPortOf(args.port);
	const lines = [];
	const launcher = await launcherHealthWithRetry(args.port);
	const tcp = await probe(args.port);
	const owner = tcp ? portOwner(args.port) : null;
	if (launcher.ok) {
		const json = launcher.json || {};
		lines.push(`启动器（${args.port}）：✔ 在跑（identity=${launcher.identity}${json.pid ? `，pid ${json.pid}` : ""}）`);
		if (json.profile) lines.push(`  上报 profile：${json.profile}；window=${json.window}；version=${json.version ?? "?"}`);
	} else if (tcp) {
		lines.push(`启动器（${args.port}）：✘ 端口被 pid ${owner ?? "未知"} 占用，但它不是本启动器（${launcher.error || "HTTP 握手失败"}）`);
		lines.push(`  ⚠ 浏览器主页若设为 http://127.0.0.1:${args.port}/ 会打开别人的服务；请结束该进程或改用 --port。`);
	} else {
		lines.push(`启动器（${args.port}）：✘ 没有监听者（未运行）`);
	}

	const lockOwner = lockPort === null ? null : portOwner(lockPort);
	lines.push(lockPort === null
		? `守护：✘ 无法推导锁端口（启动器端口 ${args.port} + 1000 超过 65535）`
		: `守护：${lockOwner ? `pid ${lockOwner} 持有锁端口 ${lockPort}（守护在跑）` : `无进程持有锁端口 ${lockPort}（守护未运行，或被外部结束过；见下方日志）`}`);

	const engine = await engineHealth(ENGINE_PORT);
	const engineTcp = engine.ok ? true : await probe(ENGINE_PORT);
	if (engine.ok) lines.push(`引擎（${ENGINE_PORT}）：✔ HTTP 握手正常（${engine.marker || `HTTP ${engine.status}`}）`);
	else if (engineTcp) lines.push(`引擎（${ENGINE_PORT}）：✘ 端口有监听者（pid ${portOwner(ENGINE_PORT) ?? "未知"}）但不是 dsh 引擎（HTTP 握手失败）`);
	else lines.push(`引擎（${ENGINE_PORT}）：✘ 未运行`);

	const launcherInfo = readJsonFile(pidPathOf(args));
	const engineInfo = readPidInfo(args.profile);
	lines.push(`启动器 PID 文件（.open-boot.pid）：${launcherInfo ? `${JSON.stringify(launcherInfo)}${isAlive(launcherInfo.pid) ? "（进程存活）" : "（进程已不存在）"}` : "无"}`);
	lines.push(`引擎 PID 文件（.rescue-daemon.pid）：${engineInfo ? JSON.stringify(engineInfo) : "无"}`);
	lines.push(`cwd：${process.cwd()}（引擎 cwd 使用 ${resolveEngineCwd(args.cwd)}）`);
	const hb = lastHeartbeat(args);
	lines.push(`日志：${join(args.profile, SUP_LOG)}；${logPathOf(args)}；${engineLogPathOf(args)}`);
	lines.push(`最后一次心跳：${hb || "（无心跳记录）"}`);

	// P1-5 健康留痕：把本次结论追加进 <profile>/health.log（ISO 时间 + OK/FAIL + engine/boot 端口状态），
	// 控制台同时给出「最近自检」行（本条 + 上一条，均取自该日志）。--status 仍然不改 profile 配置。
	const bootState = launcher.ok ? "up" : tcp ? "occupied" : "down";
	const engineState = engine.ok ? "up" : engineTcp ? "occupied" : "down";
	const entry = healthEntry({ ok: launcher.ok, bootState, port: args.port, engineState, enginePort: ENGINE_PORT });
	const previous = readLastHealthEntry(args.profile);
	// 1.3.0 P5 修正：desktop 应用运行中/持锁/探测失败（保守只读）都不写 health.log，状态照常打印。
	const written = isDesktopLocked(args.profile)
		? { ok: false, path: healthLogPath(args.profile), message: "桌面版运行中或无法确认已退出（只读）：未写 health.log" }
		: appendHealthLog(args.profile, entry);
	lines.push(`最近自检：${entry}${previous ? `（上一次：${previous}）` : "（此前无记录，本次为第一条）"}`);
	lines.push(written.ok
		? `自检日志：${written.path}（共 ${written.lines} 行；轮转保留最近 ${HEALTH_MAX_AGE_DAYS} 天 / 最多 ${HEALTH_MAX_LINES} 行）`
		: `自检日志：写入失败 —— ${written.message}`);

	const tail = readSupTail(args, 5);
	if (tail) lines.push(`日志尾部：\n${tail}`);
	return { ok: launcher.ok, message: lines.join("\n"), healthEntryText: entry, healthLog: written.path, previousHealthEntry: previous };
}

// ---------------------------------------------------------------- 开机自启
function autostartShimPath(args) { return join(args.profile, "open-boot-autostart.vbs"); }
function uiShimPath(args) { return join(args.profile, "open-boot-ui.vbs"); }

/**
 * 生成包装 .vbs 的正文。
 * 审计③ L8：**不再把 profile 路径写死在文件里**——WSH 按 ANSI 读取无 BOM 的 .vbs，
 * 中文用户名（C:\Users\张三\…）会被写成乱码。这里改为在运行时用 WScript.ScriptFullName
 * 推导自身所在目录（包装脚本就放在 profile 目录里），因此正文保持纯 ASCII。
 * node 可执行文件：能安全内嵌时内嵌（ASCII 路径），否则回退 %ProgramFiles%\nodejs\node.exe / PATH 上的 node。
 *
 * 1.2.0 E1（§3.7.3）外置版：同一套「运行时自解析」思路，只是 base = 外置根、脚本在 base\bin\open-boot.mjs、
 * profile 用 `--profile-name <ASCII 名>` 表达。通过 options 注入而不复制一份实现：
 *   - options.scriptRel：脚本相对 base 的路径（默认 profile 内 node_modules 形态）；
 *   - options.profileToken：VBS 表达式片段（默认 `--profile """ & base & """`；外置版是 `--profile-name web`
 *     或纯 ASCII 的绝对路径 `--profile ""C:\...""`）。
 */
function buildShimLines(args, mode, options = {}) {
	const execPath = process.execPath;
	const asciiExec = /^[\x00-\x7F]*$/.test(execPath);
	const scriptRel = options.scriptRel ?? "\\node_modules\\dsh-drydock\\bin\\open-boot.mjs";
	const profileToken = options.profileToken ?? `--profile """ & base & """`;
	const lines = [
		"Set fso = CreateObject(\"Scripting.FileSystemObject\")",
		"Set sh  = CreateObject(\"WScript.Shell\")",
		"base   = fso.GetParentFolderName(WScript.ScriptFullName)",
		`script = base & "${scriptRel}"`,
		"If Not fso.FileExists(script) Then",
		"  On Error Resume Next",
		"  Set lf = fso.OpenTextFile(base & \"\\open-boot-autostart.error.log\", 8, True)",
		"  lf.WriteLine Now & \" launcher script missing: \" & script",
		"  lf.Close",
		"  WScript.Quit 3",
		"End If"
	];
	if (asciiExec) {
		lines.push(`node = """${execPath}"""`);
	} else {
		lines.push("node = \"node\"");
		lines.push("pf = sh.ExpandEnvironmentStrings(\"%ProgramFiles%\")");
		lines.push("If fso.FileExists(pf & \"\\nodejs\\node.exe\") Then node = \"\"\"\" & pf & \"\\nodejs\\node.exe\" & \"\"\"\"");
	}
	if (mode === "supervise") {
		// VBS 里的引号要成对转义：`" """ ` = 空格 + 一个引号；`""" xxx """` = `" xxx "`。
		// 目标命令行： "<node>" "<script>" --supervise --profile "<base>" --port <port> --quiet
		lines.push(`sh.Run node & " """ & script & """ --supervise ${profileToken} --port ${args.port} --quiet", 0, False`);
	} else {
		lines.push(`sh.Run node & " """ & script & """ --ensure ${profileToken} --port ${args.port} --quiet", 0, True`);
		lines.push(`sh.Run "http://127.0.0.1:${args.port}/", 1, False`);
	}
	return lines;
}

/**
 * 写 .vbs 包装脚本（审计③ L8）：
 *  - 正文纯 ASCII → 直接写 ASCII；万一含非 ASCII → 写 UTF-16LE + BOM（WSH 认得带 BOM 的 Unicode 脚本）。
 *  - 写完**回读校验**（字节数 + 每条命令行都在），校验不过就抛错：宁可不装自启，也不装一个坏的。
 */
function writeShim(path, runLines) {
	const body = ["' Generated by dsh-drydock. Safe to delete.", ...runLines].join("\r\n") + "\r\n";
	const asciiSafe = /^[\x00-\x7F]*$/.test(body);
	const encoded = asciiSafe ? Buffer.from(body, "ascii") : Buffer.from(`\uFEFF${body}`, "utf16le");
	writeFileSync(path, encoded);
	const readBack = readFileSync(path);
	if (!readBack.equals(encoded)) throw new Error(`回读校验失败：${path} 写入 ${encoded.length} 字节、读回 ${readBack.length} 字节`);
	const text = asciiSafe ? readBack.toString("ascii") : readBack.subarray(2).toString("utf16le");
	for (const line of runLines) {
		if (!text.includes(line)) throw new Error(`回读校验失败：${path} 缺少命令行 ${JSON.stringify(line.slice(0, 60))}…`);
	}
	return { path, bytes: encoded.length, encoding: asciiSafe ? "ascii" : "utf-16le+bom", verified: true };
}

function regQuery(name) {
	if (process.platform !== "win32") return { status: 2, value: "" };
	const out = spawnSync("reg", ["query", RUN_KEY, "/v", name], { windowsHide: true, encoding: "utf8" });
	if (out.status !== 0) return { status: 1, value: "" };
	const match = /REG_SZ\s+(.+)\s*$/m.exec(out.stdout || "");
	return { status: 0, value: match ? match[1].trim() : "" };
}

/** 列出 `HKCU\...\Run` 下的全部值（name/type/data）。非 Windows 返回 `[]`；**读取失败返回 null**（≠ 没有值）。 */
export function listRunValues() {
	if (process.platform !== "win32") return [];
	const out = spawnSync("reg", ["query", RUN_KEY], { windowsHide: true, encoding: "utf8", timeout: 10000 });
	if (out.status !== 0 || !out.stdout) return null;
	const values = [];
	for (const line of out.stdout.split(/\r?\n/)) {
		// 值行形如：`    DSHWebFront    REG_SZ    "C:\Windows\System32\wscript.exe" //nologo "…vbs"`
		const m = /^\s{2,}(\S+)\s+(REG_[A-Z_]+)\s+(.*)$/.exec(line);
		if (m) values.push({ name: m[1], type: m[2], data: m[3].trim() });
	}
	return values;
}

/**
 * 从自启值数据里解析"被启动的脚本路径"（本工具生成的形态：
 * `"C:\Windows\System32\wscript.exe" //nologo "<abs>\open-boot-autostart.vbs"`）。
 * 容错：优先取最后一个 `.vbs` 引号路径；退化为任意 `.vbs` 绝对路径；解析不出返回 null。
 */
export function extractShimPath(data) {
	const text = String(data ?? "");
	const quoted = [...text.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
	const quotedVbs = [...quoted].reverse().find((p) => /\.vbs$/i.test(p));
	if (quotedVbs) return quotedVbs;
	const bare = /([A-Za-z]:\\[^"]*?\.vbs)(?=\s|$|"|;)/i.exec(text);
	return bare ? bare[1] : null;
}

/** 路径是否位于目录内（大小写无关；Windows 路径统一成正斜杠比较）。 */
function isInsideDir(child, dir) {
	const norm = (p) => resolve(p).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
	const c = norm(child);
	const d = norm(dir);
	return c === d || c.startsWith(`${d}/`);
}

/**
 * t31（F6）：判定一个 `DSHWeb*` 自启值该怎么处理 —— **按 profile 作用域**，纯函数便于单测。
 *
 * 之前 `--uninstall` 会删掉 Run 键下**所有** `DSHWeb*`，与 `--profile` 指向哪个 profile 无关：
 * 在一次临时/非默认 profile 的卸载里，会顺手删掉**另一个 profile**（例如真机）的开机自启项。
 * 现在的判定：
 *   · 数据指向的脚本在**目标 profile 目录内** → 删（属于本 profile）；
 *   · 脚本文件**不存在**（死指针，含历史 `DSHWebRescue` 指向的已消失路径）→ 删（留着只会误导）；
 *   · 其它（指向别的 profile / 其它工具写的 `DSHWeb*` / 数据里没有 .vbs 路径）→ **保留并报告**。
 * @returns {{action:"delete"|"keep", reason:string, shim:string|null}}
 */
export function classifyAutostartValue(value, { profileDir } = {}) {
	const shim = extractShimPath(value?.data);
	if (!shim) {
		return { action: "keep", reason: "跳过：数据里没有 .vbs 脚本路径（不是本工具写的形态）", shim: null };
	}
	if (profileDir && isInsideDir(shim, profileDir)) {
		return {
			action: "delete",
			reason: existsSync(shim)
				? `属于本 profile（${dirname(shim)}）`
				: `属于本 profile 且脚本已不存在（死指针）：${shim}`,
			shim
		};
	}
	if (!existsSync(shim)) return { action: "delete", reason: `死指针：脚本文件不存在（${shim}）`, shim };
	return { action: "keep", reason: `跳过：属于其它 profile（${dirname(shim)}）`, shim };
}

/** 文件名安全的时间戳：`YYYYMMDD-HHmmss`（注册表备份用）。 */
function fileStamp(date = new Date()) {
	const p = (n) => String(n).padStart(2, "0");
	return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

/** t31：删除前把整个 Run 键导出到 `<profile>\.plugin-manager\registry-backup-<ts>.reg`（失败只告警，不阻断）。 */
export function backupRunKey(profileDir, { timeoutMs = 15000, now = new Date() } = {}) {
	const dir = join(profileDir, ".plugin-manager");
	const file = join(dir, `registry-backup-${fileStamp(now)}.reg`);
	if (process.platform !== "win32") return { ok: false, path: file, message: "非 Windows：跳过注册表备份" };
	try { mkdirSync(dir, { recursive: true }); }
	catch (error) { return { ok: false, path: file, message: `⚠ 注册表备份失败（不阻断）：无法创建 ${dir}（${error.message}）` }; }
	const out = spawnSync("reg", ["export", RUN_KEY, file, "/y"], { windowsHide: true, encoding: "utf8", timeout: timeoutMs });
	const detail = out.error ? `${out.error.code || "spawn-error"} ${out.error.message}`.trim() : (out.stderr || "").trim();
	if (out.error || out.status !== 0 || !existsSync(file)) {
		return { ok: false, path: file, message: `⚠ 注册表备份失败（不阻断）：${detail || `reg export exit ${out.status}`}` };
	}
	return { ok: true, path: file, message: `已备份注册表 Run 键 → ${file}` };
}

/**
 * t31（F6）：**按 profile 作用域**清理 `DSHWeb*` 自启值（含死指针），其余值报告而不删。
 *
 * @param {object} args 解析后的参数（必须带 profile）
 * @param {object} deps 可注入依赖（测试用）：{ listValues, deleteValue, exportKey }
 * @returns {{ok, readable, removed, deleted, kept, failed, backup, message}}
 */
export function removeProfileRunValues(args = {}, deps = {}) {
	const listValues = deps.listValues ?? listRunValues;
	const deleteValue = deps.deleteValue ?? ((name) => spawnSync("reg", ["delete", RUN_KEY, "/v", name, "/f"], { windowsHide: true, encoding: "utf8", timeout: 10000 }));
	const exportKey = deps.exportKey ?? backupRunKey;
	if (!args || typeof args.profile !== "string" || args.profile.trim() === "") {
		return {
			ok: false, readable: false, removed: [], deleted: [], kept: [], failed: [], backup: null,
			message: "⚠ 拒绝清理自启值：缺少明确的 --profile 目标（按 profile 作用域清理必须知道自己在为哪个 profile 卸载）"
		};
	}
	if (process.platform !== "win32" && deps.listValues === void 0 && deps.deleteValue === void 0 && deps.exportKey === void 0) {
		// 生产路径在非 Windows 上直接跳过（没有 HKCU\...\Run）。
		// **但注入了依赖时不要提前返回**：那是「纯逻辑 + 假注册表」的可证伪测试路径，
		// 2026-12-03 之前它被这条守卫挡掉，导致 t31 的注入式断言只能在 Windows 跑（ubuntu 腿因此红）。
		return { ok: true, skipped: true, readable: false, removed: [], deleted: [], kept: [], failed: [], backup: null, message: "非 Windows：跳过注册表清理" };
	}
	const values = listValues();
	if (values === null) {
		return {
			ok: true, skipped: false, readable: false, removed: [], deleted: [], kept: [], failed: [], backup: null,
			message: `⚠ 无法读取注册表 ${RUN_KEY}（reg query 失败或被安全策略拦截）：DSHWeb* 自启残留**未确认**，请人工用 reg query 核对`
		};
	}
	const planned = values
		.filter((value) => RUN_VALUE_PREFIX.test(value.name))
		.map((value) => ({ ...value, verdict: classifyAutostartValue(value, { profileDir: args.profile }) }));
	const toDelete = planned.filter((item) => item.verdict.action === "delete");
	const kept = planned
		.filter((item) => item.verdict.action === "keep")
		.map((item) => ({ name: item.name, type: item.type, data: item.data, reason: item.verdict.reason, shim: item.verdict.shim }));

	// 删除前先备份（仅当真要删；失败只告警，不阻断）
	const backup = toDelete.length > 0
		? exportKey(args.profile)
		: { ok: true, skipped: true, path: null, message: "没有需要删除的值（无需备份）" };

	const deleted = [];
	const failed = [];
	for (const item of toDelete) {
		const out = deleteValue(item.name) || {};
		const detail = (out.stderr || out.stdout || (out.error ? out.error.message : "")).trim();
		if (out.status === 0 || deps.deleteValue) deleted.push({ name: item.name, type: item.type, data: item.data, reason: item.verdict.reason, shim: item.verdict.shim });
		else failed.push({ name: item.name, message: detail || `reg delete exit ${out.status}` });
	}

	// 输出：已删除 / 已跳过 两块逐条（键名 + 类型 + 数据 + 判定理由）→ 卸载输出本身可当审计证据
	const lines = [];
	lines.push(`按 profile 作用域清理（目标 profile：${args.profile}）`);
	if (backup?.message) lines.push(`备份：${backup.message}`);
	if (deleted.length > 0) {
		lines.push(`已删除（${deleted.length}）：`);
		for (const item of deleted) lines.push(`   · ${item.name}  ${item.type}  ${item.data}  —— ${item.reason}`);
	} else {
		lines.push("已删除（0）：没有属于本 profile 的 DSHWeb* 值");
	}
	if (kept.length > 0) {
		lines.push(`已跳过（${kept.length}，未删除）：`);
		for (const item of kept) lines.push(`   · ${item.name}  ${item.type}  ${item.data}  —— ${item.reason}`);
	}
	if (failed.length > 0) {
		lines.push(`删除失败（${failed.length}）：`);
		for (const item of failed) lines.push(`   ✘ ${item.name}：${item.message}`);
	}
	return {
		ok: failed.length === 0, skipped: false, readable: true,
		removed: deleted.map((item) => item.name), deleted, kept, failed, backup,
		message: lines.join("\n")
	};
}

/**
 * @deprecated t31 起名字不再准确（不再"删所有 DSHWeb*"，而是按 profile 作用域）。
 * 保留导出仅为兼容既有引用；新代码请用 `removeProfileRunValues(args)`。
 */
export function removeDsWebRunValues(args) {
	return removeProfileRunValues(args);
}

/**
 * `--autostart-status`（审计③ L3）：除了注册表值，还校验
 *   ① 包装脚本是否存在 ② 守护是否持有锁端口 ③ 3081 上是不是本启动器
 * 1.2.0 E1/E2 增补：`external=ok|missing|stale` + `externalVersion`（§3.7.3 验收 2）、
 * 自启墓碑 / 安装标记 / 自愈状态（防抖与放弃）。
 * 探针全部可注入（测试用假注册表 + 假 fs + 假时钟，不碰真实注册表）。
 */
async function autostartStatus(args, deps = {}) {
	if ((deps.platform ?? process.platform) !== "win32") return { ok: false, message: "开机自启管理目前仅支持 Windows。" };
	const fileExists = deps.fileExists ?? existsSync;
	const query = deps.regQuery ? deps.regQuery() : regQuery(AUTOSTART_NAME);
	const value = typeof query?.value === "string" ? query.value : "";
	const shimFromReg = extractShimPath(value);
	const shimPath = shimFromReg ?? autostartShimPath(args);
	const shimExists = fileExists(shimPath);
	const lines = [];
	if (query.status !== 0) {
		lines.push(`${AUTOSTART_NAME}：未安装`);
		lines.push(`  （可执行：node ${SELF} --install-autostart）`);
	} else {
		lines.push(`${AUTOSTART_NAME}：已安装`);
		lines.push(`  命令：${query.value}`);
		lines.push(`  包装脚本：${shimPath} ${shimExists ? `✔ 存在（${statSync(shimPath).size} 字节）` : "✘ 不存在（自启会失败，请重新 --install-autostart）"}${shimFromReg ? "" : "（注册表未指向本工具的 vbs）"}`);
	}
	const lockPort = lockPortOf(args.port);
	const lockOwner = deps.portOwner ? deps.portOwner(lockPort) : (lockPort === null ? null : portOwner(lockPort));
	lines.push(`  守护进程：${lockPort === null ? `✘ 无法推导锁端口（启动器端口 ${args.port} + 1000 超过 65535）`
		: lockOwner ? `✔ pid ${lockOwner} 持有锁端口 ${lockPort}` : `✘ 无进程持有锁端口 ${lockPort}（守护未运行；下次登录会由自启拉起）`}`);
	const checkLauncher = deps.launcherHealth ?? launcherHealthWithRetry;
	const checkProbe = deps.probe ?? probe;
	const launcher = await checkLauncher(args.port);
	const portBusy = launcher.ok ? false : await checkProbe(args.port);
	if (launcher.ok) lines.push(`  启动器（${args.port}）：✔ 在跑（${launcher.identity}）`);
	else if (portBusy) lines.push(`  启动器（${args.port}）：✘ 端口被 pid ${(deps.portOwner ?? portOwner)(args.port) ?? "未知"} 占用，不是本启动器`);
	else lines.push(`  启动器（${args.port}）：✘ 未运行`);
	lines.push(`  最近心跳：${lastHeartbeat(args) || "（无）"}`);

	// ── 1.2.0 E1：外置救援副本状态（external=ok|missing|stale + externalVersion）──
	const externalRoot = externalRootOf(args, deps);
	const statusOf = deps.externalStatus ?? ((opts) => externalStatus(opts));
	const external = statusOf({ externalRoot, selfVersion: deps.version ?? rescueVersion(), sourceRoot: deps.sourceRoot ?? join(dirname(SELF), "..") });
	const shimIsExternal = shimFromReg !== null && isInsideDir(shimFromReg, externalRoot);
	lines.push(`  外置副本：external=${external.state} externalVersion=${external.version ?? "无"}（${external.reason}）`);
	lines.push(`  外置路径：${externalRoot}${shimIsExternal ? "（Run 键正指向外置 .vbs ✔）" : shimFromReg ? "（Run 键指向 profile 内 .vbs）" : ""}`);

	// ── 1.2.0 E2：墓碑 / 安装标记 / 自愈状态（只报不修；修在 --supervise 心跳里）──
	const tombstoned = fileExists(autostartTombstonePath(args.profile));
	const marker = readAutostartMarker(args.profile);
	const heal = healStatus(deps.healState ?? readHealState(args));
	lines.push(`  自启墓碑：${tombstoned ? "⚠ 存在 autostart.disabled（显式卸载过；自愈不会复活自启，重新安装用 --install-autostart）" : "无（自愈允许生效）"}`);
	lines.push(`  安装标记：${marker ? `✔ ${autostartMarkerPath(args.profile)}（port ${marker.port ?? "?"}）` : "无（从未装过自启；自愈不会擅自安装）"}`);
	lines.push(`  自愈状态：${heal.stopped ? "⚠ 已停止（连续修复失败后放弃）" : "启用"}；连续失败 ${heal.consecutiveFailures} 次；最近一次 ${heal.lastAttemptAt === null ? "无" : `${new Date(heal.lastAttemptAt).toISOString()} ${heal.lastAttemptOk ? "成功" : "失败"}（${heal.lastReason ?? "?"}）`}`);
	return { ok: true, installed: query.status === 0, shimExists, external, tombstoned, marker, heal, message: lines.join("\n") };
}

// ---------------------------------------------------------------- 自启墓碑 / 安装标记（E2）
/**
 * 三个 profile 内文件（E1/E2 的状态全部落在 profile 里，不新增全局状态）：
 *   - `.drydock/autostart-installed.json`：**安装标记**（自愈只对「装过自启」的 profile 生效，
 *     绝不擅自给从没装过自启的用户装自启）；
 *   - `.drydock/autostart-heal.json`：自愈状态（防抖 / 连续失败 / stopped）；
 *   - `autostart.disabled`：显式卸载**墓碑**（存在时自愈不得复活自启）。
 */
function autostartMarkerPath(profileDir) { return join(profileDir, DRYDOCK_STATE_DIR, AUTOSTART_MARKER_FILE); }
function autostartTombstonePath(profileDir) { return join(profileDir, AUTOSTART_TOMBSTONE); }
function healStatePathOf(args) { return statePathOf(args, AUTOSTART_HEAL_FILE); }

function readHealState(args) {
	return normalizeHealState(readJsonFile(healStatePathOf(args)) ?? emptyHealState());
}

function writeHealState(args, state) {
	return writeJsonAtomic(healStatePathOf(args), normalizeHealState(state));
}

/** 安装成功 / 重新安装时清空自愈状态（含 stopped：用户明确重装 = 重新允许自愈）。 */
function resetHealState(args) {
	return writeHealState(args, emptyHealState());
}

/** 读安装标记；坏 JSON / 缺 profile 字段 → null（当成"没装过"）。 */
function readAutostartMarker(profileDir) {
	const raw = readJsonFile(autostartMarkerPath(profileDir));
	if (raw === null || typeof raw !== "object" || typeof raw.profile !== "string" || raw.profile === "") return null;
	return raw;
}

function writeAutostartMarker(profileDir, value) {
	const path = autostartMarkerPath(profileDir);
	const ok = writeJsonAtomic(path, { schema: "drydock-autostart/1", ...value });
	return { ok, path };
}

function clearAutostartMarker(profileDir) {
	try {
		const path = autostartMarkerPath(profileDir);
		if (existsSync(path)) unlinkSync(path);
		return { ok: true, path, removed: true };
	} catch (error) {
		return { ok: false, path: autostartMarkerPath(profileDir), removed: false, message: error instanceof Error ? error.message : String(error) };
	}
}

/** 写墓碑：显式卸载后自愈**不得**复活自启（2026-12-07 事故的"卸载后被复活"防护）。 */
function writeAutostartTombstone(profileDir, reason) {
	const path = autostartTombstonePath(profileDir);
	try {
		mkdirSync(profileDir, { recursive: true });
		writeFileSync(path,
			`# 自启已显式卸载（${new Date().toISOString()}）：${reason}\n`
			+ "# 本文件存在时 --supervise 的自愈**不会**复活自启；重新安装用 --install-autostart（会自动删除本文件）。\n",
			"utf8");
		return { ok: true, path };
	} catch (error) {
		return { ok: false, path, message: error instanceof Error ? error.message : String(error) };
	}
}

/** 清墓碑：只有用户显式 `--install-autostart` 才允许——自愈自己绝不删它。 */
function clearAutostartTombstone(profileDir) {
	const path = autostartTombstonePath(profileDir);
	try {
		if (!existsSync(path)) return { ok: true, path, removed: false };
		unlinkSync(path);
		return { ok: true, path, removed: true };
	} catch (error) {
		return { ok: false, path, removed: false, message: error instanceof Error ? error.message : String(error) };
	}
}

// ---------------------------------------------------------------- 救援层外部化（E1）
function rescueVersion() { return readVersion() ?? "0.0.0"; }

/** 本次调用的外置根（`--external-dir` 优先；否则按平台默认）。 */
function externalRootOf(args, deps = {}) {
	return externalRootFor({
		version: deps.version ?? rescueVersion(),
		externalDir: deps.externalDir ?? args.externalDir ?? null,
		platform: deps.platform ?? process.platform,
		env: deps.env ?? process.env,
		home: deps.home ?? homedir()
	});
}

/**
 * 外置 .vbs 里表达 profile 的片段（**必须纯 ASCII**）：
 *   ① 显式 `--profile-name <名>` → 原样使用；
 *   ② profile 就是 `<DSH_HOME>/profiles/<ASCII 名>` → 用 `--profile-name <名>`（运行时解析）；
 *   ③ 否则是纯 ASCII 绝对路径 → 直接内嵌（VBS 里 `""` 表示一个引号）；
 *   ④ 其它（非 ASCII 且非规范路径）→ 外置版无法安全表达，回落 profile 内 shim（1.1.7 行为）。
 */
function externalProfileArg(args, deps = {}) {
	const env = deps.env ?? process.env;
	const home = deps.home ?? homedir();
	if (typeof args.profileName === "string" && args.profileName !== "") {
		return { ok: true, token: `--profile-name ${args.profileName}`, name: args.profileName };
	}
	const canonical = profileNameOf(args.profile, { env, home });
	if (canonical !== null) return { ok: true, token: `--profile-name ${canonical}`, name: canonical };
	const text = String(args.profile ?? "");
	if (text !== "" && /^[\x00-\x7F]*$/.test(text) && !/["\r\n]/.test(text)) {
		return { ok: true, token: `--profile ""${text}""`, name: null, absolute: true };
	}
	return {
		ok: false,
		reason: `profile 路径既不是 <DSH_HOME>/profiles/<ASCII 名>，也不是纯 ASCII 绝对路径（${text}）：`
			+ "外置 .vbs 正文不能写非 ASCII 绝对路径，已回落 profile 内包装脚本（1.1.7 行为）"
	};
}

/**
 * E1：安装自启前准备外置救援层 —— 复制最小运行集、写外置包装 .vbs、写外置安装标记。
 * 复制失败/无法表达 profile 时**不阻断安装**：回落 profile 内 shim（1.1.7 行为），只告警。
 * @returns {{ok:boolean, skipped:boolean, root:string|null, autostartShim:string|null, uiShim:string|null, reason?:string, version?:string, status?:string, refreshed?:string, markerOk?:boolean}}
 */
function prepareExternalRescue(args, deps = {}) {
	const env = deps.env ?? process.env;
	const platform = deps.platform ?? process.platform;
	const version = deps.version ?? rescueVersion();
	const sourceRoot = deps.sourceRoot ?? join(dirname(SELF), "..");
	const externalDir = deps.externalDir ?? args.externalDir ?? null;
	const home = deps.home ?? homedir();
	const externalDeps = deps.externalDeps ?? {};
	if (deps.skipExternal === true) {
		return { ok: false, skipped: true, root: null, autostartShim: null, uiShim: null, reason: deps.skipReason ?? "跳过外置副本（调用方指定）" };
	}
	// 测试作用域（DSH_PM_RUN_KEY 指向测试专用键）不写全局外置根：避免跑测试污染真实 %LOCALAPPDATA%。
	// 显式 --external-dir 时不跳过（测试正是用临时目录注入这个逃生口）。
	if (externalDir === null && deps.allowTestScope !== true && typeof env.DSH_PM_RUN_KEY === "string" && env.DSH_PM_RUN_KEY.trim() !== "") {
		return {
			ok: false, skipped: true, root: null, autostartShim: null, uiShim: null,
			reason: "注册表处于测试作用域（DSH_PM_RUN_KEY 已设置）：跳过外置副本，避免写入真实 %LOCALAPPDATA%"
		};
	}
	const root = externalRootFor({ version, externalDir, platform, env, home });
	const profileArg = externalProfileArg(args, { env, home });
	if (!profileArg.ok) return { ok: false, skipped: true, root, autostartShim: null, uiShim: null, reason: profileArg.reason };
	const status = deps.status ?? externalStatus({ externalRoot: root, selfVersion: version, sourceRoot, deps: externalDeps });
	let refreshed = null;
	if (status.state !== "ok") {
		refreshed = deps.refresh
			? deps.refresh({ sourceRoot, externalRoot: root, version, deps: externalDeps })
			: refreshExternal({ sourceRoot, externalRoot: root, version, deps: externalDeps });
		if (!refreshed.ok) {
			return { ok: false, skipped: false, root, autostartShim: null, uiShim: null, reason: `复制外置副本失败（${refreshed.stage}）：${refreshed.error}` };
		}
	}
	try {
		const autostartShim = externalShimPath(root, "autostart");
		const uiShim = externalShimPath(root, "ui");
		const write = deps.writeShim ?? writeShim;
		const autostartInfo = write(autostartShim, buildShimLines(args, "supervise", { scriptRel: "\\bin\\open-boot.mjs", profileToken: profileArg.token }));
		write(uiShim, buildShimLines(args, "ensure", { scriptRel: "\\bin\\open-boot.mjs", profileToken: profileArg.token }));
		const marker = writeExternalMarker({
			externalRoot: root,
			marker: {
				profile: args.profile, port: args.port, version, profileName: profileArg.name,
				shims: { autostart: autostartShim, ui: uiShim }, installedAt: new Date().toISOString()
			},
			deps: externalDeps
		});
		return {
			ok: true, skipped: false, root, autostartShim, uiShim, version,
			profileArg: profileArg.token, status: status.state, refreshed: refreshed?.stage ?? (status.state === "ok" ? "reused" : "refreshed"),
			bytes: autostartInfo?.bytes ?? null, markerOk: marker.ok === true, marker
		};
	} catch (error) {
		return { ok: false, skipped: false, root, autostartShim: null, uiShim: null, reason: `写外置包装脚本失败：${error instanceof Error ? error.message : String(error)}` };
	}
}

/** profile 内 dsh-drydock 副本的版本（三方比对的第二方；缺失 → null）。 */
function profileCopyVersion(profileDir) {
	const raw = readJsonFile(join(profileDir, "node_modules", "dsh-drydock", "package.json"));
	return raw !== null && typeof raw === "object" && typeof raw.version === "string" && raw.version !== "" ? raw.version : null;
}

/**
 * E1：启动时三方比对（外置副本 / profile 内 / 自身 package.json）。
 *   - 外置缺失 → 回落 profile 内路径（1.1.7 行为），不动任何文件；
 *   - 外置版本或逐文件 sha256 与自身不一致 → 原子刷新（临时目录 + rename），失败只告警；
 *   - profile 内版本与自身不一致 → 只告警（profile 的包由插件安装器管理，启动器不越权改它）。
 * 绝不对启动失败负责：本函数内部吞掉所有异常。
 */
function syncExternalRescue(args, deps = {}) {
	const version = deps.version ?? rescueVersion();
	const sourceRoot = deps.sourceRoot ?? join(dirname(SELF), "..");
	const home = deps.home ?? homedir();
	const externalDeps = deps.externalDeps ?? {};
	const profileVersion = profileCopyVersion(args.profile);
	const base = { selfVersion: version, profileVersion, profileMismatch: profileVersion !== null && profileVersion !== version };
	try {
		const root = externalRootOf(args, { version, platform: deps.platform, env: deps.env, home, externalDir: deps.externalDir });
		const status = deps.status ?? externalStatus({ externalRoot: root, selfVersion: version, sourceRoot, deps: externalDeps });
		if (status.state === "missing") {
			return { ...base, action: "fallback", state: "missing", externalVersion: null, root, message: `外置副本缺失（${root}）：回落 profile 内路径（1.1.7 行为）` };
		}
		if (status.state === "ok") {
			return { ...base, action: "ok", state: "ok", externalVersion: status.version, root, message: status.reason };
		}
		const refreshed = deps.refresh
			? deps.refresh({ sourceRoot, externalRoot: root, version, deps: externalDeps })
			: refreshExternal({ sourceRoot, externalRoot: root, version, deps: externalDeps });
		if (!refreshed.ok) {
			return { ...base, action: "stale", state: "stale", externalVersion: status.version, root, message: `外置副本刷新失败（${refreshed.stage}）：${refreshed.error}` };
		}
		return {
			...base, action: "refreshed", state: "ok", externalVersion: version, root,
			previousVersion: status.version, message: `外置副本已刷新（${status.version ?? "?"} → ${version}，${refreshed.stage}；${refreshed.files} 个文件）`
		};
	} catch (error) {
		return { ...base, action: "error", state: "unknown", externalVersion: null, root: null, message: `外置副本比对异常（不阻断启动）：${error instanceof Error ? error.message : String(error)}` };
	}
}

/** 只清**属于本 profile** 的外置根（`--external-dir` 显式给出 or profile 内安装标记记录的那个）。 */
function externalDirsForProfile(args) {
	const dirs = [];
	if (typeof args.externalDir === "string" && args.externalDir.trim() !== "") dirs.push(resolve(args.externalDir));
	const marker = readAutostartMarker(args.profile);
	if (marker !== null && typeof marker.externalRoot === "string" && marker.externalRoot.trim() !== "") dirs.push(resolve(marker.externalRoot));
	const seen = new Set();
	return dirs.filter((item) => {
		const key = item.replace(/\\/g, "/").toLowerCase();
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

/** 清理外置副本（第二重确认：外置根里的 external-install.json 必须属于本 profile，否则保留）。 */
function cleanupExternalForProfile(args, deps = {}) {
	const externalDeps = deps.externalDeps ?? {};
	const home = deps.home ?? homedir();
	const results = [];
	for (const root of externalDirsForProfile(args)) {
		const rootMarker = readExternalMarker({ externalRoot: root, deps: externalDeps });
		if (rootMarker !== null && rootMarker.profile !== args.profile) {
			results.push({ ok: true, removed: false, root, reason: `外置副本属于其它 profile（${rootMarker.profile}），保留` });
			continue;
		}
		results.push(cleanupExternal({ externalRoot: root, deps: externalDeps, home }));
	}
	return results;
}

// ---------------------------------------------------------------- 自启自愈（E2）
/** 读 .vbs 正文：生成的 shim 是纯 ASCII；兼容 writeShim 的 UTF-16LE+BOM 兜底分支。 */
function readShimText(path) {
	try {
		const buffer = readFileSync(path);
		if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) return buffer.subarray(2).toString("utf16le");
		return buffer.toString("ascii");
	} catch { return ""; }
}

/** shim 里解析出的脚本目标 → 绝对路径（相对形态以 shim 所在目录为 base，正是 .vbs 运行时用的 base）。 */
function resolveShimTargetPath(target, shimPath) {
	if (target === null || typeof target !== "object") return null;
	if (target.kind === "absolute") return target.value;
	if (target.kind === "relative") return join(dirname(shimPath), target.value.replace(/^[\\/]+/, ""));
	return null;
}

/**
 * 采集 E2 三项校验的探针事实（真实路径：reg query + fs + netstat；测试全部注入）。
 * 三项：Run 键 / .vbs 与可解析出的 open-boot.mjs / 锁端口归属。
 */
function probeAutostartForHeal(args, deps = {}) {
	const query = deps.regQuery ? deps.regQuery() : regQuery(AUTOSTART_NAME);
	const runValue = query && query.status === 0 && typeof query.value === "string" && query.value.trim() !== "" ? query.value.trim() : null;
	const shimPath = runValue === null ? null : (deps.extractShimPath ? deps.extractShimPath(runValue) : extractShimPath(runValue));
	const fileExists = deps.fileExists ?? existsSync;
	const shimExists = shimPath !== null && fileExists(shimPath);
	const shimText = shimExists ? (deps.readShimText ? deps.readShimText(shimPath) : readShimText(shimPath)) : "";
	const shimTarget = shimExists ? parseShimTarget(shimText) : null;
	const openBootPath = shimTarget === null ? null : resolveShimTargetPath(shimTarget, shimPath);
	const openBootExists = openBootPath !== null && fileExists(openBootPath);
	const lockPort = lockPortOf(args.port);
	const lockOwner = deps.portOwner ? deps.portOwner(lockPort) : (lockPort === null ? null : portOwner(lockPort));
	return {
		runValue, shimPath, shimExists, shimTarget, openBootPath, openBootExists,
		lockPort, lockOwner, selfPid: deps.selfPid ?? process.pid
	};
}

/** 自愈的"重建动作"：进程内调用 installAutostart 的核心逻辑（**不 spawn 外部进程**）。 */
function internalRepairAutostart(args, ctx = {}, deps = {}) {
	const failures = ctx.check?.failures ?? [];
	if (failures.length > 0) supLog(args, `【自启自愈】检测到：${failures.map((item) => item.reason).join(", ")} → 进程内重建自启`);
	const result = installAutostart(args, { ...(deps.installDeps || {}), heal: true });
	if (!result.ok) return { ok: false, message: result.message };
	let newValue = result.value ?? null;
	const query = deps.regQuery ? deps.regQuery() : regQuery(AUTOSTART_NAME);
	if (query && query.status === 0 && typeof query.value === "string" && query.value !== "") newValue = query.value;
	return { ok: true, newValue, message: result.message };
}

/** 每个心跳调用一次；一次只做「校验 → 判定 → 最多一次重建」，把结果写状态与 health.log。 */
export async function maybeHealAutostart(args, deps = {}) {
	const profileDir = args.profile;
	const now = deps.now ?? Date.now();
	const fileExists = deps.fileExists ?? existsSync;
	const options = { ...AUTOSTART_HEAL_DEFAULTS, ...(deps.options || {}) };
	const tombstoned = deps.tombstoned !== void 0 ? deps.tombstoned === true : fileExists(autostartTombstonePath(profileDir));
	const marker = deps.marker !== void 0 ? deps.marker : readAutostartMarker(profileDir);
	const installed = deps.installed !== void 0 ? deps.installed === true : marker !== null;
	// 墓碑存在 / 从没装过自启 → 判定阶段就会 skip，不必 spawn reg.exe 探测（省一次子进程/心跳）。
	const shouldProbe = !tombstoned && installed;
	const state = deps.state !== void 0 ? deps.state : readHealState(args);
	const probes = deps.probes ?? (shouldProbe ? probeAutostartForHeal(args, deps) : {});
	const repair = deps.repair ?? ((ctx) => internalRepairAutostart(args, ctx, deps));
	const append = deps.appendHealth ?? appendHealthLog;
	let cycle;
	try {
		cycle = await runHealCycle({ now, state, probes, tombstoned, installed, repair, options });
	} catch (error) {
		return { action: "error", reason: "cycle-error", repaired: false, entries: [], detail: error instanceof Error ? error.message : String(error) };
	}
	if (cycle.entries.length > 0) {
		if (deps.writeState !== false) writeHealState(args, cycle.state);
		for (const entry of cycle.entries) {
			try { append(profileDir, entry); } catch { /* 健康日志失败不影响守护 */ }
		}
	}
	if (cycle.action === "repair") {
		supLog(args, cycle.repaired
			? `【自启自愈】已重建自启（原因 ${cycle.reason}；新值见 health.log）`
			: `【自启自愈】重建失败（原因 ${cycle.reason}）：${String(cycle.result?.message ?? "").replace(/\s+/g, " ").slice(0, 300)}`);
	}
	if (cycle.gaveUp) {
		supLog(args, `【自启自愈】⚠ 连续失败 ${options.maxConsecutiveFailures} 次，已停止自愈（health.log 记 autostart-heal-gaveup）；重装自启用 --install-autostart`);
	} else if (cycle.action === "stopped" && !healStoppedLogged) {
		healStoppedLogged = true;
		supLog(args, `【自启自愈】自愈仍处于停止状态（连续失败 ${options.maxConsecutiveFailures} 次后停止）；重装自启用 --install-autostart`);
	}
	return cycle;
}

/** 只在进程内第一次看到"已停止"时打一行，避免每 60s 刷屏。 */
let healStoppedLogged = false;

function installAutostart(args, deps = {}) {
	const platform = deps.platform ?? process.platform;
	if (platform !== "win32") {
		return { ok: false, message: "开机自启安装目前仅支持 Windows；其他平台请手动把 `node bin/open-boot.mjs --supervise` 加入系统自启。" };
	}
	// 同样是全局性动作（写 HKCU\...\Run\DSHWebFront）+ 往 profile 写 shim：目标必须像样的 profile（t14-F1）
	const target = looksLikeProfileDir(args.profile);
	if (!target.ok) {
		return { ok: false, message: `拒绝安装开机自启：${target.reason}\n  写 HKCU\\...\\Run 与 profile 内 .vbs 都属于全局动作，必须给出合法的 --profile 目标（退出码 1，未做任何改动）。` };
	}
	const shim = autostartShimPath(args);
	const uiShim = uiShimPath(args);
	// 用户显式安装 = 撤销墓碑（先清墓碑：安装流程一旦开始，用户意图就是"要自启"）
	const tombstone = clearAutostartTombstone(args.profile);
	const write = deps.writeShim ?? writeShim;
	// 只调用 node，不使用隐藏 PowerShell——部分杀软（如火绒 AMSI）会拦截并删除该形态。
	let shimInfo;
	try {
		shimInfo = write(shim, buildShimLines(args, "supervise"));
		write(uiShim, buildShimLines(args, "ensure"));
	} catch (error) { return { ok: false, message: `写入包装脚本失败：${error.message}` }; }

	// 1.2.0 E1（§3.7.3）：救援层外部化 —— 复制最小运行集 + 外置 .vbs，Run 键**优先指向外置 .vbs**；
	// 外置准备失败不阻断安装（回落 profile 内 shim，保持 1.1.7 行为），只告警。
	const external = (deps.prepareExternal ?? prepareExternalRescue)(args, deps);
	const runShim = external.ok ? external.autostartShim : shim;
	const wscript = join(process.env.SystemRoot || "C:\\Windows", "System32", "wscript.exe");
	const value = `"${wscript}" //nologo "${runShim}"`;
	const regAdd = deps.regAdd ?? ((regValue) => spawnSync("reg", ["add", RUN_KEY, "/v", AUTOSTART_NAME, "/t", "REG_SZ", "/d", regValue, "/f"], { windowsHide: true, encoding: "utf8", timeout: 10000 }));
	const out = regAdd(value) ?? { status: 1 };
	if (out.status !== 0) {
		const detail = (out.stderr || out.stdout || (out.error ? `${out.error.code || ""} ${out.error.message}` : "")).trim();
		return { ok: false, message: `写入注册表失败：${detail || "reg add 未返回任何输出（可能是安全策略/受限会话拦截了 reg.exe）"}` };
	}
	// 安装标记（自愈只对装过自启的 profile 生效）+ 清空自愈状态（含 stopped）
	const marker = writeAutostartMarker(args.profile, {
		profile: args.profile, port: args.port, value, shim: runShim,
		externalRoot: external.ok ? external.root : null, version: rescueVersion(), installedAt: new Date().toISOString()
	});
	resetHealState(args);
	const externalLine = external.ok
		? `外置救援副本：✔ ${external.root}（${external.status === "ok" ? "已就绪" : external.refreshed}；外置 .vbs ${shimInfo?.bytes ?? "?"} 字节，正文纯 ASCII）`
		: `外置救援副本：⚠ 未启用 —— ${external.reason}（Run 键回落 profile 内 .vbs，行为同 1.1.7）`;
	return {
		ok: true,
		value,
		shim,
		uiShim,
		external,
		marker: marker.ok ? marker.path : null,
		message: `开机自启已安装：${AUTOSTART_NAME} → ${runShim}\n` +
			`  ${externalLine}\n` +
			`  包装脚本：${shimInfo.encoding} ${shimInfo.bytes} 字节（回读校验 ✔；路径在运行时自解析，中文用户名不会乱码）\n` +
			`  ${tombstone.removed ? "已清除自启墓碑（autostart.disabled）\n  " : ""}` +
			`  常驻守护（登录时静默启动）：node bin/open-boot.mjs --supervise\n` +
			`  桌面快捷方式可指向：wscript //nologo "${uiShim}"（确保 ${args.port} 后打开浏览器）\n` +
			`  当前会话立即可用：node bin/open-boot.mjs --supervise\n` +
			`  安装后建议核对：node bin/open-boot.mjs --autostart-status`
	};
}

function uninstallAutostart(args, deps = {}) {
	// 删 DSHWeb* 是全局动作：目标必须像样的 profile（t14-F1），否则拒绝执行（不删注册表、不删 shim）
	const target = looksLikeProfileDir(args.profile);
	if (!target.ok) {
		return { ok: false, message: `拒绝移除开机自启：${target.reason}\n  删除 HKCU\\...\\Run 下的 DSHWeb* 属于全局动作，必须给出合法的 --profile 目标（退出码 1，未做任何改动）。` };
	}
	const shim = autostartShimPath(args);
	const uiShim = uiShimPath(args);
	const reg = deps.removeRunValues ? deps.removeRunValues(args) : removeProfileRunValues(args);
	const deleted = [];
	const failed = [];
	for (const file of [shim, uiShim]) {
		if (!existsSync(file)) continue;
		try { unlinkSync(file); deleted.push(file); }
		catch (error) { failed.push(`${file}（${error.message}）`); }
	}
	// 1.2.0 E2：卸载 = 显式意图 —— 写墓碑（自愈不得复活）+ 清安装标记
	const tombstone = (deps.writeTombstone ?? writeAutostartTombstone)(args.profile, "--uninstall-autostart");
	// 1.2.0 E1：清理属于本 profile 的外置副本（第二重确认见 cleanupExternalForProfile）。
	// 注意顺序：必须在 clearAutostartMarker 之前读标记，否则找不到外置根。
	const external = cleanupExternalForProfile(args, deps);
	clearAutostartMarker(args.profile);
	const externalFailures = external.filter((item) => !item.ok);
	const ok = reg.ok && failed.length === 0 && externalFailures.length === 0;
	const parts = [reg.message];
	parts.push(deleted.length > 0 ? `已删除包装脚本：${deleted.map((p) => p.split(/[\\/]/).pop()).join(", ")}` : "未发现包装脚本（open-boot-*.vbs）");
	if (reg.failed.length > 0) parts.push(`注册表删除失败：${reg.failed.map((f) => `${f.name}（${f.message}）`).join("；")}`);
	if (failed.length > 0) parts.push(`脚本删除失败：${failed.join("；")}`);
	parts.push(tombstone.ok
		? `已写自启墓碑：${tombstone.path}（--supervise 的自愈不会复活自启；--install-autostart 会清除）`
		: `⚠ 自启墓碑写入失败：${tombstone.message}（自愈可能复活自启，请手工创建 ${autostartTombstonePath(args.profile)}）`);
	if (external.length > 0) {
		parts.push(`外置副本：${external.map((item) => `${item.removed ? "已删除" : "保留"} ${item.root}（${item.reason}）`).join("；")}`);
	} else {
		parts.push("外置副本：无可清理项（未用 --external-dir，且 profile 内没有外置安装标记）");
	}
	if (process.platform !== "win32") parts.push("（非 Windows：开机自启管理不适用）");
	return { ok, message: parts.join("\n"), reg, deleted, failed, tombstone, external };
}

// ---------------------------------------------------------------- 卸载闭环（R13）
/**
 * 按 profile 收集"可确认属于本 profile"的守护/启动器进程。
 *
 * 审计③ R13 的核心风险是**误杀**：`.open-boot.pid` 只有一个文件、锁端口是 port+1000，
 * 一旦拿错 profile（或 pid 被系统复用）就可能把别人的守护/无关进程杀掉。
 * 因此这里做**三重校验**，任何一项不过就一律不动：
 *   ① `.open-boot.pid`：存在、带本工具身份标记（app=LAUNCHER_APP）、记录的 profile 与端口都与本次目标一致；
 *   ② 端口归属：pid 必须持有启动器端口（`--port`）或锁端口（`--port + 1000`）；
 *   ③ 进程镜像：必须是 node（`node` / `node.exe`）。
 * 另外：**绝不**用 `taskkill /T`（审计③ 装机教训：`/T` 会连整棵树一起杀掉），只用 `process.kill(pid)`。
 *
 * 探测可用性：三重校验依赖 netstat（端口归属）与 tasklist（进程镜像）。
 * 这两个探测**可能被环境拦截**（受限会话、命令不存在）：此时"读不到"≠"没有守护"。
 * 因此每个候选进程都带 `verified`：
 *   - `verified=true`  → 探测成功：`owned=true` 可停；`owned=false` 是"**确认非本进程/确认已不存在**"，可安全清理；
 *   - `verified=false` → **归属未确认**（探测不可用）：一律不动，交给 `uninstallLauncher` 保留 pid 文件并警告。
 * @param {object} args 解析后的参数（profile/port）
 * @param {object} probes 可注入探针（测试/受限环境模拟）：{ portOwner, processImage, isAlive }
 */
export function collectOwnedDaemons(args, probes = {}) {
	const lockPort = lockPortOf(args.port);
	const ownerOf = probes.portOwner ?? portOwnerProbe;
	const imageOf = probes.processImage ?? processImageProbe;
	const aliveOf = probes.isAlive ?? isAlive;
	const info = readJsonFile(pidPathOf(args));
	const blocked = [];
	const candidates = [];
	if (!info) {
		// 没有 pid 文件 = 无可定位的守护：跳过停止步骤（不是"校验失败"，但仍不结束任何进程）
		return {
			info: null, lockPort, candidates, blocked, owned: [], unverified: [],
			note: `没有 ${pidPathOf(args)}：无可定位的守护（跳过停止步骤，不会结束任何进程）`,
			lockPortOwner: lockPort === null ? null : portOwner(lockPort)
		};
	}
	if (info.app !== LAUNCHER_APP) blocked.push(`.open-boot.pid 缺少本工具身份标记（app=${info.app ?? "无"}）`);
	const infoProfile = info.profile ? resolve(info.profile) : null;
	if (!infoProfile) blocked.push(".open-boot.pid 未记录 profile");
	else if (infoProfile !== resolve(args.profile)) blocked.push(`.open-boot.pid 记录的 profile 是 ${info.profile}（本次目标是 ${args.profile}）`);
	const infoPort = Number(info.port);
	if (!Number.isInteger(infoPort)) blocked.push(".open-boot.pid 未记录端口");
	else if (infoPort !== Number(args.port)) blocked.push(`.open-boot.pid 记录的端口是 ${infoPort}（本次目标是 ${args.port}）`);
	if (blocked.length > 0) return { info, lockPort, candidates: [], blocked, owned: [], unverified: [] };

	for (const item of [
		{ pid: Number(info.launcherPid), role: "常驻守护（--supervise，应持有锁端口）" },
		{ pid: Number(info.pid), role: "启动器服务（网页入口）" }
	]) {
		if (!Number.isInteger(item.pid) || item.pid <= 0) continue;
		if (!aliveOf(item.pid)) {
			candidates.push({ ...item, alive: false, verified: true, owned: false, reason: `pid ${item.pid} 已不存在（无需结束）` });
			continue;
		}
		const imageProbe = imageOf(item.pid);
		// rc.2 P2-6：探测不可用（ok:false）必须被尊重——不再把"探测失败"兜底成"无监听者"（ok:true,pid:null）。
		// ok:false 会进入 failures → verified=false → owned=false → 该 pid 不会被列入可结束名单。
		const lockProbe = lockPort === null
			? { ok: false, pid: null, reason: `无法推导锁端口（启动器端口 ${args.port} + 1000 超过 65535）` }
			: (ownerOf(lockPort) ?? { ok: false, pid: null, reason: "探测函数无返回" });
		const portProbe = ownerOf(infoPort) ?? { ok: false, pid: null, reason: "探测函数无返回" };
		const holdsLock = lockProbe.pid === item.pid;
		const holdsPort = portProbe.pid === item.pid;
		const failures = [imageProbe, lockProbe, portProbe].filter((p) => p && p.ok === false);
		const verified = failures.length === 0;
		const imageOk = imageProbe.ok === true && typeof imageProbe.image === "string" && /^node(\.exe)?$/.test(imageProbe.image);
		const owned = verified && imageOk && (holdsLock || holdsPort);
		let reason;
		if (owned) reason = `进程镜像 ${imageProbe.image}；${holdsLock ? `持有锁端口 ${lockPort}` : `持有端口 ${infoPort}`}`;
		else if (!verified) reason = `归属未确认：探测不可用（${failures.map((p) => p.reason).filter(Boolean).join("；") || "netstat/tasklist 无输出"}）`;
		else reason = `确认非本进程：进程镜像是 ${imageProbe.image ?? "未知（该 pid 已不存在）"}`
			+ (holdsLock || holdsPort ? "" : `，且既没持有锁端口 ${lockPort} 也没持有 ${infoPort}（pid 可能已被系统复用）`);
		candidates.push({
			...item, alive: true, image: imageProbe.image ?? null, holdsLock, holdsPort, verified, owned, reason
		});
	}
	const unverified = candidates.filter((c) => c.alive && c.verified === false);
	return { info, lockPort, candidates, blocked, owned: candidates.filter((c) => c.owned), unverified };
}

/** 结束一个已通过归属校验的 pid（**不带 /T**，只杀这一个进程）。 */
async function stopOwnedPid(pid, { timeoutMs = 6000 } = {}) {
	const startedAt = Date.now();
	try { process.kill(pid); }
	catch (error) { return { ok: false, pid, message: `无法结束 pid ${pid}：${error.message}` }; }
	while (Date.now() - startedAt < timeoutMs) {
		if (!isAlive(pid)) return { ok: true, pid, message: `已结束 pid ${pid}（等 ${Date.now() - startedAt}ms 确认退出）` };
		await sleep(200);
	}
	return { ok: false, pid, message: `已发送结束信号但 pid ${pid} 仍在（可能需要管理员权限）` };
}

/**
 * `--uninstall`（R13，冻结契约）：卸载启动器在本 profile 留下的全部痕迹。
 * 顺序很重要：**先停常驻守护**（否则它 60s 内会把启动器再拉起来），再停启动器服务。
 *
 * 退出码：
 *   0 = 完成（含"无可清理项"、"归属校验不通过而跳过他人进程"）；
 *   1 = 清理过程出错（注册表删除失败 / shim 删不掉 / 已确认的进程停不下来 / pid 文件删不掉）；
 *   2 = **归属未确认**：netstat/tasklist 探测不可用 → 未停止任何进程、**保留 pid 文件**、
 *       不报告"卸载完成"（此时"读不到"≠"没有守护"，不能假装成功）。
 * @param {object} probes 可注入探针（测试/受限环境模拟）：{ portOwner, processImage, isAlive }
 * @returns {Promise<{ok, exitCode, message, stopped, blocked, skipped, unverified, removedValues, deletedShims, pidCleared}>}
 */
export async function uninstallLauncher(args, probes = {}, deps = {}) {
	const aliveOf = probes.isAlive ?? isAlive;
	const lines = [];
	const result = { ok: true, exitCode: 0, stopped: [], blocked: [], skipped: [], unverified: [], removedValues: [], deletedShims: [], pidCleared: false };
	lines.push(`卸载启动器：profile ${args.profile}；启动器端口 ${args.port}；锁端口 ${lockPortOf(args.port) ?? "无法推导（端口 + 1000 超过 65535）"}`);
	lines.push(`端口分工：${args.port} = 本启动器（唯一网页入口）；${RESCUE_DAEMON_PORT} = rescue-daemon 备份入口；${ENGINE_PORT} = 引擎（**不动**）`);

	// 0) 目标合法性闸门（t14-F1）：全局性动作（删 HKCU 下的 DSHWeb*）之前必须先确认目标像样的 profile。
	//    目标不合法时**一个动作都不做**（不删注册表、不删 shim、不碰 pid、不结束进程），退出码 1。
	const target = looksLikeProfileDir(args.profile);
	if (!target.ok) {
		result.ok = false;
		result.exitCode = 1;
		result.profileRejected = target.reason;
		lines.push(`✘ 拒绝执行：${target.reason}`);
		lines.push("   原因：卸载会删除 HKCU\\...\\Run 下**全局**的 DSHWeb* 自启值，必须先有明确且合法的 profile 目标。");
		lines.push("   请检查 --profile 是否漏了取值（例如后面紧跟另一个开关）、是否写成了 = 形式、或目录是否真的存在。");
		lines.push("   退出码 1（用法/目标错误）；本次执行未改动任何注册表值、pid 文件与进程。");
		result.message = lines.join("\n");
		return result;
	}

	// 1) 停本 profile 的守护（三重校验，不过就一律不动）
	const owned = collectOwnedDaemons(args, probes);
	if (owned.blocked.length > 0) {
		result.blocked = owned.blocked;
		lines.push("1) 停守护：⚠ 归属校验不通过，**拒绝处理任何进程**（不会 taskkill /T，也不会动别的 profile 的守护）：");
		for (const reason of owned.blocked) lines.push(`   · ${reason}`);
		lines.push("   → 若确认这些进程就是本 profile 的启动器，请人工结束后再重跑 --uninstall。");
	} else if (owned.note) {
		lines.push(`1) 停守护：${owned.note}`);
		if (owned.lockPortOwner) {
			lines.push(`   ⚠ 锁端口 ${owned.lockPort} 仍被 pid ${owned.lockPortOwner} 占用：无法确认归属，未结束该进程（如需清理请人工确认）。`);
		}
	} else if (owned.candidates.length === 0) {
		lines.push("1) 停守护：.open-boot.pid 里没有任何进程记录（无需停止）");
	} else {
		lines.push("1) 停守护（先守护、后启动器；逐个进程三重校验通过才动）：");
		// 先停持有锁端口的守护，再停启动器服务
		const ordered = [...owned.candidates].sort((a, b) => Number(Boolean(b.holdsLock)) - Number(Boolean(a.holdsLock)));
		for (const item of ordered) {
			if (item.verified === false) {
				// 探测不可用 → 归属未确认：不动、不删 pid 文件、不报告完成（F2）
				result.unverified.push({ ...item });
				lines.push(`   · ⚠ 归属未确认，跳过 pid ${item.pid}（${item.role}）：${item.reason}`);
				continue;
			}
			if (!item.owned) {
				result.skipped.push({ ...item });
				lines.push(`   · 跳过 pid ${item.pid}（${item.role}）：${item.reason}`);
				continue;
			}
			const stopped = await stopOwnedPid(item.pid);
			lines.push(`   · ${stopped.ok ? "✔" : "✘"} pid ${item.pid}（${item.role}）：${stopped.message}；依据：${item.reason}`);
			if (stopped.ok) result.stopped.push({ pid: item.pid, role: item.role });
			else { result.ok = false; result.blocked.push(stopped.message); }
		}
	}

	// 2) 按 profile 作用域清理 HKCU\...\Run 下的 DSHWeb* 值（t31/F6：只删属于本 profile 的 + 死指针）
	const reg = deps.removeRunValues ? deps.removeRunValues(args) : removeProfileRunValues(args);
	result.removedValues = reg.removed;
	result.keptRunValues = reg.kept;
	result.registryBackup = reg.backup?.path ?? null;
	lines.push(`2) 自启注册表：${reg.message}`);
	if (reg.failed.length > 0) {
		result.ok = false;
		for (const item of reg.failed) lines.push(`   ✘ ${item.name}：${item.message}`);
	}
	lines.push(`   （${RUN_KEY}）`);

	// 3) 删 profile 内的 shim
	const shims = [autostartShimPath(args), uiShimPath(args)];
	const deleted = [];
	const failedShims = [];
	for (const file of shims) {
		if (!existsSync(file)) continue;
		try { unlinkSync(file); deleted.push(file); }
		catch (error) { failedShims.push(`${file}（${error.message}）`); }
	}
	result.deletedShims = deleted;
	lines.push(deleted.length > 0
		? `3) 包装脚本：已删除 ${deleted.map((p) => p.split(/[\\/]/).pop()).join(", ")}`
		: "3) 包装脚本：未发现 open-boot-autostart.vbs / open-boot-ui.vbs（无需删除）");
	if (failedShims.length > 0) { result.ok = false; lines.push(`   ✘ 删除失败：${failedShims.join("；")}`); }

	// 3b) 1.2.0 E2（§3.7.4）：写自启墓碑 —— 卸载后 `--supervise` 的自愈**不得**复活自启；顺带清安装标记。
	// 只在「本来装过自启」（有安装标记）时才写：t20 的冻结契约要求裸跑 --uninstall 只做清理、不新建文件；
	// 而"从没装过自启"的 profile 没有会被复活的现场，不需要墓碑。
	const hadAutostartMarker = readAutostartMarker(args.profile) !== null;
	const tombstone = hadAutostartMarker
		? writeAutostartTombstone(args.profile, "--uninstall")
		: { ok: true, path: autostartTombstonePath(args.profile), skipped: true };
	// 3c) 1.2.0 E1（§3.7.3）：清理**属于本 profile 的**外置救援副本（第二重确认：外置根标记里的 profile 必须一致）。
	// 顺序：先按 profile 内安装标记找到外置根并清理，再清标记（否则标记已删、外置根变成孤儿）。
	const externalCleanups = cleanupExternalForProfile(args, deps);
	clearAutostartMarker(args.profile);
	result.tombstone = tombstone;
	lines.push(tombstone.skipped
		? "3b) 自启墓碑：本 profile 没有自启安装标记（从没装过自启，不新建文件）"
		: tombstone.ok
			? `3b) 自启墓碑：已写 ${tombstone.path}（自愈不会复活自启；重新安装用 --install-autostart，会清除墓碑）`
			: `3b) 自启墓碑：⚠ 写入失败 —— ${tombstone.message}（自愈可能复活自启，请手工创建 ${autostartTombstonePath(args.profile)}）`);

	result.externalCleanups = externalCleanups;
	if (externalCleanups.length > 0) {
		for (const item of externalCleanups) {
			if (!item.ok) result.ok = false;
			lines.push(`3c) 外置副本：${item.ok ? (item.removed ? "已删除" : "保留") : "✘ 清理失败"} ${item.root}（${item.reason}）`);
		}
	} else {
		lines.push("3c) 外置副本：无可清理项（未用 --external-dir，且 profile 内没有外置安装标记）");
	}

	// 4) 清 pid 文件（日志默认保留）。注意：下面三种情况都要**保留** pid 文件 —— 它是用户手工收尾的唯一线索：
	//    a) 归属未确认（探测不可用）：不知道守护是否还在，不能删线索、更不能报"完成"（F2）；
	//    b) 已确认属于本 profile 的进程没停下来（例如权限不足）；
	//    c) 删除本身失败。
	const stillOwned = (owned.candidates || []).filter((item) => item.owned && aliveOf(item.pid));
	const unverifiedAlive = owned.unverified || [];
	try {
		if (unverifiedAlive.length > 0) {
			result.pidCleared = false;
			result.pidRetained = true;
			lines.push(`4) PID 文件：**保留** ${pidPathOf(args)} —— 归属未确认（探测不可用），未停止任何进程，也不把这次执行当作"卸载完成"；`);
			lines.push(`   人工核对建议：netstat -ano -p tcp | findstr :${args.port} ／ tasklist /FI "PID eq <pid>" ／ 或在任务管理器确认 pid ${unverifiedAlive.map((item) => item.pid).join(", ")} 后手工结束并重跑 --uninstall`);
		} else if (stillOwned.length > 0) {
			result.pidCleared = false;
			result.pidRetained = true;
			lines.push(`4) PID 文件：保留 ${pidPathOf(args)}（仍有本 profile 的进程在跑：${stillOwned.map((item) => `pid ${item.pid}`).join(", ")}；解决后请重跑 --uninstall）`);
		} else if (existsSync(pidPathOf(args))) {
			unlinkSync(pidPathOf(args));
			result.pidCleared = true;
			lines.push(`4) PID 文件：已清理 ${pidPathOf(args)}`);
		} else {
			lines.push("4) PID 文件：不存在（无需清理）");
		}
	} catch (error) {
		result.ok = false;
		lines.push(`4) PID 文件：清理失败 —— ${error.message}`);
	}

	lines.push("5) 日志默认保留（open-boot*.log / health.log / rescue-daemon.log 未被删除；需要彻底清理可直接删 profile 目录）");
	// 退出码：1（出错）> 2（归属未确认）> 0（完成）。只有 0 才叫"卸载完成"。
	result.exitCode = result.ok === false ? 1 : (unverifiedAlive.length > 0 ? 2 : 0);
	result.ok = result.exitCode === 0;
	if (result.exitCode === 0) {
		lines.push("✔ 卸载完成（幂等：重复执行仍然 exit 0）");
	} else if (result.exitCode === 2) {
		lines.push(`⚠ 卸载未完成（exit 2）：${unverifiedAlive.length} 个进程的归属无法确认（netstat/tasklist 探测不可用）→`
			+ " 已保留 pid 文件、未停止任何进程。请按上面的「人工核对建议」确认后重跑，或在不受限的会话里重跑 --uninstall。");
	} else {
		lines.push("✘ 卸载未完全成功，见上面的 ✘ 行（exit 1）");
	}
	result.message = lines.join("\n");
	return result;
}

// ---------------------------------------------------------------- 网页入口
/**
 * 启动页 HTML（自包含）。
 * L11：一次性令牌通过 `<meta name="dsh-pm-token">` 注入页面，页面对 `/api/boot` 的写请求
 * 必须带 `X-DSH-PM-Token`；令牌只存在于页面与请求头，**不写日志、不落 profile 文件**。
 */
function bootPageHtml({ token = "__DSH_PM_TOKEN__", enginePort = ENGINE_PORT, entryUrl = entryUrlOf(launcherPortFromEnv()), desktop = false } = {}) {
	// B3（1.3.0 P5 页面层）：桌面形态下引擎由官方桌面应用托管，启动页不显示「自动打开主界面」文案，
	// 也不渲染指向 127.0.0.1:${enginePort} 的主界面链接 —— 改为提示从桌面应用内打开。web 形态保持原样。
	const desktopSub = desktop
		? "桌面应用由官方管理：启动器不托管引擎，请在桌面应用内打开主界面…"
		: "正在执行 自检 → 修复 → 启动，完成后自动打开主界面…";
	const desktopNav = desktop
		? `<a href="/rescue">救援中心</a>（只读检查 / 状态）· <a href="/plugins">插件管理</a>（桌面离线时可管理插件）`
		: `<a href="/rescue">救援中心</a>（检查 / 修复 / 启动 / 停止 / 状态）· <a href="/plugins">插件管理</a>（启停 mod / 重启引擎 / 停止启动器）`;
	// 桌面形态不输出引擎端口的主界面 URL（连字符串都不出现），只提示在桌面应用内打开。
	const desktopGoEntry = desktop
		? `function goEntry(r){
	stopSpin();
	log("桌面应用由官方管理：启动器不托管引擎，请在桌面应用内打开主界面（不在此页跳转引擎端口）。", "warn");
}`
		: `function goEntry(r){
	stopSpin();
	if (r && r.entryUrl) { location.href = r.entryUrl; return; }
	// G03：entryUrl=null（引擎本次启动没打印/没写可读的 token 行）→ 降级指引，不渲染假 token 链接。
	log("⚠ 未捕获到本次启动的登录链接（entryUrl=null，引擎没有把 token 行写进 logs/web.log）。", "warn");
	log("① 已登录过的浏览器：直接打开 http://127.0.0.1:${enginePort}/ 即可（登录 cookie 仍有效）。", "warn");
	log("② 新浏览器/新设备：查看引擎控制台输出的 dsh web: …?token=…；或到 ~/.dsh/logs/web.log 末尾查找最后一次启动追加的链接。注意：启动器拉起的引擎会落 web.log；手工/其他路径启动的不会。", "warn");
	log("③ 引擎已在运行但拿不到登录链接：到 /rescue → 重启引擎一次即可恢复（升级到含修复的版本后，由启动器重启的引擎会把本次 token 行写进 web.log）。", "warn");
	var link = document.createElement("a");
	link.href = "http://127.0.0.1:${enginePort}/";
	link.textContent = "→ 打开 http://127.0.0.1:${enginePort}/";
	out.appendChild(document.createElement("br"));
	out.appendChild(link);
	stopSpin();
}`;
	return `<!doctype html>
<html lang="zh"><head><meta charset="utf-8"><title>DSH 启动器</title>${DRYDOCK_FAVICON_LINK}
<meta name="dsh-pm-token" content="${token}">
<style>
body{font-family:system-ui,sans-serif;background:#0f1115;color:#e6e6e6;margin:0;padding:40px 24px;display:flex;justify-content:center}
.card{max-width:560px;width:100%;background:#1a1d24;border:1px solid #2a2e38;border-radius:12px;padding:24px;text-align:center}
h1{font-size:20px;color:#fff;margin:0 0 6px}.sub{color:#8b93a3;font-size:13px;margin-bottom:22px}
.spinner{width:34px;height:34px;border:3px solid #2a2e38;border-top-color:#60a5fa;border-radius:50%;margin:0 auto 16px;animation:spin 1s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
pre{background:#0b0d11;border:1px solid #2a2e38;border-radius:8px;padding:12px;font-size:12px;text-align:left;white-space:pre-wrap;max-height:280px;overflow:auto}
.ok{color:#4ade80}.bad{color:#f87171}.warn{color:#fbbf24}a{color:#60a5fa}
</style></head><body><div class="card">
<h1>${drydockLogoMarkSvg(20)} 🚀 DSH 启动器</h1>
<div class="sub">${desktopSub}</div>
<div class="spinner" id="spin"></div>
<div class="sub" id="elapsed" aria-live="polite" style="margin:-6px 0 10px;font-size:12.5px"></div>
<pre id="out"></pre>
<div class="sub" style="margin:16px 0 0">${desktopNav}</div>
<script>
const out = document.getElementById("out");
const spin = document.getElementById("spin");
const elapsedEl = document.getElementById("elapsed");
const TOKEN = (document.querySelector('meta[name="dsh-pm-token"]') || {}).content || "";
// U1：启动流程是一个长请求（自检→修复→启动），中间没有任何服务端事件 —— 用计时器证明"页面没卡住"
let waited = 0;
const ticker = setInterval(function(){
	waited++;
	elapsedEl.textContent = "已等待 " + waited + " 秒" + (waited >= 15 ? "（首次启动或修复较慢，页面没有卡住，请勿关闭）" : "…");
}, 1000);
function stopSpin(){
	clearInterval(ticker);
	spin.style.display = "none";
	if (waited > 0) elapsedEl.textContent = "本次等待 " + waited + " 秒";
}
// S4：逐行 DOM 追加（textContent），不再 innerHTML += —— 日志里出现什么字符都不会被解析成 HTML，
// 也省掉手工转义（旧实现只转义 "<"，"&" 与属性上下文仍是缺口）。样式沿用 span.cls。
function log(line, cls){
	var row = document.createElement("div");
	if (cls) { var span = document.createElement("span"); span.className = cls; span.textContent = String(line); row.appendChild(span); }
	else { row.textContent = String(line); }
	out.appendChild(row);
	out.scrollTop = out.scrollHeight;
}
${desktopGoEntry}
(async () => {
	try {
		const r = await fetch("/api/boot", { method: "POST", headers: { "X-DSH-PM-Token": TOKEN } }).then((x) => x.json());
		if (r.ok && r.alreadyRunning) {
			log("✓ " + r.message, "ok");
			goEntry(r);
			return;
		}
		if (r.code === 409) {
			// U1：原本这里只写一行日志就 return，转圈图标永远转下去 → 看起来像卡死
			log("⚠ " + (r.error || "已有启动流程在执行中"), "warn");
			log("本页不会自动跳转；可等它完成，或打开 " + location.origin + "/rescue 救援中心看状态。", "warn");
			stopSpin();
			return;
		}
		if (r.verifyOk === false) log("自检：⚠ 发现 " + (r.issues||[]).length + " 个问题", "warn");
		else if (r.verifyOk === true) log("自检：✓ 配置正常", "ok");
		if (r.fixed) log("修复：" + (r.fixed.message || "完成"), "ok");
		if (r.window && r.window.ok) log("⧉ " + r.window.message + "（窗口里可看到完整进度，结束时按任意键关闭）", "warn");
		if (r.ok) { log("✓ " + (r.message || "引擎已启动"), "ok"); stopSpin(); setTimeout(() => goEntry(r), 600); }
		else if (r.quarantined && r.quarantined.length) { log("⚠ 运行期失败条目已自动隔离：" + r.quarantined.join(", "), "bad"); log("✓ " + (r.message || "重试成功"), "ok"); stopSpin(); setTimeout(() => goEntry(r), 600); }
		else {
			log("✗ " + (r.message || JSON.stringify(r)), "bad");
			if (r.logPath) log("日志：" + r.logPath, "warn");
			log("可运行 node bin/open-boot.mjs --status 查看启动器/守护/引擎状态，或打开 " + location.origin + "/rescue 救援中心", "warn");
			stopSpin();
		}
	} catch (e) {
		log("✗ 请求失败：" + e.message, "bad");
		stopSpin();
	}
})();
</script>
</div></body></html>`;
}

// ---------------------------------------------------------------- 1.0.0-rc.1：启动器内置插件管理 + 用户可控启停

/**
 * 引擎 UI 的核心组件 bundle（drydock 自用锁定项）：禁用它们等于把 3080 的网页入口拆了。
 * 判定与 3080 管理台**同源**：`DRYDOCK_LOCKED_CORE_PACKAGES` + `classifyBundle`（见 lib/bundles-official.mjs）。
 */
const CORE_BUNDLES = [...DRYDOCK_LOCKED_CORE_PACKAGES];
const BUNDLES_BACKUP_NAME = "package.json.bundles-backup.json";
const BUNDLES_BACKUP_KEEP = 5;

/**
 * 官方 bundle 目录（PROTECTED_PLUGINS / HIDDEN_BUNDLES）的运行时副本。
 *
 * 为什么要它：3080 管理台的三分区（核心 / 引擎内置 / 用户）是拿官方目录判的；3081 兜底页以前只用
 * 一份硬编码 `CORE_BUNDLES` 并且只标"核心"——**同一份 profile 两页分组对不上**。现在两页共用同一套纯函数。
 * 取值顺序：启动时 `refreshOfficialCatalog()` 尽力动态 import 官方包；拿不到就用静态回落副本（并记来源）。
 */
let OFFICIAL_HIDDEN = new Set(FALLBACK_HIDDEN_BUNDLES);
// 1.3.2（issue #28）：官方 OPTIONAL_BUNDLES（0.3.0-rc.5 为 19 个）同样由全局 DSH 安装目录供给；
// 未传/空集时用静态回落副本（与 isEngineProvidedBundle 的默认口径一致）。
let OFFICIAL_OPTIONAL = new Set(FALLBACK_OPTIONAL_BUNDLES);
let OFFICIAL_META = { source: "fallback", reason: "尚未加载官方目录（使用静态回落副本）" };

/** 启动时刷新一次官方目录（失败不抛：兜底页不能因为读不到官方包就打不开）。 */
async function refreshOfficialCatalog() {
	try {
		const catalog = await officialCatalog();
		const hidden = catalog?.hidden instanceof Set ? catalog.hidden : new Set(Array.isArray(catalog?.hidden) ? catalog.hidden : []);
		if (hidden.size > 0) OFFICIAL_HIDDEN = hidden;
		const optional = catalog?.optional instanceof Set ? catalog.optional : new Set(Array.isArray(catalog?.optional) ? catalog.optional : []);
		if (optional.size > 0) OFFICIAL_OPTIONAL = optional;
		OFFICIAL_META = { source: catalog?.source === "official" ? "official" : "fallback", reason: catalog?.reason ?? null };
	} catch (error) {
		OFFICIAL_META = { source: "fallback", reason: `动态 import 官方目录失败：${error instanceof Error ? error.message : String(error)}` };
	}
}

/**
 * 是不是核心组件（与 3080 同一口径：包名归一后查 drydock 锁定集）。
 * A-01（P1）：缺参/空名必须 fail-closed —— classifyBundle(undefined) 会落到 "builtin"（非 core），
 * 旧实现里调用点漏传 name 就等于核心包锁整体失效（卸载/更新核心包被放行、userBundleNames 还会把核心包当用户包）。
 * 非字符串或空白一律按核心处理（拒绝卸载/更新，也不进入用户包列表）。
 */
function isCoreBundle(name) {
	if (typeof name !== "string" || name.trim() === "") return true;
	return classifyBundle(name, { coreSet: DRYDOCK_LOCKED_CORE_PACKAGES, hiddenSet: OFFICIAL_HIDDEN, origin: "builtin" }) === "core";
}

/**
 * 把 profile 清单分类成与 3080 管理台**同一套语义**的行（纯函数，导出给 test-mod-list 对拍）。
 *
 * 两页数据源不同是事实：3080 只有 loader entries（= 已启用的），3081 只能读清单。
 * 所以这里把三态显式写出来，避免"看起来像 bug"的差异：
 *   - `enabled`  装且声明 → 引擎会加载（3080 有这一行）
 *   - `disabled` 装但没声明 → 引擎不加载（3080 那一侧现在也补了只读行）
 *   - `dangling` 声明了但没装 → 引擎加载报错（两页都该标红）
 */
function classifyProfileBundles(manifest, { hiddenSet = OFFICIAL_HIDDEN, optionalSet = OFFICIAL_OPTIONAL } = {}) {
	const declared = Array.isArray(manifest?.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : [];
	const deps = manifest?.dependencies ?? {};
	const installed = Object.keys(deps);
	const rows = [];
	for (const raw of [...new Set([...installed, ...declared])]) {
		const name = bundleNameOf(raw) || raw;
		const inDeps = installed.includes(raw);
		const isDeclared = declared.includes(raw);
		const origin = inDeps ? "user" : "builtin";
		const section = classifyBundle(name, { coreSet: DRYDOCK_LOCKED_CORE_PACKAGES, protectedSet: null, hiddenSet, origin });
		// 引擎自带的 bundle（core / hidden / 官方 optional）本来就不在 dependencies 里 —— 不能因此判成悬空。
		// 1.3.2（issue #28）：官方 optional 集也纳入了 isEngineProvidedBundle（否则 3 个官方可选包被标 dangling）。
		const provided = isEngineProvidedBundle(name, { hiddenSet, optionalSet });
		rows.push({
			name,
			enabled: isDeclared,
			core: section === "core",
			section,
			origin,
			installed: inDeps,
			declared: isDeclared,
			engineProvided: provided,
			state: isDeclared ? (inDeps || provided ? "enabled" : "dangling") : "disabled"
		});
	}
	return rows.sort((left, right) => left.name.localeCompare(right.name));
}

/**
 * 数 `cordis.patch.yml` 的顶层行数（数组项 `- ` 或映射键）。只作为"配置变没变"的粗信号，
 * 不解析语义 —— 两边（写快照 / 算 diff）用的是同一个函数，比较的是相等性。
 */
function readPatchRowCount(profile) {
	try {
		const file = join(profile, "cordis.patch.yml");
		if (!existsSync(file)) return 0;
		const text = readFileSync(file, "utf8");
		if (text.trim() === "") return 0;
		let count = 0;
		for (const line of text.split(/\r?\n/)) {
			if (/^-\s/.test(line)) count += 1;
			else if (/^[A-Za-z0-9_"'@./*-][^:]*:\s*(#.*)?$/.test(line)) count += 1;
		}
		return count;
	} catch {
		return null;
	}
}

/** 该 profile 里 3080 宿主写的 history（`plugin-manager.json` 侧车）——只用于给差异**定性**。 */
function readHostHistory(profile) {
	try {
		const file = join(profile, "plugin-manager.json");
		if (!existsSync(file)) return [];
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		return Array.isArray(parsed?.history) ? parsed.history : [];
	} catch {
		return [];
	}
}

/** 当前要启动的那份配置（纯数据，给快照用）。 */
function currentBootState(args, { pid = null } = {}) {
	return captureEngineState({
		manifest: readProfileManifest(args.profile),
		patchRows: readPatchRowCount(args.profile),
		port: ENGINE_PORT,
		pid,
		now: Date.now
	});
}

/**
 * 启动**前**：与上次成功启动的配置比对（DESIGN_1.0.5 方案 A/D）。
 * 有差异只**告警** + 记进快照的 `lastDiff`（供兜底页展示），**绝不拦启动** —— 引擎起不来的机器上更要能启动。
 */
function recordPreStartDiff(args) {
	try {
		const snapshot = readBootSnapshot({ profileDir: args.profile });
		const previous = snapshot?.engines?.[engineKeyOf(ENGINE_PORT)] ?? null;
		const current = currentBootState(args);
		const diff = diffEngineState(previous, current);
		if (diff.empty) return { diff, verdict: null, firstRun: previous === null };
		const verdict = classifyDiff(diff, readHostHistory(args.profile));
		console.log(`[open-boot] 启动配置变更：${diff.summary} —— ${verdict.text}`);
		if (snapshot !== null) {
			writeBootSnapshot(updateEngineSnapshot(snapshot, { port: ENGINE_PORT, diff: { ...diff, tone: verdict.tone, text: verdict.text } }), { profileDir: args.profile });
		}
		return { diff, verdict, firstRun: previous === null };
	} catch {
		return null; // 快照自身的问题永不拦启动
	}
}

/** 启动**成功后**：把本次状态写成该端口的快照（下次 diff 的"地面真值"）。 */
function recordStartedSnapshot(args, { ok } = {}) {
	if (ok !== true) return null;
	try {
		const snapshot = readBootSnapshot({ profileDir: args.profile });
		const pid = (() => {
			try {
				return readPidInfo(args.profile)?.pid ?? null;
			} catch {
				return null;
			}
		})();
		const state = currentBootState(args, { pid });
		return writeBootSnapshot(updateEngineSnapshot(snapshot, { port: ENGINE_PORT, state, diff: null }), { profileDir: args.profile });
	} catch {
		return null;
	}
}

function readProfileManifest(profile) {
	try { return JSON.parse(readFileSync(join(profile, "package.json"), "utf8")); }
	catch { return null; }
}

function bundlesBackupPathOf(profile) { return join(profile, BUNDLES_BACKUP_NAME); }

/** 写 profile 清单前的滚动备份（保留最近 5 份，带时间戳，绝不覆盖更旧的备份）。 */
function backupProfileManifest(profile) {
	const manifest = readProfileManifest(profile);
	if (!manifest) return null;
	const dir = profile;
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	const target = join(dir, `package.json.bak-${stamp}`);
	writeFileSync(target, JSON.stringify(manifest, null, 2) + "\n", "utf8");
	writeFileSync(bundlesBackupPathOf(profile), JSON.stringify(manifest, null, 2) + "\n", "utf8");
	try {
		const olds = readdirSync(dir)
			.filter((f) => /^package\.json\.bak-\d{4}-\d{2}-\d{2}T/.test(f))
			.sort().reverse().slice(BUNDLES_BACKUP_KEEP);
		for (const f of olds) { try { unlinkSync(join(dir, f)); } catch { /* 清不掉不影响主流程 */ } }
	} catch { /* 清理失败不影响主流程 */ }
	return target;
}

/**
 * 列出 profile 里安装的所有 bundle（与 3080 管理台**同一套成员与分区语义**）。
 * 成员 = dependencies ∪ dsh.profile.bundles；每行带 `state`（enabled / disabled / dangling）与 `section`。
 */
function listBundles(profile) {
	const manifest = readProfileManifest(profile);
	if (!manifest) return { ok: false, error: `无法读取 profile 清单：${join(profile, "package.json")}` };
	const rows = classifyProfileBundles(manifest);
	return {
		ok: true,
		profile,
		catalog: { source: OFFICIAL_META.source, reason: OFFICIAL_META.reason, hiddenCount: OFFICIAL_HIDDEN.size, optionalCount: OFFICIAL_OPTIONAL.size },
		// 1.1.0（DESIGN_1.0.5）：最近一次"启动前发现配置变了"的记录，供兜底页展示（没有则为 null）
		bootDiff: readBootSnapshot({ profileDir: profile })?.lastDiff ?? null,
		// 兼容旧客户端/页面：继续给 name / enabled / core；新增字段供页面显示状态与分区
		bundles: rows,
		backup: existsSync(bundlesBackupPathOf(profile)) ? bundlesBackupPathOf(profile) : null
	};
}

/** 启用/禁用一个 bundle：写前备份 → 改 dsh.profile.bundles → 原子写回（写失败时备份还在）。 */
function setBundleEnabled(profile, name, enabled) {
	// 1.3.0 P5：desktop profile 持锁期间拒绝写 package.json（函数级兜底，路由层也会先拦）。
	const writeBlock = profileWriteBlock(profile, "启用/禁用插件") ?? consolePolicy(profile,"packages");
	if (writeBlock !== null) return writeBlock;
	if (typeof name !== "string" || !name.trim()) return { ok: false, error: "bundle 名缺失" };
	name = name.trim();
	if (!enabled && isCoreBundle(name)) {
		return { ok: false, error: `${name} 是引擎必需的核心组件，不允许从这里禁用（否则引擎 ${ENGINE_PORT} 无法再打开页面）。如确需操作请手工改 profile 的 package.json，或走救援中心。` };
	}
	const manifest = readProfileManifest(profile);
	if (!manifest) return { ok: false, error: `无法读取 profile 清单：${join(profile, "package.json")}` };
	const known = new Set([...Object.keys(manifest.dependencies ?? {}), ...(manifest?.dsh?.profile?.bundles ?? [])]);
	if (!known.has(name)) return { ok: false, error: `profile 里没有安装 ${name}，不认识这个 bundle。` };
	const enabledList = [...(manifest?.dsh?.profile?.bundles ?? [])];
	const before = enabledList.includes(name);
	if (before === enabled) return { ok: true, changed: false, message: `${name} 已经是${enabled ? "启用" : "禁用"}状态，无需变更。`, ...listBundles(profile) };
	// 1.2.0 E5：写 package.json 之前留最小快照（同内容不重复；失败只告警）。
	try { snapshotProfile({ profileDir: profile, label: `setBundleEnabled:${name}` }); }
	catch { /* fail-open：快照失败绝不阻断启停 */ }
	backupProfileManifest(profile);
	const next = enabled ? [...enabledList, name].sort() : enabledList.filter((b) => b !== name);
	manifest.dsh = manifest.dsh || {};
	manifest.dsh.profile = manifest.dsh.profile || {};
	manifest.dsh.profile.bundles = next;
	try {
		writeFileAtomic(join(profile, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
	} catch (error) {
		return { ok: false, error: `写回清单失败（备份未动，原文件未损坏风险）：${error.message}` };
	}
	return { ok: true, changed: true, message: `${enabled ? "启用" : "禁用"} ${name} 完成；重启引擎后生效。`, ...listBundles(profile) };
}

// ---------------------------------------------------------------- 1.0.0-rc.2：更新 / 事务性卸载 / mod 体检（launcher 原生能力，不依赖引擎 Cordis 服务）

/** 管理器自身包名（自卸载走额外警告路径）。 */
const MANAGER_SELF_NAME = "dsh-drydock";
/** npm 包名白名单：进 shell 前先过这道闸（pnpm 参数防注入）。 */
const PKG_NAME_RE = /^(@[a-zA-Z0-9][a-zA-Z0-9._-]*\/)?[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

/** 引擎启动日志路径（launcher 会把引擎 stdout 追加到这里；mod 体检按它聚合错误计数）。 */
function webLogPath() {
	const dshHome = process.env.DSH_HOME || join(homedir(), ".dsh");
	return join(dshHome, "logs", "web.log");
}

function patchFilePathOf(profile) { return join(profile, "cordis.patch.yml"); }

/** 用户侧 bundle = 已安装依赖里除核心组件之外的部分（管理器自身也在其中）。 */
function userBundleNames(profile) {
	const manifest = readProfileManifest(profile);
	if (!manifest) return [];
	return Object.keys(manifest.dependencies ?? {}).filter((name) => !isCoreBundle(name)).sort();
}

/**
 * P2：pnpm 输出缓冲上限 = 保留末尾 16 KB。调用方普遍只用 `slice(-400)`（错误摘录），
 * 大 profile 的 `pnpm outdated --json` / `pnpm install` 输出可达 MB 级，长驻守护里是无上限的堆峰值。
 */
const PNPM_OUTPUT_CAP = 16 * 1024;

/**
 * 有界输出缓冲（P2）：超出上限时丢**头部**、只留末尾 cap 个字符，并记下丢弃字节数；
 * 取值时前置 `<...已截断 N 字节>` 标记，让读日志的人知道"这里不是开头"。
 * 返回值仍是完整字符串（末尾语义不变），所以 `slice(-400)` 这类调用方无需改动。
 */
function createBoundedBuffer(cap = PNPM_OUTPUT_CAP) {
	let tail = "";
	let dropped = 0;
	return {
		append(chunk) {
			tail += String(chunk);
			if (tail.length > cap) { dropped += tail.length - cap; tail = tail.slice(-cap); }
		},
		toString() { return dropped === 0 ? tail : `<...已截断 ${dropped} 字节>${tail}`; },
		get dropped() { return dropped; },
		get size() { return tail.length; }
	};
}

/**
 * 以「pnpm 命令 + 白名单参数」的方式跑子进程（rc.2 P1-4：exec → spawn 拿 pid）。
 * resolve 永不 reject，失败也返回结构化结果 { code, stdout, stderr, timedOut, state }：
 *   state="done"    —— 子进程已确认退出（含超时后确认杀死的情形）；
 *   state="unknown" —— 超时触发了 taskkill /T /F，但之后仍探到进程存活：**不知道 pnpm 是否真的停了**，
 *                      调用方（卸载事务）据此不做回滚/继续，直接报告 unknown 请人工确认。
 * 超时杀的是**本函数自己启动**的子树（taskkill /PID <pid> /T /F），与 P0-1「不 /T 连坐别人」不冲突。
 * 测试逃生门：DSH_PM_PNPM_TIMEOUT_MS 环境变量可整体下调默认超时（不设 = 180000）。
 * P2：stdout/stderr 走有界环形缓冲（保末尾 16KB + 截断标记），不再无上限累积。
 */
function runPnpm(pnpmArgs, { cwd, timeoutMs } = {}) {
	const defaultTimeout = Number(process.env.DSH_PM_PNPM_TIMEOUT_MS);
	const timeout = timeoutMs ?? (Number.isInteger(defaultTimeout) && defaultTimeout > 0 ? defaultTimeout : 180000);
	return new Promise((resolveRun) => {
		let child;
		try {
			child = spawn("pnpm", pnpmArgs, {
				cwd, windowsHide: true, env: process.env,
				shell: process.platform === "win32" // Windows 的 pnpm 是 .cmd：须经 shell 解析（PID = cmd 包装进程，/T 连它下面的 pnpm→node 一起清）
			});
		} catch (error) {
			resolveRun({ code: 1, stdout: "", stderr: `pnpm spawn 失败：${error.message}`, timedOut: false, state: "done" });
			return;
		}
		// P2：有界缓冲（保末尾 16KB）；返回值语义与旧版一致（末尾内容不变）
		const stdoutBuf = createBoundedBuffer();
		const stderrBuf = createBoundedBuffer();
		let settled = false;
		let timedOut = false;
		const finish = (code, state) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolveRun({ code, stdout: stdoutBuf.toString(), stderr: stderrBuf.toString(), timedOut, state });
		};
		const killTree = () => {
			timedOut = true;
			try {
				// rc.2：taskkill 只允许出现在 enginectl（test-launcher R13 约束 open-boot 源零 taskkill 调用）；
				// 这里杀的是本函数自己启动的 pnpm 子树（唯一允许 /T 的场景）。
				killTreeForce(child.pid);
			} catch { /* 进程可能刚好退出 */ }
			// 确认死亡（最多 ~1.2s）：还活着就不能当作"已回滚安全"，报 unknown
			let attempts = 0;
			const confirmDeath = () => {
				attempts += 1;
				if (!isAlive(child.pid)) { finish(1, "done"); return; }
				if (attempts >= 6) { finish(1, "unknown"); return; }
				setTimeout(confirmDeath, 200);
			};
			setTimeout(confirmDeath, 150);
		};
		const timer = setTimeout(() => {
			if (!settled && child.pid) killTree();
		}, timeout);
		child.stdout?.on("data", (d) => { stdoutBuf.append(d); });
		child.stderr?.on("data", (d) => { stderrBuf.append(d); });
		child.on("error", (error) => {
			stderrBuf.append(`\n${error.message}`);
			finish(1, "done");
		});
		child.on("close", (code) => finish(typeof code === "number" ? code : 1, "done"));
	});
}

/** 原子写（rc.2 P2-3）：先写同目录临时文件，再 renameSync 覆盖目标——清单/patch 不再可能半写损坏。 */
function writeFileAtomic(file, text) {
	const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
	writeFileSync(tmp, text, "utf8");
	try {
		renameSync(tmp, file);
	} catch (error) {
		try { unlinkSync(tmp); } catch { /* 清理失败不影响抛错 */ }
		throw error;
	}
}

/** 只读 web.log 的**末尾** maxBytes 字节（rc.2 P1-6：不再全量读日志，statSync+定长尾读）。 */
function readWebLogTail(maxBytes = 256 * 1024) {
	const file = webLogPath();
	try {
		const st = statSync(file);
		const size = Math.min(st.size, maxBytes);
		if (size <= 0) return "";
		const fd = openSync(file, "r");
		try {
			const buf = Buffer.alloc(size);
			const read = readSync(fd, buf, 0, size, st.size - size);
			return buf.subarray(0, read).toString("utf8");
		} finally { closeSync(fd); }
	} catch { return ""; }
}

/**
 * rc.2 P1-2：卸载成功后把包从 manifest.dsh.profile.bundles 里摘除（悬空声明会让引擎侧
 * listBundles 出现幽灵条目）。复用 P2-3 的原子写；清单不可读/写失败时如实报告（verify 步会兜底断言）。
 */
function removeBundleEntry(profile, pkgName) {
	const manifestPath = join(profile, "package.json");
	let manifest;
	try { manifest = JSON.parse(readFileSync(manifestPath, "utf8")); }
	catch (error) { return { ok: false, detail: `清单不可读（${error.message}），无法摘 dsh.profile.bundles——请人工检查。` }; }
	const bundles = manifest?.dsh?.profile?.bundles;
	if (!Array.isArray(bundles)) return { ok: true, detail: "清单没有 dsh.profile.bundles 段，无需摘除" };
	if (!bundles.includes(pkgName)) return { ok: true, detail: "dsh.profile.bundles 本就没有该包" };
	try {
		const next = {
			...manifest,
			dsh: { ...manifest.dsh, profile: { ...(manifest.dsh?.profile ?? {}), bundles: bundles.filter((name) => name !== pkgName) } }
		};
		writeFileAtomic(manifestPath, JSON.stringify(next, null, 2) + "\n");
		return { ok: true, detail: "已从 dsh.profile.bundles 摘除该包" };
	} catch (error) {
		return { ok: false, detail: `摘除失败（${error.message}）：清单里仍有悬空声明，请人工处理或从备份恢复。` };
	}
}

/**
 * rc.2 P1-3：EBUSY 防护的状态判定改为 **fail-closed**。握手失败时不再默认"引擎没在跑"，
 * 而是用纯端口探测复核：端口仍有监听者 = 引擎状态未知 → 拒绝硬删（半删/EBUSY 风险）。
 * 返回 { running:boolean|null, message:string|null }；message 非 null 时调用方直接拒绝。
 */
async function engineBusyGate() {
	const engine = await engineHealth(ENGINE_PORT);
	if (engine.ok) return { running: true, message: null };
	if (!(await probe(ENGINE_PORT))) return { running: false, message: null };
	return {
		running: null,
		message: `端口 ${ENGINE_PORT} 有监听者，无法确认引擎已停（HTTP 握手未通过：${engine.error || `HTTP ${engine.status ?? "?"}`}）。` +
			`为避免半删/EBUSY，请先停止引擎或在救援页确认端口上的进程后重试。`
	};
}

/**
 * 事务性卸载：备份（清单 + patch 文件）→ （管理器自身先清自启）→ pnpm remove → 摘 bundles →
 * 清 cordis.patch.yml 条目块 → 验证（dependencies / bundles / patch / pnpm ls 四项后置断言）。
 * 任一步失败即回滚备份并返回逐步日志 steps[{action,status,detail,rollback}]。
 * 核心组件 bundle 拒绝；引擎握手失败但端口有监听者 → fail-closed 拒绝（P1-3）。
 */
async function uninstallPackageTransactional(args, pkgName) {
	const profile = args.profile;
	const steps = [];
	const step = (action, status, detail, rollback = null) => steps.push({ action, status, detail, rollback });
	// 1.3.0 P5：desktop profile 持锁期间拒绝卸载（不 spawn pnpm、不写备份/清单/patch）。
	const writeBlock = profileWriteBlock(profile, "卸载插件") ?? consolePolicy(profile,"packages");
	if (writeBlock !== null) return { ...writeBlock, steps };
	if (!PKG_NAME_RE.test(pkgName)) return { ok: false, error: `非法包名：${pkgName}`, steps };
	if (isCoreBundle(pkgName)) return { ok: false, error: `${pkgName} 是引擎必需的核心组件，不允许卸载。`, steps };
	const manifest = readProfileManifest(profile);
	if (!manifest || !(pkgName in (manifest.dependencies ?? {}))) {
		return { ok: false, error: `profile 里没有安装 ${pkgName}，无事可做。`, steps };
	}
	const gate = await engineBusyGate();
	if (gate.message) {
		return { ok: false, blocked: "engine-unknown", error: gate.message, steps };
	}
	const enabled = manifest?.dsh?.profile?.bundles ?? [];
	if (gate.running && enabled.includes(pkgName)) {
		return {
			ok: false, blocked: "engine-busy",
			error: `引擎正在运行且 ${pkgName} 处于启用状态：node_modules 被引擎进程占用，硬删会 EBUSY/半删。请先在下方禁用它 → 重启引擎 → 再回来卸载。`,
			steps
		};
	}
	if (pkgName === MANAGER_SELF_NAME) {
		step("self-warning", "warn",
			"这是管理器自身：卸载会移除引擎（" + ENGINE_PORT + "）内的插件管理界面；启动器（" + args.port + "）兜底页存活到本次进程结束。", null);
		// rc.2 P1-5：自卸载先进程内清开机自启 + 删 shim，再 pnpm remove（不再要求用户之后手动 --uninstall）。
		const auto = uninstallAutostart(args);
		step("autostart-cleanup", auto.ok ? "ok" : "warn",
			`开机自启已自动清理：${String(auto.message || "").split("\n")[0]}`, null);
	}
	// 1) 备份（清单走现有滚动备份；patch 文件独立一次性备份）
	let manifestBackup = null;
	try {
		manifestBackup = backupProfileManifest(profile);
		step("backup-manifest", "ok", manifestBackup ? `package.json 已备份 → ${manifestBackup}` : "清单为空/不可读，跳过备份（后面也没有可回滚的清单）", manifestBackup);
	} catch (error) {
		step("backup-manifest", "fail", error.message, null);
		return { ok: false, error: "备份失败，未做任何改动。", steps };
	}
	let patchBackup = null;
	const patchFile = patchFilePathOf(profile);
	if (existsSync(patchFile)) {
		patchBackup = `${patchFile}.uninstall-bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
		try {
			writeFileSync(patchBackup, readFileSync(patchFile, "utf8"), "utf8");
			step("backup-patch", "ok", `cordis.patch.yml 已备份 → ${patchBackup}`, patchBackup);
		} catch (error) {
			step("backup-patch", "fail", error.message, null);
			return { ok: false, error: "patch 备份失败，未做任何改动。", steps };
		}
	}
	// 2) pnpm remove（1.2.0：补 --config.minimumReleaseAge=0，卸载不该被 24h 冷静期挡住）
	const baseline = collectUninstallBaseline(profile);
	const removed = await runPnpm(pnpmRemoveArgs(pkgName), { cwd: profile });
	if (removed.code !== 0) {
		step("pnpm-remove", "fail",
			`exit ${removed.code}${removed.timedOut ? "（超时）" : ""}${removed.state === "unknown" ? "；超时杀树后仍探测到 pnpm 存活（state=unknown）" : ""}：${(removed.stderr || removed.stdout).slice(-400)}`, null);
		if (removed.state === "unknown") {
			return { ok: false, error: "pnpm remove 超时且无法确认 pnpm 已停止（state=unknown）：为避免在半成品状态上回滚/继续，本次不做任何后续动作，请人工确认 pnpm 进程已结束后重试。", steps };
		}
		if (manifestBackup) {
			try {
				writeFileAtomic(join(profile, "package.json"), readFileSync(manifestBackup, "utf8"));
				step("rollback-manifest", "ok", "清单已从备份回滚", null);
			} catch (error) { step("rollback-manifest", "fail", error.message, null); }
		}
		return { ok: false, error: "pnpm remove 失败：已回滚清单，patch 文件未动。", steps };
	}
	step("pnpm-remove", "ok", `pnpm remove ${pkgName} 完成`, null);
	// 3) 摘 dsh.profile.bundles（rc.2 P1-2：pnpm remove 会改写 dependencies，但 bundles 段要我们自己摘）
	const bundleCleanup = removeBundleEntry(profile, pkgName);
	step("bundle-cleanup", bundleCleanup.ok ? "ok" : "warn", bundleCleanup.detail, manifestBackup);
	// 4) 清 patch 条目块（rc.2 P1-1：正则匹配三形态；removed=0 且有块 → 降级 warn 请人工确认）
	const patch = removePatchEntriesFor(profile, pkgName);
	if (patch.total > 0 && patch.removed === 0) {
		step("patch-cleanup", "warn",
			`patch 文件有 ${patch.total} 个条目块，但未找到归属 ${pkgName} 的条目（removed=0）——未做任何修改，请人工确认 cordis.patch.yml。`, patchBackup);
	} else {
		step("patch-cleanup", "ok", patch.detail ?? `cordis.patch.yml：移除 ${patch.removed}/${patch.total} 个条目块`, patchBackup);
	}
	// 5) 验证（1.2.0 体验同步：与 3080 共用 evaluateUninstall；只有目标条件/新问题才算失败）
	const verify = await runPnpm(["ls", pkgName, "--depth", "0"], { cwd: profile, timeoutMs: 60000 });
	const pnpmListed = !(verify.code === 0 && !verify.stdout.includes(pkgName));
	const outcome = evaluateUninstall({
		profileDir: profile,
		packageName: pkgName,
		baselineIssueNames: baseline.issueNames,
		pnpmListed
	});
	if (outcome.ok) {
		step("verify", "ok", formatUninstallOutcome(outcome), null);
	} else {
		step("verify", "warn",
			`后置条件未全满足（${outcome.failures.map((item) => item.label).join("、")}）：${formatUninstallOutcome(outcome)}（备份：${[manifestBackup, patchBackup].filter(Boolean).join("、") || "无"}）`, null);
	}
	const isSelf = pkgName === MANAGER_SELF_NAME;
	return {
		ok: true, self: isSelf,
		message: isSelf
			? `${pkgName} 已卸载（开机自启已自动清理）。本启动器（${args.port} 兜底页）存活到本次进程结束；${ENGINE_PORT} 内的插件管理界面随本次引擎重启消失。`
			: `${pkgName} 已卸载（备份 → 移除 → 摘 bundles → 清 patch → 验证，全程有回滚记录）。`,
		steps
	};
}

/**
 * P1：updates 结果缓存（key = profile，TTL 30 分钟）。
 * 另存 `pnpm-lock.yaml` 的 mtime+size 作失效键：lockfile 一变（用户装了/卸了包、改了依赖树）
 * 立刻重算，不让 30 分钟缓存把"刚装的插件"藏起来。只缓存**成功**结果——失败（pnpm 缺失/输出异常）
 * 留给用户重试，不把一个可修的故障钉在缓存里半小时。
 */
const UPDATES_CACHE_MS = 30 * 60 * 1000;
const updatesCache = new Map();
/** P1：单飞——同一 profile 的并发请求共用同一个 in-flight Promise（复用同一结果，不是 409）。 */
const updatesInflight = new Map();
/** P1：`pnpm --version` 成功结果模块级缓存（失败不缓存：装好 pnpm 后下一次就能恢复）。 */
let pnpmVersionCache = null;

/** lockfile 指纹：mtimeMs + size（文件不存在记 "absent"，仍然稳定可比）。 */
function lockfileStamp(profile) {
	try {
		const st = statSync(join(profile, "pnpm-lock.yaml"));
		return `${st.mtimeMs}:${st.size}`;
	} catch { return "absent"; }
}

/** 测试面：清空 updates 缓存 / 单飞 / 版本缓存（生产路径不调用）。 */
function resetUpdatesCacheForTests() {
	updatesCache.clear();
	updatesInflight.clear();
	pnpmVersionCache = null;
}

/**
 * 检查用户插件更新：一次 pnpm outdated --json，再投影到用户 bundle（核心组件不参与）。
 * P1：30 分钟缓存（key=profile + lockfile 指纹）+ 并发单飞 + pnpm --version 进程内缓存；
 *     `run`/`now` 是测试注入点（默认就是 runPnpm / Date.now）。
 * 热调用目标 < 10ms：命中缓存时不 spawn 任何子进程。
 */
async function checkUpdates(args, { run = runPnpm, now = Date.now } = {}) {
	const profile = args.profile;
	const users = userBundleNames(profile);
	if (users.length === 0) return { ok: true, updates: [], message: "profile 没有用户插件。" };
	const lock = lockfileStamp(profile);
	const cached = updatesCache.get(profile);
	if (cached && now() - cached.at < UPDATES_CACHE_MS && cached.lock === lock) return cached.result;
	// 并发进来时复用同一个 Promise：不会重复拉起 pnpm，也不会把第二个请求判成 409
	const pending = updatesInflight.get(profile);
	if (pending) return pending;
	const task = (async () => {
		if (pnpmVersionCache === null) {
			const ping = await run(["--version"], { cwd: profile, timeoutMs: 15000 });
			if (ping.code !== 0) return { ok: false, error: `pnpm 不可用（exit ${ping.code}）：${(ping.stderr || ping.stdout).slice(-200)}` };
			pnpmVersionCache = (ping.stdout || "").trim();
		}
		const out = await run(["outdated", "--json"], { cwd: profile, timeoutMs: 120000 });
		let table = {};
		try { table = JSON.parse(out.stdout || "{}") || {}; }
		catch {
			return { ok: false, error: `pnpm outdated 输出无法解析（exit ${out.code}）：${(out.stderr || out.stdout).slice(-300)}` };
		}
		const updates = users.map((name) => {
			const row = table[name] || table[`./${name}`] || null;
			return {
				name,
				current: row?.current ?? null,
				latest: row?.latest ?? null,
				needsUpdate: Boolean(row && row.latest && row.current !== row.latest)
			};
		});
		const result = { ok: true, updates };
		updatesCache.set(profile, { at: now(), lock, result });
		return result;
	})();
	updatesInflight.set(profile, task);
	try { return await task; }
	finally { updatesInflight.delete(profile); }
}

/** 更新单个用户插件（与卸载同一套 EBUSY 引导 + P1-3 fail-closed：握手失败但端口有监听者 → 拒绝）。 */
async function updatePackage(args, pkgName) {
	const profile = args.profile;
	// 1.3.0 P5：desktop profile 持锁期间拒绝更新（不 spawn pnpm、不写 lockfile/node_modules）。
	const writeBlock = profileWriteBlock(profile, "更新插件") ?? consolePolicy(profile,"packages");
	if (writeBlock !== null) return writeBlock;
	if (!PKG_NAME_RE.test(pkgName)) return { ok: false, error: `非法包名：${pkgName}` };
	if (isCoreBundle(pkgName)) return { ok: false, error: `${pkgName} 是引擎必需的核心组件，更新请走引擎侧（主界面 → 插件管理）。` };
	const manifest = readProfileManifest(profile);
	if (!manifest || !(pkgName in (manifest.dependencies ?? {}))) return { ok: false, error: `profile 里没有安装 ${pkgName}` };
	const gate = await engineBusyGate();
	if (gate.message) return { ok: false, blocked: "engine-unknown", error: gate.message };
	const enabled = manifest?.dsh?.profile?.bundles ?? [];
	if (gate.running && enabled.includes(pkgName)) {
		return {
			ok: false, blocked: "engine-busy",
			error: `引擎正在运行且 ${pkgName} 处于启用状态：文件被占用，更新会 EBUSY。请先禁用 → 重启引擎 → 再更新。`
		};
	}
	const result = await runPnpm(["update", pkgName, "--latest"], { cwd: profile });
	if (result.code !== 0) {
		if (result.state === "unknown") {
			return { ok: false, error: "pnpm update 超时且无法确认 pnpm 已停止（state=unknown）：不判断成败，请人工确认 pnpm 进程已结束后重试。" };
		}
		return { ok: false, error: `pnpm update 失败（exit ${result.code}${result.timedOut ? "，超时" : ""}）：${(result.stderr || result.stdout).slice(-400)}` };
	}
	return { ok: true, message: `${pkgName} 已更新；重启引擎后生效。`, output: (result.stdout || "").slice(-1200) };
}

/** rc.2 P1-6：体检报告 30s 缓存（key=profile），避免每次点体检都重读/重扫日志。 */
const healthReportCache = new Map();
const HEALTH_REPORT_CACHE_MS = 30000;

/**
 * mod 体检（只读）：① lib/preflight.verifyProfile 逐 bundle 可解析性；② DSH_HOME/logs/web.log
 * **末尾 256KB**（rc.2 P1-6：不再全量读日志）按 bundle 名聚合错误计数。verdict：ok/suspect/broken。
 * rc.2 P2-4：不属于任何 bundle 的 preflight 问题与未识别来源的日志错误拆到 globalIssues 单独展示。
 */
function healthReport(args) {
	const profile = args.profile;
	const cached = healthReportCache.get(profile);
	if (cached && Date.now() - cached.at < HEALTH_REPORT_CACHE_MS) return cached.report;
	const issues = [];
	try {
		const verify = verifyProfile(profile);
		for (const item of verify.issues ?? []) issues.push({ name: item.name, detail: item.reason });
	} catch (error) {
		issues.push({ name: "(preflight)", detail: `体检器异常：${error instanceof Error ? error.message : String(error)}` });
	}
	const counts = {};
	try {
		const text = readWebLogTail(256 * 1024);
		const tail = text.split(/\r?\n/).slice(-300);
		for (const line of tail) {
			if (!/(error|失败|✗|cannot|EADDR|EBUSY|ERR_)/i.test(line)) continue;
			const m = line.match(/(@?[\w./@-]*dsh-[\w.-]+)/);
			const pkg = m ? m[1] : "(未识别)";
			counts[pkg] = (counts[pkg] ?? 0) + 1;
		}
	} catch { /* web.log 不存在：静默忽略 */ }
	const bundles = listBundles(profile);
	const bundleNames = new Set((bundles.ok ? bundles.bundles : []).map((b) => b.name));
	const rows = (bundles.ok ? bundles.bundles : []).map((b) => {
		const issue = issues.find((x) => x.name === b.name);
		const errs = counts[b.name] ?? 0;
		let verdict = "ok";
		let detail = b.enabled ? "已启用，preflight 无异常" : "已禁用（不加载，无风险）";
		if (issue) { verdict = "broken"; detail = issue.detail; }
		else if (errs >= 3) { verdict = "suspect"; detail = `web.log 尾部 300 行内出现 ${errs} 次错误——建议禁用观察`; }
		else if (errs > 0) { verdict = "suspect"; detail = `web.log 尾部 300 行内出现 ${errs} 次错误`; }
		return { name: b.name, enabled: b.enabled, core: b.core, verdict, detail };
	});
	const bundleIssues = issues.filter((x) => bundleNames.has(x.name));
	const globalIssues = [
		...issues.filter((x) => !bundleNames.has(x.name)),
		...Object.entries(counts)
			.filter(([pkg]) => !bundleNames.has(pkg))
			.map(([pkg, n]) => ({ name: pkg, detail: `web.log 尾部 300 行内出现 ${n} 次错误（不属于任何已装 bundle，可能与全局配置/引擎本身有关）` }))
	];
	const report = { ok: true, rows, issues: bundleIssues, globalIssues, logErrors: counts, logPath: webLogPath() };
	healthReportCache.set(profile, { at: Date.now(), report });
	return report;
}

/**
 * 重启引擎：停（多重校验；**rc.2 P0-1：不再传 force:true**——校验不过就如实拒绝并给出原因
 * 与人工确认引导，绝不带着未通过的身份校验硬杀）→ 起（带失败隔离）。与 /api/boot 共用单飞闸门。
 */
async function restartEngine(args, flight, entered) {
	try {
		// 1.3.0 P5：desktop profile 的引擎由桌面应用托管——不写 intent、不停旧引擎、不拉新引擎。
		// 重启语义 = 引导用户关闭并重新启动桌面应用。
		const managed = engineManagementBlock(args.profile, "重启引擎") ?? consolePolicy(args.profile,"engine");
		if (managed !== null) {
			return { ok: false, code: managed.code, message: managed.error, error: managed.error };
		}
		// 让守护在"重启进行中"让路（lib/watchdog.mjs 对 intent=restart 有 2 分钟窗口）；
		// 重启失败时意图会陈旧，2 分钟后看门狗可以接手自动拉起，不会因为一次失败就永久停摆。
		writeEngineIntent(args, "restart", { source: "plugins" });
		const stop = await stopEngine(args.profile, { port: ENGINE_PORT });
		const stillUp = await probe(ENGINE_PORT);
		if (!stop.ok && stillUp) {
			// 停不掉且端口仍被占（PID 文件缺失/身份校验不过等防误杀保护生效）→ 不继续拉起第二个引擎
			const reasons = Array.isArray(stop.reasons) && stop.reasons.length ? stop.reasons.join("；") : (stop.message || "原因未知");
			return {
				ok: false,
				message: `重启已中止：停止旧引擎未通过校验，且端口 ${ENGINE_PORT} 仍被占用，未尝试重启。\n原因：${reasons}\n` +
					`请到救援中心核对进程身份；确认无误后可用救援页的「强制停止」（显式人工动作）再回来重启。`
			};
		}
		// 走到这里 = ①停成功 ②引擎本来就不在（PID 文件缺失但端口空闲）
		const start = await startEngineWithQuarantine({ profileDir: args.profile, dshCmd: args.dsh, waitMs: args.waitMs, cwd: args.cwd });
		if (start.ok) writeEngineIntent(args, "start", { source: "plugins" });
		return {
			ok: start.ok, stoppedPid: stop.pid ?? null, adopted: stop.adopted ?? null,
			quarantined: start.quarantined ?? [], quarantineMessage: start.quarantineMessage ?? null,
			entryUrl: start.ok ? await latestTokenUrlWithRetry() : null,
			message: (stop.ok ? `旧引擎已停（${stop.message}）→ ` : "") + (start.message || "")
		};
	} catch (error) {
		return { ok: false, message: `重启流程异常：${error instanceof Error ? error.message : String(error)}` };
	} finally {
		flight.leave(entered.entry);
	}
}

/**
 * 生成/更新 `<DSH_HOME>/scripts/dsh-launcher.cmd`（start|stop|status）与配套 WMI 启动脚本。
 * 每次启动器进程起来都重写一遍 → 重装/升级后自愈；内容全部 ASCII + CRLF、路径全部加引号、
 * 不含任何写死的盘符/用户名（node/profile/cwd 全部来自当前进程实况）。
 * start 用 WMI Win32_Process.Create（父进程是 WmiPrvSE）→ 从 agent Job/控制台里发起也能存活。
 */
/**
 * PowerShell 单引号字符串安全：路径含 ' 时翻倍转义（' → ''），否则会截断/破坏命令行。
 * 适用于所有用单引号包路径的 ps1 赋值与 powershell -Command 内联片段。
 */
const escPs = (value) => value.replace(/'/g, "''");
/**
 * A-03：嵌入 dsh-launcher.cmd 的值统一过这道闸：
 *  - `%` 双写（`%%`）→ cmd 运行批处理时还原成字面 `%`，不会被当成变量/参数展开二次执行；
 *  - 含 `"` / CR / LF 直接拒绝（会提前闭合引号或注入新命令行；Windows 路径本身不允许这些字符）。
 */
const cmdEmbed = (value) => {
	const text = String(value);
	if (/["\r\n]/.test(text)) throw new Error(`dsh-launcher.cmd 拒绝嵌入含引号/换行的值：${JSON.stringify(text)}`);
	return text.replace(/%/g, "%%");
};

function ensureLauncherCmd(args) {
	try {
		const dshHome = process.env.DSH_HOME || join(homedir(), ".dsh");
		// 隔离红线：脚本目录默认 <DSH_HOME>/scripts，但允许 DSH_PM_SCRIPTS_DIR 覆盖 ——
		// 测试/多实例必须能把生成物锁在临时目录，绝不改写用户真实的 ~/.dsh/scripts（历史污染点）。
		// DSH_PM_NO_SCRIPTS=1 则完全跳过生成（只读/受限环境）。
		if (process.env.DSH_PM_NO_SCRIPTS === "1") return null;
		const scriptsDir = resolve(process.env.DSH_PM_SCRIPTS_DIR || join(dshHome, "scripts"));
		const logDir = join(dshHome, "logs");
		mkdirSync(scriptsDir, { recursive: true });
		mkdirSync(logDir, { recursive: true });
		const node = process.execPath;
		const boot = SELF;
		const profile = args.profile;
		const port = String(args.port);
		const cwd = args.cwd || process.cwd();
		const launcherLog = join(logDir, "open-boot.log");
		const ps1Path = join(scriptsDir, "dsh-launcher-start.ps1");

		const ps1 = [
			"# Generated by dsh-drydock open-boot (launcher 1.0.0); regenerated at every launcher start.",
			"# Escapes any console Job object by parenting the new process to WmiPrvSE via Win32_Process.Create.",
			"# Written as UTF-8 with BOM so PowerShell 5.1 parses non-ASCII (dev-copy) paths correctly.",
			"$node = '" + escPs(node) + "'",
			"$boot = '" + escPs(boot) + "'",
			"$profile = '" + escPs(profile) + "'",
			"$port = '" + escPs(port) + "'",
			"$cwd = '" + escPs(cwd) + "'",
			"$log = '" + escPs(launcherLog) + "'",
			"$line = 'cmd.exe /s /c \"\"' + $node + '\" \"' + $boot + '\" --supervise --profile \"' + $profile + '\" --port ' + $port + ' --no-window >> \"' + $log + '\" 2>&1\"'",
			"$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $line; CurrentDirectory = $cwd }",
			"if ($r.ReturnValue -ne 0) { Write-Error ('WMI Win32_Process.Create failed with ReturnValue ' + $r.ReturnValue); exit 1 }",
			"Write-Output ('dsh-launcher: started launcher pid ' + $r.ProcessId)",
			""
		].join("\r\n");

		const cmd = [
			"@echo off",
			"rem Line 1-3 are pure ASCII: cmd parses them before the codepage switch below.",
			"rem Non-ASCII paths (dev copies) need the file itself to be UTF-8 + this switch;",
			"rem production install paths are pure ASCII and unaffected.",
			"chcp 65001 >nul",
			"rem DSH launcher control script, generated by open-boot (dsh-drydock 1.0.0).",
			"rem Regenerated automatically at every launcher start; safe to delete (it will come back).",
			"rem Usage: dsh-launcher.cmd start|stop|status",
			"setlocal EnableExtensions",
			"set \"NODE=" + cmdEmbed(node) + "\"",
			"set \"BOOT=" + cmdEmbed(boot) + "\"",
			"set \"PROFILE=" + cmdEmbed(profile) + "\"",
			"set \"PORT=" + cmdEmbed(port) + "\"",
			"set \"WORKDIR=" + cmdEmbed(cwd) + "\"",
			"set \"LOGDIR=" + cmdEmbed(logDir) + "\"",
			"set \"PS1=" + cmdEmbed(ps1Path) + "\"",
			"set \"PIDFILE=%PROFILE%\\.open-boot.pid\"",
			"rem PIDPS = PIDFILE with ' doubled (cmd substitution) so PowerShell single-quoted paths stay intact",
			"set \"PIDPS=%PIDFILE:'=''%\"",
			"if /i \"%~1\"==\"start\" goto start",
			"if /i \"%~1\"==\"stop\" goto stop",
			"if /i \"%~1\"==\"status\" goto status",
			"echo Usage: %~nx0 start^|stop^|status",
			"endlocal & exit /b 2",
			":start",
			"if not exist \"%NODE%\" (echo [dsh-launcher] node.exe missing: \"%NODE%\" & endlocal & exit /b 2)",
			"if not exist \"%BOOT%\" (echo [dsh-launcher] open-boot.mjs missing: \"%BOOT%\" & endlocal & exit /b 2)",
			"powershell -NoProfile -ExecutionPolicy Bypass -File \"%PS1%\"",
			"endlocal & exit /b %ERRORLEVEL%",
			":stop",
			"if not exist \"%PIDFILE%\" (echo [dsh-launcher] no pid file - launcher not running or already stopped & endlocal & exit /b 0)",
			"rem A-03：LPID 只接受纯数字（PowerShell 侧正则校验后才输出；非数字 → LPID 未定义 → 下一行拒绝，杜绝 pid 文件内容注入）",
			"for /f usebackq delims= %%p in (`powershell -NoProfile -Command \"$p = (Get-Content -Raw '%PIDPS%' | ConvertFrom-Json).pid; if ($p -match '^[0-9]+$') { $p }\"`) do set \"LPID=%%p\"",
			"if not defined LPID (echo [dsh-launcher] pid file unreadable, remove it manually: \"%PIDFILE%\" & endlocal & exit /b 1)",
			"for /f usebackq delims= %%a in (`powershell -NoProfile -Command \"$p = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + %LPID%); if ($null -eq $p) { 'gone' } elseif ($p.CommandLine -match 'open-boot') { 'match' } else { 'mismatch' }\"`) do set \"OWNER=%%a\"",
			"rem rc.2 P2-5：OWNER 未取到（for /f 无输出）也必须拒绝——只有显式 'match' 才放行，杜绝空值穿透到 taskkill",
			"if \"%OWNER%\"==\"gone\" (echo [dsh-launcher] pid %LPID% already gone - cleaning stale pid file & del /q \"%PIDFILE%\" >nul 2>&1 & endlocal & exit /b 0)",
			"if not \"%OWNER%\"==\"match\" (echo [dsh-launcher] pid %LPID% is NOT a dsh launcher - pid reuse suspected - refusing to kill & endlocal & exit /b 3)",
			"echo [dsh-launcher] stopping launcher, pid %LPID% ...",
			"rem rc.2 P2-5：去掉 /T——不再连坐整棵进程树（启动器自己的子树里可能有用户会话），只结束启动器主进程",
			"taskkill /F /PID %LPID% >nul 2>&1",
			"del /q \"%PIDFILE%\" >nul 2>&1",
			"echo [dsh-launcher] stopped.",
			"endlocal & exit /b 0",
			":status",
			"powershell -NoProfile -Command \"$ErrorActionPreference='Stop'; try { $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 ('http://127.0.0.1:' + '%PORT%' + '/api/status'); if ($r.Content -match 'dsh-open-boot') { Write-Output ('RUNNING ' + (ConvertFrom-Json $r.Content).pid); exit 0 } } catch { }; Write-Output 'DOWN'; exit 1\"",
			"endlocal & exit /b %ERRORLEVEL%",
			""
		].join("\r\n");

		// ps1 加 UTF-8 BOM：PowerShell 5.1 无 BOM 会按 ANSI(GBK) 读，中文路径（开发副本）会乱码
		writeFileSync(ps1Path, "\uFEFF" + ps1, "utf8");
		writeFileSync(join(scriptsDir, "dsh-launcher.cmd"), cmd, "utf8");
		return join(scriptsDir, "dsh-launcher.cmd");
	} catch (error) {
		console.error(`[open-boot] 生成 dsh-launcher.cmd 失败（不影响本次启动）：${error.message}`);
		return null;
	}
}

/**
 * 引擎主题偏好（服务端只读）：DSH 的主题设置落在 Host 用户设置文档 ui-theme 段（字段 preference: light|dark|system，
 * 默认 system=跟随系统偏好；dsh-settings v0.9+ 把 settings.yaml 收进 profile.home）。
 * 本机该文件不存在时返回 "system" —— 页面回退到 prefers-color-scheme；文件一旦出现（用户在引擎外观里存过主题），重启启动器即生效。
 */
function engineThemePreference(profile) {
	const candidates = [join(profile, "settings.yaml")];
	const legacy = join(process.env.DSH_HOME || join(homedir(), ".dsh"), "settings.yaml");
	if (!candidates.includes(legacy)) candidates.push(legacy);
	for (const path of candidates) {
		try {
			const lines = readFileSync(path, "utf8").split(/\r?\n/);
			let inBlock = false;
			for (const line of lines) {
				if (/^#/.test(line) || !line.trim()) continue;
				if (/^\S/.test(line)) { // 顶层键：进入/离开 ui-theme 段
					if (inBlock) break;
					inBlock = line.startsWith("ui-theme:");
					continue;
				}
				if (!inBlock) continue;
				const match = line.match(/^\s+preference:\s*["']?(\S+?)["']?\s*$/);
				if (match) return ["light", "dark", "system"].includes(match[1]) ? match[1] : "system";
			}
		} catch { /* 读不到（无文件/权限）就按 system */ }
	}
	return "system";
}

/**
 * 启动器内置插件管理页（1.0.0-rc.2 重做）：独立于引擎 UI —— mod 全被禁用时它是唯一能重新打开它们的入口。
 * 设计语言与 3085 预览一致：浅灰底 + 白卡 + 蓝强调、扁平分区、toggle 开关、toast、确认框；
 * 主题三态（自动=引擎外观 preference > 系统偏好；手动覆盖 localStorage；长按复位）；标题「引擎与插件管理台」。
 * 功能：搜索过滤 / 启停 / 更新检查与更新 / 事务性卸载（步骤日志）/ mod 体检 / 市场辅助 / 重启引擎 / 停止启动器。
 */
function pluginsPageHtml({ token = "__DSH_PM_TOKEN__", enginePort = ENGINE_PORT, launcherPort = launcherPortFromEnv(), engineTheme = "system", desktop = false } = {}) {
	// B3（1.3.0 P5 页面层）：桌面形态下引擎由官方桌面应用托管，本页不提供指向主界面（引擎端口）的入口，
	// 重启/停止按钮禁用并提示从系统托盘退出/重开；其它只读/离线（无锁时）插件管理功能保留。web 形态原样。
	const mainLinkHtml = desktop ? "" : ` · <a href="http://127.0.0.1:${enginePort}/" id="mainLink">主界面</a>`;
	const engineButtonsHtml = desktop
		? `<button id="restartBtn" class="danger" disabled title="桌面应用由官方管理，请从系统托盘退出/重开应用">🔄 重启引擎</button>
		<button id="stopBtn" class="danger" disabled title="桌面应用由官方管理，请从系统托盘退出/重开应用">⛔ 停止本启动器</button>`
		: `<button id="restartBtn" class="danger">🔄 重启引擎</button>
		<button id="stopBtn" class="danger">⛔ 停止本启动器</button>`;
	const desktopHintHtml = desktop
		? `<div class="hint" id="desktopManagedHint" style="margin-top:8px">桌面应用由官方管理，请从系统托盘退出/重开应用；本页不重启引擎、不停止启动器，也不跳转主界面。</div>`
		: "";
	const userRowsHintHtml = desktop
		? `配置入口在各插件的行内设置（在桌面应用内 → 插件管理 → 行内 ⚙）；桌面形态不提供跳转主界面的入口。`
		: `配置入口在各插件的行内设置（主界面 → 插件管理 → 行内 ⚙）；「市场详情」打开主界面市场页。`;
	// 桌面形态不输出「市场详情」按钮块（含打开引擎端口地址的 window.open）；web 形态保留 D-02 的 noopener,noreferrer。
	const marketButtonScript = desktop
		? ""
		: `
		var mk = el("button", null, "市场详情");
		mk.title = "打开主界面（引擎未运行时置灰）";
		mk.disabled = !engineUp;
		mk.addEventListener("click", function(){
			var url = "http://127.0.0.1:" + ENGINE_PORT + "/";
			var w = null;
			try { w = window.open(url, "_blank", "noopener,noreferrer"); } catch (e) { w = null; }
			if (!w) toast("浏览器拦截了新标签页：请允许本站弹窗，或手动打开 " + url, "warn");
			else toast("已在新标签页打开主界面（" + url + "）", "ok");
		});
		row.appendChild(mk);`;
	return `<!doctype html>
<html lang="zh"><head><meta charset="utf-8"><title>引擎与插件管理台</title>${DRYDOCK_FAVICON_LINK}
<meta name="dsh-pm-token" content="${token}">
<style>
:root{--bg:#f6f7f9;--card:#ffffff;--border:#e3e6ec;--text:#1c2330;--dim:#6b7280;--accent:#3b6ef6;--accent-bg:#eef2ff;
--ok:#16a34a;--ok-bg:#e7f6ec;--bad:#dc2626;--bad-bg:#fdeaea;--warn:#d97706;--warn-bg:#fdf3e3;--chip:#eef2ff;--shadow:0 1px 3px rgba(16,24,40,.06)}
[data-theme="dark"]{--bg:#15171c;--card:#1e2128;--border:#2e323c;--text:#e5e7eb;--dim:#9aa1ad;--accent:#5b8cff;--accent-bg:#232838;
--ok:#4ade80;--ok-bg:#1d3326;--bad:#f87171;--bad-bg:#3a1d1d;--warn:#fbbf24;--warn-bg:#332a16;--chip:#232838;--shadow:none}
*{box-sizing:border-box}
body{font-family:system-ui,sans-serif;background:var(--bg);color:var(--text);margin:0;padding:28px 20px 48px;display:flex;justify-content:center;transition:background .15s,color .15s}
.wrap{max-width:760px;width:100%}
header{display:flex;align-items:flex-start;gap:12px;margin-bottom:18px}
header h1{font-size:19px;margin:0;font-weight:700;letter-spacing:.2px}
header .sub{color:var(--dim);font-size:12.5px;margin-top:4px}
.card{background:var(--card);border:1px solid var(--border);border-radius:10px;padding:16px 18px;margin-bottom:14px;box-shadow:var(--shadow)}
.sect{font-size:12px;font-weight:700;color:var(--dim);letter-spacing:.6px;margin:0 0 10px;text-transform:uppercase}
.toolbar{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
input[type=search]{flex:1 1 200px;min-width:160px;border:1px solid var(--border);background:var(--card);color:var(--text);border-radius:8px;padding:7px 12px;font-size:13px;outline:none}
input[type=search]:focus{border-color:var(--accent)}
button{cursor:pointer;border:1px solid var(--border);background:var(--card);color:var(--text);border-radius:8px;padding:6px 13px;font-size:13px;transition:background .12s,opacity .12s}
button:hover{border-color:var(--accent);color:var(--accent)}
button:disabled{opacity:.45;cursor:not-allowed;color:var(--text);border-color:var(--border)}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff}
button.primary:hover{color:#fff;opacity:.92}
button.danger{color:var(--bad);border-color:var(--bad)}
button.danger:hover{background:var(--bad-bg);color:var(--bad)}
.rows{display:flex;flex-direction:column}
.rowitem{display:flex;align-items:center;gap:12px;padding:10px 4px;border-bottom:1px solid var(--border);flex-wrap:wrap}
.rowitem:last-child{border-bottom:none}
.rowitem .meta{flex:1;min-width:180px}
.rowitem .name{font-family:ui-monospace,monospace;font-size:13px;font-weight:600;word-break:break-all}
.rowitem .desc{color:var(--dim);font-size:12px;margin-top:2px}
.badge{display:inline-block;padding:1px 9px;border-radius:999px;font-size:11.5px;font-weight:600}
.b-on{background:var(--ok-bg);color:var(--ok)}.b-off{background:var(--bad-bg);color:var(--bad)}
.b-core{background:var(--warn-bg);color:var(--warn)}.b-self{background:var(--chip);color:var(--accent)}
.b-upd{background:var(--accent-bg);color:var(--accent)}
/* toggle 开关 */
.toggle{position:relative;display:inline-block;width:36px;height:20px;flex:none}
.toggle input{position:absolute;opacity:0;width:100%;height:100%;margin:0;cursor:pointer}
.toggle .knob{position:absolute;inset:0;border-radius:999px;background:var(--border);transition:background .15s;pointer-events:none}
.toggle .knob::after{content:"";position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#fff;transition:left .15s;box-shadow:0 1px 2px rgba(0,0,0,.25)}
.toggle input:checked + .knob{background:var(--accent)}
.toggle input:checked + .knob::after{left:18px}
.toggle input:disabled + .knob{opacity:.45;cursor:not-allowed}
/* U1：禁用的 input 会吞掉鼠标事件（点击落在它身上就什么都不发生）→ 让事件落到 label/knob 上，
   这样"点核心组件开关"能弹 toast 解释为什么不能点，而不是一片死寂。 */
.toggle input:disabled{pointer-events:none}
.hint{color:var(--dim);font-size:12px;line-height:1.6}
.hint a{color:var(--accent)}
.dim{color:var(--dim)}
.ok{color:var(--ok)}.bad{color:var(--bad)}.warn{color:var(--warn)}
pre.log{background:var(--bg);border:1px solid var(--border);border-radius:8px;padding:10px 12px;font-size:12px;line-height:1.7;white-space:pre-wrap;max-height:260px;overflow:auto;font-family:ui-monospace,monospace}
.dot{display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:7px;vertical-align:baseline}
.dot.ok{background:var(--ok)}.dot.suspect{background:var(--warn)}.dot.broken{background:var(--bad)}
/* toast */
#toasts{position:fixed;top:16px;left:50%;transform:translateX(-50%);z-index:60;display:flex;flex-direction:column;gap:8px;align-items:center;pointer-events:none}
.toast{background:var(--card);border:1px solid var(--border);border-left:4px solid var(--accent);border-radius:8px;padding:9px 16px;font-size:13px;box-shadow:0 4px 14px rgba(0,0,0,.14);max-width:520px}
.toast.ok{border-left-color:var(--ok)}.toast.bad{border-left-color:var(--bad)}.toast.warn{border-left-color:var(--warn)}
/* 确认框 */
#mask{position:fixed;inset:0;background:rgba(10,12,16,.45);display:none;align-items:center;justify-content:center;z-index:50}
#mask.open{display:flex}
#confirmBox{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:18px 20px;max-width:440px;width:calc(100% - 40px);box-shadow:0 8px 30px rgba(0,0,0,.25)}
#confirmBox h3{margin:0 0 8px;font-size:15px}
#confirmBox p{margin:0 0 14px;font-size:13px;color:var(--dim);line-height:1.7;white-space:pre-wrap}
#confirmBox .btns{display:flex;justify-content:flex-end;gap:8px}
.panel{display:none}
.panel.open{display:block}
/* U1：结果卡片落点 —— 操作完成后滚动到位 + 闪一下，避免"结果在视口外 = 按钮没反应" */
@keyframes cardflash{0%{box-shadow:0 0 0 0 rgba(59,110,246,0)}35%{box-shadow:0 0 0 3px var(--accent)}100%{box-shadow:0 0 0 0 rgba(59,110,246,0)}}
.card.flash{animation:cardflash 1.6s ease-out}
/* U1：按钮 loading 态（发起反馈） */
button.busy{cursor:progress;opacity:.65}
.rowitem.busy{opacity:.6}
</style></head><body><div class="wrap">
<header>
	<div>
		<h1>${drydockLogoMarkSvg(20)} 引擎与插件管理台</h1>
		<div class="sub">插件管理（启动器内置兜底页 · 独立于引擎 UI） · <a href="/">启动页</a> · <a href="/rescue">救援中心</a>${mainLinkHtml}</div>
	</div>
</header>

<div class="card">
	<div class="toolbar">
		<input type="search" id="q" placeholder="搜索插件名 / 描述…" aria-label="搜索插件">
		<button id="refreshBtn" title="重新读取 bundle 列表">刷新</button>
		<button id="checkUpdBtn" title="对用户插件逐一比对最新版本">检查更新</button>
		<button id="healthBtn" title="preflight 只读校验 + 引擎日志错误聚合">🩺 mod 体检</button>
		<button id="themeBtn" type="button" aria-label="切换深浅主题">
			<svg id="themeIconSun" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="vertical-align:-1.5px"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg>
			<svg id="themeIconMoon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="vertical-align:-1.5px;display:none"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>
			主题
		</button>
${engineButtonsHtml}
	</div>
	<div class="hint" style="margin-top:10px"><span id="engstate" class="dim">引擎状态检测中…</span> · 改动启用状态后需重启引擎生效（写前自动备份 package.json）。</div>
	${desktopHintHtml}
</div>

<div class="card panel" id="updPanel">
	<p class="sect">更新检查结果</p>
	<div class="rows" id="updRows"></div>
</div>

<div class="card panel" id="healthPanel">
	<p class="sect">mod 体检（只读）</p>
	<div class="rows" id="healthRows"></div>
	<div class="hint" style="margin-top:8px" id="healthHint"></div>
</div>

<div class="card panel" id="stepPanel">
	<p class="sect">操作步骤日志</p>
	<div class="rows" id="stepRows"></div>
</div>

<div class="card" id="bootDiffCard" style="display:none">
	<p class="sect">与上次启动相比的配置变更</p>
	<div class="hint" id="bootDiffHint"></div>
</div>

<div class="card">
	<p class="sect">核心组件（引擎必需，不允许禁用）</p>
	<div class="rows" id="coreRows"></div>
</div>

<div class="card">
	<p class="sect">用户插件</p>
	<div class="rows" id="userRows"></div>
	<div class="hint" style="margin-top:8px">${userRowsHintHtml}</div>
</div>

<div class="hint" style="margin-top:16px">管理器不能在自身管理界面（引擎 ${enginePort}）中停用自己；如需禁用或卸载，请前往启动器兜底页（本页 ${launcherPort} /plugins）或使用 dsh 命令行——兜底页独立于引擎存活，禁用后仍可恢复。<b>可事务性自卸载</b>（含开机自启清理指引）。卸载/更新前若引擎正占用目标包，会引导你先禁用并重启引擎，而不是硬删。</div>
</div>

<div id="toasts"></div>
<div id="mask"><div id="confirmBox" role="dialog" aria-modal="true">
	<h3 id="cfTitle">确认</h3><p id="cfText"></p>
	<div class="btns"><button id="cfCancel">取消</button><button id="cfOk" class="danger">确认</button></div>
</div></div>

<script>
var TOKEN = (document.querySelector('meta[name="dsh-pm-token"]') || {}).content || "";
var ENGINE_PORT = ${enginePort};
var bundles = [];
var updates = [];
var reloadTried = false;

// —— 主题：自动优先（服务端注入的引擎主题 preference > 系统偏好），手动点击写 localStorage 覆盖，长按复位自动 ——
var ENGINE_THEME = ${JSON.stringify(engineTheme)}; // "light" | "dark" | "system"（来自 profile settings.yaml ui-theme 段）
var THEME_KEY = "jdock-theme";
var themeBtn = document.getElementById("themeBtn");
var themeIconSun = document.getElementById("themeIconSun");
var themeIconMoon = document.getElementById("themeIconMoon");
var darkMedia = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;
function systemDark(){ return Boolean(darkMedia && darkMedia.matches); }
function autoTheme(){ return ENGINE_THEME !== "system" ? ENGINE_THEME : (systemDark() ? "dark" : "light"); }
function manualTheme(){
	try { var v = localStorage.getItem(THEME_KEY); return v === "light" || v === "dark" ? v : null; }
	catch (e) { return null; }
}
function applyTheme(){
	var theme = manualTheme() || autoTheme();
	document.documentElement.setAttribute("data-theme", theme);
	// 深色时亮出太阳（点击转浅色），浅色时亮出月亮；自动模式在 tooltip 里说明来源
	themeIconSun.style.display = theme === "dark" ? "" : "none";
	themeIconMoon.style.display = theme === "dark" ? "none" : "";
	var source = manualTheme() ? "手动" : "自动（" + (ENGINE_THEME !== "system" ? "跟随引擎外观：" + ENGINE_THEME : "跟随系统偏好") + "）";
	themeBtn.title = "主题：" + source + "。点击切换深浅；长按 0.6 秒复位为自动。";
	themeBtn.setAttribute("aria-label", themeBtn.title);
}
var themePressTimer = null;
var themeLongPressed = false;
themeBtn.addEventListener("click", function(){
	if (themeLongPressed) { themeLongPressed = false; return; } // 长按复位后的那次 click 不再当作切换
	var next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
	try { localStorage.setItem(THEME_KEY, next); } catch (e) { /* 写不进去就只在本会话生效 */ }
	applyTheme();
	toast("主题已切换为" + (next === "dark" ? "深色" : "浅色") + "（本页记忆；长按主题按钮复位为自动）", "ok");
});
themeBtn.addEventListener("pointerdown", function(){
	themeLongPressed = false;
	themePressTimer = setTimeout(function(){
		themeLongPressed = true;
		themePressTimer = null;
		try { localStorage.removeItem(THEME_KEY); } catch (e) {}
		applyTheme();
		toast("主题已复位：自动（" + (ENGINE_THEME !== "system" ? "跟随引擎外观：" + ENGINE_THEME : "跟随系统偏好") + "）", "ok");
	}, 650);
});
["pointerup", "pointerleave", "pointercancel"].forEach(function(name){
	themeBtn.addEventListener(name, function(){
		if (themePressTimer !== null) { clearTimeout(themePressTimer); themePressTimer = null; }
	});
});
if (darkMedia && darkMedia.addEventListener) darkMedia.addEventListener("change", function(){ if (!manualTheme()) applyTheme(); });
applyTheme();

function toast(text, cls){
	var box = document.getElementById("toasts");
	var el = document.createElement("div");
	el.className = "toast " + (cls || "");
	el.setAttribute("role", "status");
	el.textContent = text;
	box.appendChild(el);
	setTimeout(function(){ el.remove(); }, 5200);
}
// —— U1：发起反馈 / 落点反馈的统一实现 ——
/** 按钮 loading 态：禁用 + 改文案，结束后逐字还原（防重复点击 + 用户能看出"点到了"）。 */
function setBusy(btn, busy, label){
	if (!btn) return;
	if (busy) {
		if (btn.dataset.idleText === undefined) btn.dataset.idleText = btn.textContent;
		btn.disabled = true;
		btn.classList.add("busy");
		btn.setAttribute("aria-busy", "true");
		if (label) btn.textContent = label;
	} else {
		btn.disabled = false;
		btn.classList.remove("busy");
		btn.removeAttribute("aria-busy");
		if (btn.dataset.idleText !== undefined) { btn.textContent = btn.dataset.idleText; delete btn.dataset.idleText; }
	}
}
async function withBusy(btn, label, fn){
	setBusy(btn, true, label);
	try { return await fn(); } finally { setBusy(btn, false); }
}
/** 结果卡片落点：打开 → 滚进视口（block:nearest，不把页面顶跳）→ 高亮闪一下；toast 是"感知"，这是"眼睛的落点"。 */
function revealPanel(id){
	var panel = document.getElementById(id);
	if (!panel) return;
	panel.classList.add("open");
	panel.classList.remove("flash");
	try { void panel.offsetWidth; } catch (e) { /* 强制重排以重放动画 */ }
	panel.classList.add("flash");
	if (panel._flashTimer) clearTimeout(panel._flashTimer);
	panel._flashTimer = setTimeout(function(){ panel.classList.remove("flash"); }, 1700);
	try {
		// 卡片比视口还高时（体检 20+ 行 / 长列表后的步骤日志）nearest 可能只对齐底边，
		// 标题被切掉一半 → 这种情况对齐卡片顶部，保证"体检结果"这个标题一定在屏幕里。
		var tall = panel.getBoundingClientRect().height > window.innerHeight * 0.85;
		panel.scrollIntoView({ block: tall ? "start" : "nearest", behavior: "smooth" });
	} catch (e) { try { panel.scrollIntoView(false); } catch (e2) { /* 老浏览器不支持时退化为仅高亮 */ } }
}
/** 失败 toast 必须带原因：服务端没给原因也要说清"没给原因"，不许只说"失败"。 */
function failText(prefix, r){
	return prefix + "：" + ((r && r.error) ? r.error : "服务端未返回原因（可看「操作步骤日志」或重启启动器后重试）");
}

function confirmBox(title, text, okLabel){
	return new Promise(function(resolveCF){
		var mask = document.getElementById("mask");
		document.getElementById("cfTitle").textContent = title;
		document.getElementById("cfText").textContent = text;
		var ok = document.getElementById("cfOk");
		ok.textContent = okLabel || "确认";
		mask.classList.add("open");
		function done(val){ mask.classList.remove("open"); ok.removeEventListener("click", onOk); document.getElementById("cfCancel").removeEventListener("click", onCancel); resolveCF(val); }
		function onOk(){ done(true); }
		function onCancel(){ done(false); }
		ok.addEventListener("click", onOk);
		document.getElementById("cfCancel").addEventListener("click", onCancel);
	});
}
async function api(path, body){
	// rc.2 P1-6：GET（/updates /health）也要带令牌——服务端对这两个 GET 已开令牌校验
	var headers = { "X-DSH-PM-Token": TOKEN };
	var opt = body
		? { method: "POST", headers: Object.assign({ "Content-Type": "application/json" }, headers), body: JSON.stringify(body) }
		: { headers: headers };
	var x = await fetch(path, opt);
	if (x.status === 401 && !reloadTried) {
		reloadTried = true;
		try { sessionStorage.setItem("jdock-reloaded", "1"); } catch (e) {}
		location.reload();
		return new Promise(function(){});
	}
	return x.json();
}
async function guard(fn, busyLabel){
	// 统一兜底：任何按钮处理器的网络/服务端异常都变成可见 toast，不再静默卡死按钮
	try { return await fn(); }
	catch (e) { toast("网络错误：" + (e && e.message ? e.message : e) + "（启动器可能已重启，请刷新页面）", "bad"); return null; }
}
function el(tag, cls, text){
	var node = document.createElement(tag);
	if (cls) node.className = cls;
	if (text !== undefined && text !== null) node.textContent = text;
	return node;
}
function toggleHtml(b){
	var label = document.createElement("label");
	var dangling = b.state === "dangling";
	label.className = "toggle";
	label.title = b.core
		? "核心组件：不允许从这里禁用（否则引擎 " + ENGINE_PORT + " 无法打开页面）"
		: dangling
			? "已在 dsh.profile.bundles 声明但没安装：先装包或先摘声明，否则引擎加载会报错"
			: (b.name + (b.enabled ? "：点击禁用" : "：点击启用"));
	var input = document.createElement("input");
	input.type = "checkbox"; input.checked = b.enabled; input.disabled = Boolean(b.core) || dangling;
	input.setAttribute("aria-label", b.name + (b.enabled ? " 禁用" : " 启用"));
	input.dataset.name = b.name;
	var knob = document.createElement("span"); knob.className = "knob";
	label.appendChild(input); label.appendChild(knob);
	if (b.core) {
		// 核心组件的开关是 disabled 的：点它原本毫无反应（用户以为坏了）→ 现在明确说明为什么不能点
		label.addEventListener("click", function(ev){
			ev.preventDefault();
			toast(b.name + " 是引擎必需的核心组件，不能在这里禁用；确需停用请走救援中心 /rescue 或手工改 profile。", "warn");
		});
	} else if (dangling) {
		label.addEventListener("click", function(ev){
			ev.preventDefault();
			toast(b.name + " 已在 dsh.profile.bundles 里声明，但 profile 没有安装它：请先安装该包，或把这条声明摘掉（否则引擎加载会报错）。", "warn");
		});
	}
	return label;
}
function renderBootDiff(diff){
	var card = document.getElementById("bootDiffCard");
	var hint = document.getElementById("bootDiffHint");
	if (!card || !hint) return;
	if (!diff || !diff.summary) { card.style.display = "none"; hint.textContent = ""; return; }
	card.style.display = "";
	var tone = diff.tone === "unmanaged"
		? "来源未确认：配置是在插件管理器之外改的（dsh CLI / 手工编辑 / 其他工具），请确认是谁改的。"
		: diff.tone === "user-action"
			? "来源：插件管理器（管理台操作后没有重启引擎）。"
			: "";
	var when = "";
	try { when = diff.at ? new Date(diff.at).toLocaleString() + " · " : ""; } catch (e) { when = ""; }
	hint.textContent = when + diff.summary + (diff.text ? " —— " + diff.text : "") + (tone ? "（" + tone + "）" : "");
}

function renderRows(){	var kw = document.getElementById("q").value.trim().toLowerCase();
	var coreRows = document.getElementById("coreRows");
	var userRows = document.getElementById("userRows");
	coreRows.textContent = ""; userRows.textContent = "";
	var list = bundles.filter(function(b){
		if (!kw) return true;
		return b.name.toLowerCase().includes(kw) || String(b.description || "").toLowerCase().includes(kw);
	});
	var updMap = {};
	updates.forEach(function(u){ updMap[u.name] = u; });
	list.forEach(function(b){
		var row = el("div", "rowitem");
		var meta = el("div", "meta");
		var nameLine = el("div", "name");
		nameLine.textContent = b.name;
		// 1.1.0：分区徽章与 3080 管理台同一套语义（core / builtin / user）
		if (b.section === "core" || b.core) nameLine.appendChild(el("span", "badge b-core", " 核心"));
		else if (b.section === "builtin") nameLine.appendChild(el("span", "badge", " 引擎内置"));
		else if (b.section === "user") nameLine.appendChild(el("span", "badge", " 用户"));
		// 三态显式标出来：否则"两页数量对不上"看起来就像 bug
		if (b.state === "disabled") nameLine.appendChild(el("span", "badge", " 未启用"));
		if (b.state === "dangling") nameLine.appendChild(el("span", "badge b-upd", " 声明未安装"));
		if (b.self) nameLine.appendChild(el("span", "badge b-self", " 管理器·本页可禁用/可卸载（引擎 ${enginePort} 界面内不可自禁）"));
		if (updMap[b.name] && updMap[b.name].needsUpdate) nameLine.appendChild(el("span", "badge b-upd", " 有新版 " + updMap[b.name].latest));
		meta.appendChild(nameLine);
		var desc = b.description || (b.core ? "引擎必需的核心组件" : (b.self ? "本管理台对应的插件包（禁用后引擎 ${enginePort} 的插件页消失，启动器 ${launcherPort} 本页不受影响）" : ""));
		if (b.state === "disabled") desc = (desc ? desc + " · " : "") + "已安装但未启用：不在 dsh.profile.bundles 里，引擎本次没有加载它（3080 管理台会把它显示成只读行）";
		if (b.state === "dangling") desc = (desc ? desc + " · " : "") + "已在 dsh.profile.bundles 声明但包没装：引擎加载会报错，请先安装或把声明摘掉";
		if (updMap[b.name] && updMap[b.name].current) desc = (desc ? desc + " · " : "") + "当前 " + updMap[b.name].current;
		if (desc) meta.appendChild(el("div", "desc", desc));
		row.appendChild(meta);
		row.appendChild(toggleHtml(b));
		if (!b.core && b.state !== "dangling") {
			if (updMap[b.name] && updMap[b.name].needsUpdate) {
				var ub = el("button", null, "更新");
				ub.title = "pnpm update（引擎占用时会引导先禁用）";
				ub.addEventListener("click", function(){ doUpdate(b.name, ub); });
				row.appendChild(ub);
			}
			var ub2 = el("button", null, "卸载");
			ub2.className = b.self ? "danger" : "";
			ub2.addEventListener("click", function(){ doUninstall(b, ub2); });
			row.appendChild(ub2);
		}
		${marketButtonScript}
		(b.core ? coreRows : userRows).appendChild(row);
	});
	if (!list.filter(function(b){ return !b.core; }).length) userRows.appendChild(el("div", "hint", kw ? "没有匹配「" + kw + "」的用户插件" : "profile 里没有用户插件"));
}
function renderUpdateRows(){
	var panel = document.getElementById("updPanel");
	var rows = document.getElementById("updRows");
	rows.textContent = "";
	panel.classList.add("open");
	updates.forEach(function(u){
		var row = el("div", "rowitem");
		var meta = el("div", "meta");
		meta.appendChild(el("div", "name", u.name));
		meta.appendChild(el("div", "desc", u.needsUpdate ? (u.current || "?") + " → " + u.latest + "（可更新）" : (u.current ? "已是最新 " + u.current : "版本未知")));
		row.appendChild(meta);
		if (u.needsUpdate) {
			var b = el("button", "primary", "更新");
			b.addEventListener("click", function(){ doUpdate(u.name, b); });
			row.appendChild(b);
		}
		rows.appendChild(row);
	});
}
function renderSteps(steps){
	var panel = document.getElementById("stepPanel");
	var rows = document.getElementById("stepRows");
	rows.textContent = "";
	panel.classList.add("open");
	steps.forEach(function(s){
		var row = el("div", "rowitem");
		var mark = s.status === "ok" ? "✔" : (s.status === "warn" ? "⚠" : (s.status === "fail" ? "✘" : "·"));
		var cls = s.status === "ok" ? "ok" : (s.status === "warn" ? "warn" : (s.status === "fail" ? "bad" : "dim"));
		var meta = el("div", "meta");
		var line = el("div", null, null);
		var strong = el("b", cls, mark + " " + s.action);
		line.appendChild(strong);
		line.appendChild(el("span", "dim", "　" + s.detail));
		meta.appendChild(line);
		if (s.rollback) meta.appendChild(el("div", "desc", "回滚依据：" + s.rollback));
		row.appendChild(meta);
		rows.appendChild(row);
	});
}
async function doUpdate(name, btn){
	setBusy(btn, true, "更新中…");
	await guard(async function(){
		var okGo = await confirmBox("更新 " + name, "将运行 pnpm update --latest。若引擎正在运行且该插件已启用，会拒绝并引导你先禁用。", "更新");
		if (!okGo) { toast("已取消更新 " + name, "warn"); return; }
		toast("正在更新 " + name + "（pnpm update --latest，可能 10-60s）…", "warn");
		var r = await api("/plugins/api/update", { name: name });
		if (!r.ok) {
			toast(failText("更新 " + name + " 失败", r) + (r.blocked === "engine-busy" ? "（引擎正占用该包：先禁用该插件并重启引擎，再更新）" : ""), r.blocked === "engine-busy" ? "warn" : "bad");
			return;
		}
		toast("已更新 " + name + (r.message ? "：" + r.message : "（重启引擎后生效）"), "ok");
		// 刷新更新面板并 revealPanel("updPanel")（refreshUpdates 内部负责滚到位；失败时不会掀出空卡片）
		await refreshUpdates({ showPanel: true, announce: false });
	});
	setBusy(btn, false);
}
async function doUninstall(b, btn){
	setBusy(btn, true, "卸载中…");
	await guard(async function(){
		var warnText = b.self
			? "这是管理器自身：卸载后引擎 ${enginePort} 内的插件管理界面消失；启动器 ${launcherPort} 本兜底页存活到启动器进程结束；之后请运行 node bin/open-boot.mjs --uninstall 清理开机自启。确定继续？"
			: "将执行事务性卸载：备份清单与 cordis.patch.yml → pnpm remove → 清理补丁行 → 验证；每一步都会留下回滚记录。确定继续？";
		var okGo = await confirmBox("卸载 " + b.name, warnText, "卸载");
		if (!okGo) { toast("已取消卸载 " + b.name, "warn"); return; }
		toast("正在卸载 " + b.name + "（事务性：备份 → pnpm remove → 清理补丁 → 验证）…", "warn");
		var r = await api("/plugins/api/uninstall", { name: b.name });
		if (!r.ok) {
			toast(failText("卸载 " + b.name + " 失败", r) + (r.blocked === "engine-busy" ? "（引擎正占用该包：先禁用该插件并重启引擎，再卸载）" : ""), r.blocked === "engine-busy" ? "warn" : "bad");
			return;
		}
		toast("已卸载 " + b.name + (r.message ? "：" + r.message : "（重启引擎后生效）"), "ok");
		if (Array.isArray(r.steps)) { renderSteps(r.steps); revealPanel("stepPanel"); }
		await loadBundles();
	});
	setBusy(btn, false);
}
async function loadBundles(announce){
	return guard(async function(){
		var r = await api("/plugins/api/bundles");
		if (!r.ok) { toast(failText("读取插件列表失败", r), "bad"); return; }
		bundles = (r.bundles || []).map(function(b){ return { name: b.name, enabled: b.enabled, core: b.core, section: b.section, state: b.state, self: b.name === "dsh-drydock" }; });
	// 1.1.0（DESIGN_1.0.5）：上次启动前发现的配置变更（快照 diff），有就显示一张卡片
	renderBootDiff(r.bootDiff || null);
		renderRows();
		if (announce) {
			var users = bundles.filter(function(b){ return !b.core; }).length;
			var on = bundles.filter(function(b){ return b.enabled; }).length;
			toast("已刷新：共 " + bundles.length + " 个组件（用户插件 " + users + " 个，已启用 " + on + " 个）", "ok");
		}
	});
}
async function refreshUpdates(opts){
	opts = opts || {};
	var showPanel = opts.showPanel !== false;
	var announce = opts.announce !== false;
	return guard(async function(){
		if (announce) toast("正在检查更新：逐个比对用户插件的最新版本…", "warn");
		var r = await api("/plugins/api/updates");
		if (!r.ok) { toast(failText("检查更新失败", r), "bad"); return; }
		updates = r.updates || [];
		var pending = updates.filter(function(u){ return u.needsUpdate; });
		var n = pending.length;
		if (announce) {
			var names = pending.slice(0, 3).map(function(u){ return u.name; }).join("、");
			toast(n
				? "发现 " + n + " 个可更新插件：" + names + (n > 3 ? " 等" : "") + "（结果在「更新检查结果」卡片）"
				: "全部 " + updates.length + " 个用户插件已是最新", n ? "warn" : "ok");
		}
		renderRows();
		if (showPanel) renderUpdateRows();
		if (showPanel) revealPanel("updPanel");
	});
}
async function runHealth(){
	return guard(async function(){
		toast("正在做 mod 体检（只读：preflight 校验 + 引擎日志末尾 256KB）…", "warn");
		var r = await api("/plugins/api/health");
		if (!r.ok) { toast(failText("mod 体检失败", r), "bad"); return; }
		var reportRows = r.rows || [];
		var gi = r.globalIssues || [];
		var broken = reportRows.filter(function(x){ return x.verdict === "broken"; });
		var suspect = reportRows.filter(function(x){ return x.verdict === "suspect"; });
		var rows = document.getElementById("healthRows");
		rows.textContent = "";
		reportRows.forEach(function(row){
			var item = el("div", "rowitem");
			var meta = el("div", "meta");
			var line = el("div", "name", null);
			line.appendChild(el("span", "dot " + row.verdict));
			line.appendChild(document.createTextNode(row.name));
			if (row.core) line.appendChild(el("span", "badge b-core", " 核心"));
			if (!row.enabled) line.appendChild(el("span", "badge b-off", " 已禁用"));
			meta.appendChild(line);
			meta.appendChild(el("div", "desc", row.detail + (row.verdict === "broken" ? "（建议卸载或回滚）" : row.verdict === "suspect" ? "（建议禁用观察）" : "")));
			item.appendChild(meta);
			rows.appendChild(item);
		});
		// rc.2 P2-4：非 bundle 归属的 preflight 问题与未识别日志错误 → 单独区块
		if (gi.length) {
			var ghead = el("div", "rowitem");
			ghead.appendChild(el("b", "warn", "⚠ 全局问题（不属于任何已装 bundle，勿按插件处理）"));
			rows.appendChild(ghead);
			gi.forEach(function(row){
				var item = el("div", "rowitem");
				var meta = el("div", "meta");
				meta.appendChild(el("div", "name", row.name || "(未识别)"));
				meta.appendChild(el("div", "desc", row.detail || ""));
				item.appendChild(meta);
				rows.appendChild(item);
			});
		}
		document.getElementById("healthHint").textContent = "日志：" + (r.logPath || "") + "；体检只读（preflight 校验 + 日志末尾 256KB 聚合，30s 缓存），不改任何文件。";
		var healthy = reportRows.length - broken.length - suspect.length;
		var head = "体检完成：" + reportRows.length + " 个组件（正常 " + healthy + " / 可疑 " + suspect.length + " / 异常 " + broken.length + "）" + (gi.length ? "，另有 " + gi.length + " 条全局问题" : "");
		if (!reportRows.length) toast("体检完成：profile 里没有已装组件（「用户插件」列表为空就是原因）", "warn");
		else if (broken.length) toast(head + "；异常：" + broken.slice(0, 3).map(function(x){ return x.name; }).join("、") + (broken.length > 3 ? " 等" : ""), "bad");
		else if (suspect.length || gi.length) toast(head, "warn");
		else toast(head + "，全部正常", "ok");
		revealPanel("healthPanel");
	});
}
document.getElementById("q").addEventListener("input", renderRows);
document.getElementById("refreshBtn").addEventListener("click", function(){
	return withBusy(this, "刷新中…", function(){ return loadBundles(true); });
});
document.getElementById("checkUpdBtn").addEventListener("click", function(){
	return withBusy(this, "检查中…", function(){ return refreshUpdates({ showPanel: true, announce: true }); });
});
document.getElementById("healthBtn").addEventListener("click", function(){
	return withBusy(this, "体检中…", function(){ return runHealth(); });
});
document.getElementById("restartBtn").addEventListener("click", async function(){
	setBusy(this, true, "重启中…");
	try {
		await guard(async function(){
			var okGo = await confirmBox("重启引擎", "停旧引擎 → 拉起新引擎（失败条目自动隔离一次）→ 等握手。期间引擎 ${enginePort} 会短暂不可用。", "重启");
			if (!okGo) { toast("已取消重启引擎", "warn"); return; }
			toast("正在重启引擎（停旧 → 拉起 → 握手，最长约 30s）…", "warn");
			var r = await api("/plugins/api/engine/restart", {});
			if (r.ok) toast("引擎已重启，http://127.0.0.1:" + ENGINE_PORT + "/ 可访问" + (r.entryUrl ? "；登录链接已就绪，可直接打开主界面。" : "。"), "ok");
			else toast(failText("重启引擎失败", r), "bad");
			setEngineState(r.ok);
			// G03：entryUrl=null 时的降级指引（不渲染假 token 链接）
			if (r.ok && !r.entryUrl) toast("未捕获到本次启动的登录链接：① 已登录过的浏览器直接打开 http://127.0.0.1:" + ENGINE_PORT + "/（cookie 仍有效）；② 新浏览器请看引擎控制台输出的 dsh web: …?token=…，或到 ~/.dsh/logs/web.log 末尾查找最后一次启动追加的链接（启动器拉起的引擎会落 web.log；手工/其他路径启动的不会）；③ 若仍拿不到，升级到含修复的版本后到 /rescue → 重启引擎一次即可恢复。", "warn");
		});
	} finally {
		setBusy(document.getElementById("restartBtn"), false);
	}
});
document.getElementById("stopBtn").addEventListener("click", async function(){
	setBusy(this, true, "停止中…");
	try {
		await guard(async function(){
			var okGo = await confirmBox("停止本启动器", "启动器进程将优雅退出并清理 pid 文件；引擎与本页面不受影响，重新打开 ${launcherPort} 会重新拉起启动器。", "停止");
			if (!okGo) { toast("已取消停止启动器", "warn"); return; }
			toast("正在停止本启动器（引擎与本页面不受影响）…", "warn");
			var r = await api("/api/launcher/stop", {});
			toast(r.message || "启动器即将退出；重新打开本页地址会重新拉起启动器。", r.ok === false ? "bad" : "warn");
			setTimeout(function(){ location.reload(); }, 1200);
		});
	} finally {
		setBusy(document.getElementById("stopBtn"), false);
	}
});
document.getElementById("userRows").addEventListener("change", async function(ev){
	var input = ev.target;
	if (!input || input.dataset.name === undefined) return;
	var name = input.dataset.name;
	var want = Boolean(input.checked);
	var row = input.closest ? input.closest(".rowitem") : null;
	input.disabled = true;
	if (row) row.classList.add("busy");
	toast((want ? "正在启用 " : "正在禁用 ") + name + "…", "warn");
	await guard(async function(){
		var r = await api("/plugins/api/bundles", { name: name, action: want ? "enable" : "disable" });
		if (!r.ok) toast(failText((want ? "启用 " : "禁用 ") + name + " 失败", r), "bad");
		else toast((want ? "已启用 " : "已禁用 ") + name + (r.changed === false ? "（本来就是这个状态，未改动）" : "，重启引擎后生效"), r.changed === false ? "warn" : "ok");
	});
	await loadBundles();
});
var engineUp = false;
var engineWatchdog = null;
var engineIntent = null;
function setEngineState(up){
	engineUp = up;
	var s = document.getElementById("engstate");
	var extra = "";
	if (engineWatchdog && engineWatchdog.autoRestarts > 0) {
		var t = engineWatchdog.lastRestartAt ? new Date(engineWatchdog.lastRestartAt).toLocaleString() : "";
		extra = "（看门狗已自动拉起 " + engineWatchdog.autoRestarts + " 次" + (t ? "，最近 " + t : "") + "）";
	} else if (!up) {
		extra = engineIntent === "stop"
			? "（已按你的要求停止，看门狗不会自动拉起）"
			: "（看门狗会在约 2 分钟后自动尝试拉起）";
	}
	s.textContent = (up ? "引擎：运行中（端口 " + ENGINE_PORT + "）" : "引擎：未运行（重启按钮可拉起）") + extra;
	s.className = up ? "ok" : "warn";
	renderRows();
}
async function loadEngine(){
	return guard(async function(){
		var st = await fetch("/api/status").then(function(x){ return x.json(); });
		engineWatchdog = st.watchdog || null;
		engineIntent = (st.engineIntent && st.engineIntent.action) || (st.watchdog && st.watchdog.intent) || null;
		setEngineState(Boolean(st.engineUp));
	});
}
loadBundles(); loadEngine();
// 2026-11-28：每 30s 刷新一次引擎状态——看门狗自动拉起后，已打开的本页也能自己变绿（不必手动刷新）。
setInterval(function(){ loadEngine(); }, 30000);
// U1：结果区（#updPanel / #healthPanel / #stepPanel）已前移到用户插件列表之上，
// 因此 #health 直达既能看见结果，也不会被长列表顶出视口；再靠 revealPanel 的滚动+高亮给落点。
if (location.hash === "#health") runHealth(); // 3080 RescuePanel 的「mod 体检」入口直达（/plugins#health）
window.addEventListener("hashchange", function(){
	if (location.hash === "#health") runHealth();
});
</script>
</div></body></html>`;
}

/**
 * 读取并解析 POST JSON body（≤64KB；解析失败/超限返回 null；10s 超时返回 { timeout: true }
 * 并断开连接——慢速/挂起的恶意客户端不再无限占用处理器）。
 */
function readJsonBody(req) {
	return new Promise((resolveBody) => {
		let data = "";
		let settled = false;
		let timer = null;
		const finish = (value) => {
			if (settled) return;
			settled = true;
			if (timer !== null) clearTimeout(timer);
			resolveBody(value);
		};
		timer = setTimeout(() => {
			finish({ timeout: true });
			try { req.destroy(); } catch { /* ignore */ }
		}, 10000);
		req.on("data", (chunk) => {
			data += chunk;
			if (data.length > 65536) { finish(null); try { req.destroy(); } catch { /* ignore */ } }
		});
		req.on("end", () => { try { finish(data.trim() ? JSON.parse(data) : {}); } catch { finish(null); } });
		req.on("error", () => finish(null));
	});
}

/**
 * S3：Host 头校验（DNS 重绑定防护）。只接受带端口的回环主机名 ——
 * 攻击者把 `evil.example` 解析到 127.0.0.1 后，浏览器发出的请求 Host 仍是 `evil.example`，
 * 只看 Origin/令牌挡不住"读接口被同源化"（/api/status 会暴露 profile 绝对路径 / pid / 版本）。
 * 严格按审查报告：必须带端口、大小写不敏感、只认这三种回环写法。
 */
function isAllowedHost(hostHeader, port) {
	if (typeof hostHeader !== "string" || hostHeader.trim() === "") return false;
	const host = hostHeader.trim().toLowerCase();
	return host === `127.0.0.1:${port}` || host === `localhost:${port}` || host === `[::1]:${port}`;
}

/**
 * S4：统一安全响应头。页面是内联 `<script>` + 内联 `<style>`，因此保留 `'unsafe-inline'`
 * （nonce 化要同时改三个页面模板 + 救援页，1.0.3 不做）；其余全部收紧：
 *   default-src 'none'      —— 默认不许加载任何东西；
 *   connect-src 'self'      —— 3081 页只能同源 fetch（/plugins/api/*、/rescue/api/*）；
 *   img-src 'self' data:    —— 内联 favicon 是 data: URI；
 *   frame-ancestors 'none' / X-Frame-Options: DENY —— 禁止被嵌框（点劫持）；
 *   base-uri 'none'         —— 防 <base> 改写相对地址；
 *   nosniff / Referrer-Policy: no-referrer —— 防 MIME 嗅探与地址外泄。
 */
const SECURITY_HEADERS = {
	"X-Content-Type-Options": "nosniff",
	"X-Frame-Options": "DENY",
	"Referrer-Policy": "no-referrer",
	"Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'"
};

/**
 * 给响应挂上安全头并返回可交给 writeHead 的 headers。
 * 也在请求入口先 `setHeader` 一次：这样 lib/rescue 的 handleRescueApi 自己 writeHead 的
 * JSON 响应（本仓库文件范围外）同样带上安全头。
 */
function applySecurityHeaders(res, extra = {}) {
	if (res && typeof res.setHeader === "function" && !res.headersSent) {
		for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
	}
	return { ...SECURITY_HEADERS, ...extra };
}

/**
 * A-04（P3 信息项，复核修复）：无令牌 GET 的响应里不出现本机绝对路径。
 * `pairs` 由调用方从服务端实况构造（[{ path, token }]），按路径长度降序匹配；
 * 同时覆盖原始 Windows 反斜杠、JSON 转义后的 `\\` 与正斜杠写法，把命中的前缀换成占位符。
 * 只用于 JSON/文本正文，不用于 HTML 页面（救援页按 C-03 需要显示恢复脚本的绝对路径）。
 */
function maskLocalPaths(text, pairs) {
	let out = String(text);
	for (const { path: localPath, token } of pairs || []) {
		if (typeof localPath !== "string" || localPath.trim() === "" || typeof token !== "string") continue;
		if (/^[A-Za-z]:[\\/]?$/.test(localPath)) continue; // 盘符根不参与替换，避免整段文本被打码
		const forms = new Set([localPath, localPath.replace(/\\/g, "/")]);
		for (const form of [...forms]) forms.add(JSON.stringify(form).slice(1, -1));
		for (const form of forms) if (form.length >= 4) out = out.split(form).join(token);
	}
	return out;
}

/**
 * 给响应装上 `res.end` 正文脱敏（供 /preview/api/* 与 /rescue/api/* 转发路径使用；
 * 不改 rescue-daemon 本体，open-boot 侧兜底把 profile/backup/launcherCmd 绝对路径换成占位符）。
 */
function installPathMasking(res, pairs) {
	if (!res || typeof res.end !== "function" || res.__dshPathMasked) return;
	res.__dshPathMasked = true;
	const end = res.end.bind(res);
	res.end = function (chunk, ...rest) {
		if (typeof chunk === "string") return end(maskLocalPaths(chunk, pairs), ...rest);
		if (Buffer.isBuffer(chunk)) return end(maskLocalPaths(chunk.toString("utf8"), pairs), ...rest);
		return end(chunk, ...rest);
	};
}

function startServer(args) {
	const startedAt = new Date().toISOString();
	// 1.0.0-rc.1：每次启动器进程起来都重写 dsh-launcher.cmd（重装/升级后自愈，路径全部来自当前实况）
	const launcherCmdPath = ensureLauncherCmd(args);
	// L11 ②：一次性令牌（每次启动随机生成）——只注入页面 meta 与请求头，**不写日志、不落 profile 文件**
	const token = newApiToken();
	// v1.1.0 M2（契约 F1/F2）：桌面版渲染进程的页面来源是自定义协议 `dsh-app://app`（Electron 从打包
	// 静态资源加载，不是 HTTP 源），桌面页发来的写请求 Origin 会被同源白名单判成"跨站"→403。默认全关，
	// 只有显式设置 DSH_DRYDOCK_ALLOW_DESKTOP_ORIGIN=1 才多认这一个固定来源；令牌照旧校验（桌面拿不到页面
	// meta 里的令牌 → 宿主进程经 DSH_DRYDOCK_DESKTOP_TOKEN 把桌面令牌同时交给本服务与桌面页面）。
	// 不设环境变量 = 与 1.0.x 完全一致（web 零回归）。只改调用点，判定逻辑在 lib/enginectl.mjs。
	const writeOriginPolicy = writeOriginPolicyFromEnv();
	// L11 ③：boot 与救援 /api/start 共用同一个单飞闸门
	const flight = createSingleFlight("open-boot:boot");
	// rc.2 P2-1：插件更新/卸载事务共用第二个单飞闸门（并发第二个请求 → 409，不再并行跑两条 pnpm）
	const pluginsFlight = createSingleFlight("open-boot:plugins");
	// 1.2.0 E3/E4：启动时只读探测一次外部备份能力（缺目录属正常：不报错、不 spawn）。探测结果只做展示，
	// 恢复动作永远由用户点击触发、只拉起外部程序（不代理、不解析归档）。
	const backup = detectBackupCapability();
	// 1.3.2 修：救援口 /api/start 原本没带 waitMs，rescue-daemon 用 45s 默认值 —— 比首页 boot /
	// 插件页 restart 的 90s（args.waitMs）短一半，慢启动（pnpm/依赖加载期）会被提前判失败。
	const rescueCtx = { profile: args.profile, dsh: args.dsh, cwd: args.cwd, port: args.port, flight, backup, waitMs: args.waitMs };
	// A2：演习上下文 = 同一份 ctx + 服务端事实 previewOnly（不从 URL/header 读取，前端 disabled 只是体验层）。
	const previewCtx = { ...rescueCtx, previewOnly: true };
	// A-04（P3 信息项）：无令牌 GET 的诊断响应不暴露本机布局 —— 字段名与诊断语义保留，绝对路径值统一换成占位符。
	// 覆盖 /api/status 与 /rescue|/preview 转发 API；HTML 页面不在其列（救援页按 C-03 需显示恢复脚本绝对路径）。
	const pathMasks = (() => {
		const pairs = [];
		const add = (localPath, token) => { if (typeof localPath === "string" && localPath.trim() !== "") pairs.push({ path: localPath, token }); };
		add(args.profile, "<profile>");
		try { add(realpathSync(args.profile), "<profile>"); } catch { /* profile 尚不存在时忽略 */ }
		add(backup && backup.dir, "<backup>");
		add(launcherCmdPath, "<launcherCmd>");
		add(webLogPath(), "<webLog>");
		add(homedir(), "<home>");
		pairs.sort((a, b) => b.path.length - a.path.length);
		return pairs;
	})();
	const sendJson = (res, code, body) => {
		// v1.1.0 M6（S6）：正式响应也要带 Access-Control-Allow-Origin + Vary（预检过了、正式响应没带
		// 浏览器照样拦）；只回显被允许的 Origin（由 handler 入口按同一套白名单算好），来源不允许时为空。
		// 1.0.3 起安全响应头统一走 applySecurityHeaders（CSP/XFO/nosniff），两者合并成一次 writeHead。
		res.writeHead(code, applySecurityHeaders(res, { "Content-Type": "application/json; charset=utf-8", ...(res.dshCorsHeaders || {}) }));
		res.end(typeof body === "string" ? body : JSON.stringify(body));
	};
	/** L11 ①②：写接口的 Origin + 令牌检查。返回 true 表示已拒绝并应答。 */
	const rejectWrite = (req, res) => {
		const failure = guardWriteRequest(req, { port: args.port, token, ...writeOriginPolicy });
		if (!failure) return false;
		sendJson(res, failure.status, { ok: false, code: failure.code, error: failure.message });
		return true;
	};
	/**
	 * A-02（1.2.6）：救援/演习页按请求 nonce 下发 CSP，与 rescuePageHtml 的 meta CSP 共用同一个
	 * rescuePageCsp()；只有带 nonce 的内联脚本可执行，页面没有内联事件处理器。启动页/插件页仍用静态 CSP。
	 */
	const sendHtml = (res, html, csp = null) => {
		res.writeHead(200, applySecurityHeaders(res, {
			"Content-Type": "text/html; charset=utf-8",
			"Cache-Control": "no-store",
			...(csp ? { "Content-Security-Policy": csp } : {})
		}));
		res.end(html);
	};

	const server = createServer(async (req, res) => {
		// S4：先挂安全头（任何分支、含救援 API 自己的 writeHead 都继承）
		applySecurityHeaders(res);
		// S3：Host 校验放在**路由之前**——DNS 重绑定请求在这里就该被 421 挡掉
		if (!isAllowedHost(req.headers.host, args.port)) {
			sendJson(res, 421, { ok: false, code: 421, error: "Host 不被允许（仅接受回环地址）" });
			return;
		}
		const url = new URL(req.url, "http://127.0.0.1");
		const pathname = url.pathname;
		// v1.1.0 M6（S6，P0 收尾）：CORS 预检分支 —— 必须排在路由与 `guardWriteRequest` **之前**
		// （预检请求按 CORS 规范不带令牌；排在令牌校验之后会永远 401，正式请求根本发不出去）。
		// 真包证据：桌面把 dsh-app 注册为 corsEnabled:true，桌面页面（来源 dsh-app://app）带自定义头
		// X-DSH-PM-Token 跨源 fetch 本端口时浏览器必定先发 OPTIONS。这里来源被允许 → 204 + Allow-*
		// （Allow-Origin 回显被允许的那个 Origin，绝不 *）；来源不被允许 → 403 且不回任何 Allow 头。
		// 只新增这个分支，不改变 guardWriteRequest 的任何既有判定（POST/GET 与令牌逻辑原样）。
		const allowDesktopApp = writeOriginPolicy.allowDesktopApp;
		const corsHeaders = corsResponseHeaders(req, { port: args.port, allowDesktopApp });
		if (corsHeaders) res.dshCorsHeaders = corsHeaders; // sendJson 复用它给正式响应补 Allow-Origin + Vary
		const pre = corsPreflightResponse(req, { port: args.port, allowDesktopApp });
		if (pre) {
			res.writeHead(pre.status, pre.message ? { "Content-Type": "application/json; charset=utf-8", ...pre.headers } : { ...pre.headers });
			res.end(pre.message ? JSON.stringify({ ok: false, code: pre.status, error: pre.message }) : "");
			return;
		}
		if (pathname === "/") {
			sendHtml(res, bootPageHtml({ token, enginePort: ENGINE_PORT, desktop: isDesktopProfile(args.profile) }));
			return;
		}
		// 1.2.0 A2（§3.2）：`/preview` 演习模式 —— 与真实救援页共用 UI 与只读检查，
		// 但**服务端强制**不落盘（写接口 409 / fix 走 dryRun），不从 URL 打开写能力。
		if (pathname === "/preview" || pathname === "/preview/") {
			const nonce = randomBytes(18).toString("base64");
			sendHtml(res, rescuePageHtml({
				apiPrefix: "/preview", enginePort: ENGINE_PORT, entryUrl: `http://127.0.0.1:${args.port}/`, token, preview: true, backup, nonce
			}), rescuePageCsp(nonce));
			return;
		}
		if (pathname === "/preview/api" || pathname.startsWith("/preview/api/")) {
			const sub = pathname.slice("/preview".length) || "/api/status";
			if (req.method === "POST" && rejectWrite(req, res)) return;
			installPathMasking(res, pathMasks); // A-04：转发响应里的 profile/backup/launcherCmd 绝对路径打码
			await handleRescueApi(sub, req.method, req, res, url, previewCtx);
			return;
		}
		// R7：3081 = 唯一网页入口，且**自身提供完整救援能力**。
		// 救援 API 复用 rescue-daemon 的 handleApi，挂在独立前缀 /rescue/api/* 下，
		// 因此 `/api/status` 的身份语义（app=dsh-open-boot）不受影响（launcherHealth 照旧可用）。
		if (pathname === "/rescue" || pathname === "/rescue/") {
			const nonce = randomBytes(18).toString("base64");
			sendHtml(res, rescuePageHtml({
				apiPrefix: "/rescue", enginePort: ENGINE_PORT, entryUrl: `http://127.0.0.1:${args.port}/`, token, backup, nonce
			}), rescuePageCsp(nonce));
			return;
		}
		if (pathname === "/rescue/api" || pathname.startsWith("/rescue/api/")) {
			const sub = pathname.slice("/rescue".length) || "/api/status";
			if (req.method === "POST" && rejectWrite(req, res)) return;
			// 1.3.0 P5：桌面 profile 的引擎启停/重启在进入 handleRescueApi 之前就拒绝——
			// 不 spawn/kill、不写 engine-intent，返回 409 + desktop-managed 中文说明。
			if (req.method === "POST" && (sub === "/api/start" || sub === "/api/stop" || sub === "/api/restart")) {
				const action = sub === "/api/stop" ? "停止引擎" : sub === "/api/restart" ? "重启引擎" : "启动引擎";
				const managed = engineManagementBlock(args.profile, action) ?? consolePolicy(args.profile,"engine");
				if (managed !== null) {
					sendJson(res, managed.status, managed);
					return;
				}
			}
			installPathMasking(res, pathMasks); // A-04：转发响应里的 profile/backup/launcherCmd 绝对路径打码
			await handleRescueApi(sub, req.method, req, res, url, rescueCtx);
			// 2026-11-28：记录用户显式意图（只影响看门狗是否会自动拉起；写失败不影响救援响应本身）。
			// 用户点「停止」后看门狗必须闭嘴；点「启动」/「重启」则恢复自动兜底。
			if (req.method === "POST" && (sub === "/api/stop" || sub === "/api/start" || sub === "/api/restart")) {
				const action = sub === "/api/stop" ? "stop" : sub === "/api/restart" ? "restart" : "start";
				writeEngineIntent(args, action, { source: "rescue" });
			}
			return;
		}
		// 1.0.0-rc.1：启动器内置插件管理页 —— mod 全被禁用、引擎 UI 没有插件页可用时，
		// 这里是重新打开它们的唯一入口（写 profile 的 dsh.profile.bundles，与引擎同一开关）。
		if (pathname === "/plugins" || pathname === "/plugins/") {
			sendHtml(res, pluginsPageHtml({ token, enginePort: ENGINE_PORT, launcherPort: args.port, engineTheme: engineThemePreference(args.profile), desktop: isDesktopProfile(args.profile) }));
			return;
		}
		if (pathname === "/plugins/api/bundles" && req.method === "GET") {
			// S3 附带：已装插件清单不该裸奔给任意本地网页（DNS 重绑定后可读），GET 也过 Origin+令牌。
			// 页面侧 api() 对 GET 已经带 X-DSH-PM-Token（loadBundles 走 api()），不需要额外改动。
			if (rejectWrite(req, res)) return;
			sendJson(res, 200, listBundles(args.profile));
			return;
		}
		if (pathname === "/plugins/api/bundles" && req.method === "POST") {
			if (rejectWrite(req, res)) return;
			// 1.3.0 P5：desktop profile 持锁时只读——在解析请求体/触碰 profile 之前拒绝。
			const writeBlock = profileWriteBlock(args.profile, "启用/禁用插件") ?? consolePolicy(args.profile,"packages");
			if (writeBlock !== null) { sendJson(res, writeBlock.status, writeBlock); return; }
			const body = await readJsonBody(req);
			if (body && body.timeout === true) { sendJson(res, 408, { ok: false, code: 408, error: "请求体读取超时（10s）：连接已断开。" }); return; }
			if (!body) { sendJson(res, 400, { ok: false, error: "请求体不是合法 JSON（或超过 64KB）" }); return; }
			const enable = body.action === "enable";
			if (body.action !== "enable" && body.action !== "disable") {
				sendJson(res, 400, { ok: false, error: `action 必须是 "enable" 或 "disable"，收到 ${JSON.stringify(body.action ?? null)}` });
				return;
			}
			sendJson(res, 200, setBundleEnabled(args.profile, body.name, enable));
			return;
		}
		if (pathname === "/plugins/api/updates" && req.method === "GET") {
			// rc.2 P1-6：GET 也过令牌（能读到"该装什么版本"的完整清单，不该裸奔给任意本地网页）
			if (rejectWrite(req, res)) return;
			try { sendJson(res, 200, await checkUpdates(args)); }
			catch (error) { sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) }); }
			return;
		}
		if (pathname === "/plugins/api/update" && req.method === "POST") {
			if (rejectWrite(req, res)) return;
			// 1.3.0 P5：desktop profile 持锁时只读（不进入单飞/pnpm 更新）。
			const writeBlock = profileWriteBlock(args.profile, "更新插件") ?? consolePolicy(args.profile,"packages");
			if (writeBlock !== null) { sendJson(res, writeBlock.status, writeBlock); return; }
			const body = await readJsonBody(req);
			if (body && body.timeout === true) { sendJson(res, 408, { ok: false, code: 408, error: "请求体读取超时（10s）：连接已断开。" }); return; }
			if (!body) { sendJson(res, 400, { ok: false, error: "请求体不是合法 JSON（或超过 64KB）" }); return; }
			if (typeof body.name !== "string" || !body.name.trim()) { sendJson(res, 400, { ok: false, error: "缺少 name 参数" }); return; }
			const enteredPkg = pluginsFlight.tryEnter(`update ${body.name.trim()}`);
			if (!enteredPkg.ok) {
				sendJson(res, 409, { ok: false, code: 409, busy: true, error: `已有更新/卸载事务在执行中（已进行 ${Math.round(enteredPkg.waited / 1000)}s），本次请求被拒（409）。` });
				return;
			}
			try {
				sendJson(res, 200, await updatePackage(args, body.name.trim()));
			} catch (error) {
				sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
			} finally {
				pluginsFlight.leave(enteredPkg.entry);
			}
			return;
		}
		if (pathname === "/plugins/api/uninstall" && req.method === "POST") {
			if (rejectWrite(req, res)) return;
			// 1.3.0 P5：desktop profile 持锁时只读（不进入单飞/pnpm 卸载事务）。
			const writeBlock = profileWriteBlock(args.profile, "卸载插件") ?? consolePolicy(args.profile,"packages");
			if (writeBlock !== null) { sendJson(res, writeBlock.status, writeBlock); return; }
			const body = await readJsonBody(req);
			if (body && body.timeout === true) { sendJson(res, 408, { ok: false, code: 408, error: "请求体读取超时（10s）：连接已断开。" }); return; }
			if (!body) { sendJson(res, 400, { ok: false, error: "请求体不是合法 JSON（或超过 64KB）" }); return; }
			if (typeof body.name !== "string" || !body.name.trim()) { sendJson(res, 400, { ok: false, error: "缺少 name 参数" }); return; }
			const enteredPkg = pluginsFlight.tryEnter(`uninstall ${body.name.trim()}`);
			if (!enteredPkg.ok) {
				sendJson(res, 409, { ok: false, code: 409, busy: true, error: `已有更新/卸载事务在执行中（已进行 ${Math.round(enteredPkg.waited / 1000)}s），本次请求被拒（409）。` });
				return;
			}
			try {
				sendJson(res, 200, await uninstallPackageTransactional(args, body.name.trim()));
			} catch (error) {
				sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
			} finally {
				pluginsFlight.leave(enteredPkg.entry);
			}
			return;
		}
		if (pathname === "/plugins/api/health" && req.method === "GET") {
			// rc.2 P1-6：体检结果含日志摘录与 bundle 清单，同样过令牌；report 本身有 30s 缓存
			if (rejectWrite(req, res)) return;
			try { sendJson(res, 200, healthReport(args)); }
			catch (error) { sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) }); }
			return;
		}
		if (pathname === "/plugins/api/engine/restart" && req.method === "POST") {
			if (rejectWrite(req, res)) return;
			// 1.3.0 P5：desktop profile 不代管引擎重启（不占用单飞、不停旧引擎、不拉新引擎）。
			const managedRestart = engineManagementBlock(args.profile, "重启引擎") ?? consolePolicy(args.profile,"engine");
			if (managedRestart !== null) { sendJson(res, managedRestart.status, managedRestart); return; }
			const enteredRestart = flight.tryEnter("open-boot:restart");
			if (!enteredRestart.ok) {
				sendJson(res, 409, { ok: false, code: 409, busy: true, error: `已有启动/重启流程在执行中（已进行 ${Math.round(enteredRestart.waited / 1000)}s），本次请求被拒。` });
				return;
			}
			try {
				sendJson(res, 200, await restartEngine(args, flight, enteredRestart));
			} catch (error) {
				sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
			}
			return;
		}
		if (pathname === "/api/launcher/stop" && req.method === "POST") {
			// 1.0.0-rc.1 用户可控启停：优雅退出本启动器并清理 pid 文件（引擎不受影响）。
			if (rejectWrite(req, res)) return;
			// 1.3.0 P5：desktop profile 持锁时退出会清理 profile 里的 pid 文件，先按只读拒绝。
			const stopBlock = profileWriteBlock(args.profile, "停止启动器并清理 pid 文件");
			if (stopBlock !== null) { sendJson(res, stopBlock.status, stopBlock); return; }
			sendJson(res, 200, { ok: true, pid: process.pid, message: `启动器（pid ${process.pid}）将在 1s 内退出；pid 文件已清理。引擎与浏览器本页不受影响，重新打开 ${args.port} 会重新拉起启动器。` });
			setTimeout(() => {
				// pid 文件可能已被新实例覆写：只有内容仍是本进程时才清理，避免误删别人的归属记录
				try {
					const raw = readFileSync(pidPathOf(args), "utf8").trim();
					if (JSON.parse(raw).pid === process.pid) unlinkSync(pidPathOf(args));
				} catch { /* 已不存在或不可读：无需清理 */ }
				try { supLogRaw(args, `[${stamp()}] [open-boot] 收到 /api/launcher/stop，优雅退出。`); } catch { /* ignore */ }
				process.exit(0);
			}, 1000);
			return;
		}
		if (pathname === "/api/boot" && req.method === "POST") {
			if (rejectWrite(req, res)) return;
			// 1.3.0 P5：desktop profile 不代管引擎启动（在占用单飞/调用 boot 之前拦截，零写入）。
			const managedBoot = engineManagementBlock(args.profile, "启动引擎");
			if (managedBoot !== null) { sendJson(res, managedBoot.status, managedBoot); return; }
			const entered = flight.tryEnter("open-boot:/api/boot");
			if (!entered.ok) {
				// L11 ③：并发第二个写请求 → 409（不会重复拉起引擎/重复弹窗）
				sendJson(res, 409, {
					ok: false, code: 409, busy: true,
					error: `已有启动流程在执行中（已进行 ${Math.round(entered.waited / 1000)}s）：本次请求被拒，不会重复拉起引擎。` +
						`请等待当前流程结束后重试。`
				});
				return;
			}
			try {
				const result = await boot(args);
				sendJson(res, 200, result);
			} catch (error) {
				sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
			} finally {
				flight.leave(entered.entry);
			}
			return;
		}
		if (pathname === "/api/status") {
			// app/identity 字段供 enginectl.launcherHealth 做 HTTP 握手身份校验（读取类接口不加防护）
			const engine = await engineHealth(ENGINE_PORT);
			const intent = readEngineIntent(args);
			const wd = readWatchdogState(args);
			// A-04：本机绝对路径（profile / backup.dir / dshLauncherCmd / loginLink.logPath / watchdog 文本）统一打码，
			// 同时提供不含路径的 *Name 字段供诊断识别；app/identity/engineUp/loginLink 状态等语义不变。
			const statusPayload = {
				app: LAUNCHER_APP, identity: LAUNCHER_APP, pid: process.pid, port: args.port,
				profile: args.profile, profileName: basename(String(args.profile)), startedAt, version: readVersion(),
				engineUp: engine.ok, enginePort: ENGINE_PORT,
				engineMarker: engine.marker || null, engineHttpStatus: engine.status ?? null,
				// 2026-12-16 W12：登录链接诊断（只记状态：web.log 有无/mtime/token 行有无/最后校验结果，不含 token 值）
				loginLink: loginLinkStatus(),
				// 2026-11-28：引擎"外灾"可观测性——掉线起点、自动拉起次数、下次重试时间、用户意图（lastError 文本打码见下）
				watchdog: watchdogStatus(wd, { intent }),
				engineIntent: intent,
				window: args.window,
				// 1.2.0 E3：数据备份能力（只读探测；只报目录名/新鲜度，不读归档内容、不含凭据）
				backup: {
					detected: backup.detected,
					dir: backup.dir,
					dirName: backup.dir ? basename(String(backup.dir)) : null,
					lastArchiveAt: backup.lastArchiveAt,
					ageHours: backup.ageHours,
					scheduleHours: backup.scheduleHours,
					reason: backup.reason
				},
				pluginsPage: "/plugins", pluginsApiPrefix: "/plugins/api",
				dshLauncherCmd: launcherCmdPath,
				// 1.3.0 P5：桌面控制面状态（desktop 判定的只读快照，供页面/诊断展示）
				desktop: desktopConsoleStatus(args.profile),
				dshLauncherCmdName: launcherCmdPath ? basename(String(launcherCmdPath)) : null,
				rescuePage: "/rescue", rescueApiPrefix: "/rescue/api", previewPage: "/preview", previewApiPrefix: "/preview/api"
			};
			sendJson(res, 200, maskLocalPaths(JSON.stringify(statusPayload), pathMasks));
			return;
		}
		res.writeHead(404, applySecurityHeaders(res, { "Content-Type": "text/plain; charset=utf-8" }));
		res.end("not found");
	});

	server.on("error", async (error) => {
		if (error.code === "EADDRINUSE") {
			// 审计③ L4/L12：不再静默 +1 漂移端口（那会让浏览器主页指向别人的服务）。
			// 注意用二次确认：负载高时单次 1.5s 握手会超时，否则会把"自己的实例"误报成别人的进程。
			const mine = await launcherHealthWithRetry(args.port);
			if (mine.ok) {
				console.error(`[open-boot] 端口 ${args.port} 上已有${mine.identity}在跑（pid ${mine.json?.pid ?? "?"}），本进程退出。`);
				process.exit(0);
			}
			const owner = portOwner(args.port);
			const message = `[open-boot] ✘ 端口 ${args.port} 被${owner ? ` pid ${owner}` : "其他进程"}占用，且它不是本启动器。` +
				`为避免"假健康"，本进程不漂移到其他端口、也不会结束该进程（exit 1）。请结束该进程，或 --port 指定其他端口并同步修改浏览器主页。`;
			console.error(message);
			supLogRaw(args, `[${stamp()}] ${message}`);
			process.exit(1);
		}
		console.error("open-boot error:", error.message);
		process.exit(1);
	});

	server.listen(args.port, "127.0.0.1", () => {
		console.log(`[open-boot] 就绪：http://127.0.0.1:${args.port}/（浏览器主页设为此地址即可"打开即自检启动"）`);
		console.log(`[open-boot] profile: ${args.profile}；引擎端口: ${ENGINE_PORT}；拉起引擎时${args.window ? "弹窗显示进度" : "静默启动"}；cwd: ${process.cwd()}`);
		console.log(`[open-boot] 救援能力（唯一网页入口）：http://127.0.0.1:${args.port}/rescue（/rescue/api/*：verify|fix|start|stop|status）；` +
			`rescue-daemon 备份入口默认 ${RESCUE_DAEMON_PORT}（不再抢占 ${args.port}）`);
		console.log(`[open-boot] 写接口防护：/api/boot 与 /rescue/api/* 的 POST 需同源 Origin + 一次性令牌（页面自动带上，不写日志/不落盘）；` +
			`入口 Host 仅接受回环地址 127.0.0.1/localhost/[::1]:${args.port}（其余 421）`);
	});
	return server;
}

// ---------------------------------------------------------------- 入口
async function main(argv = process.argv.slice(2)) {
	const args = parseArgs(argv);
	if (args.help) { console.log(HELP_TEXT); return 0; }
	// 用法错误（如 --profile 缺值/被开关占用）：**在任何动作之前**返回 —— 不装崩溃日志、不 build 目录、
	// 不写日志、不动注册表/pid/进程；用法打 stderr，退出码归入既有的 1=出错。
	if (args.usageError) {
		console.error(`[open-boot] ✘ 用法错误：${args.usageError}`);
		console.error(HELP_TEXT);
		return 1;
	}
	// 未识别 token：全局子命令直接用法错误（t20），其余模式保持"警告并忽略"
	const unknownPolicy = unknownTokenPolicy(args);
	if (unknownPolicy.message) {
		if (unknownPolicy.reject) {
			console.error(`[open-boot] ✘ 用法错误：${unknownPolicy.message}`);
			console.error(HELP_TEXT);
			return 1;
		}
		console.error(`[open-boot] ⚠ ${unknownPolicy.message}`);
	}
	// 只读查询（--status/--autostart-status）不装崩溃日志（那会在退出时写 supervisor 日志）；
	// --uninstall 是短命令，也不需要崩溃落盘（否则清完 pid 又会新写一行日志）。
	// 长命/启动类模式才装崩溃日志并切到稳定 cwd（审计③ L2/L3）。
	const lightRun = args.status || args.autostart === "status" || args.uninstall;
	if (!lightRun) {
		installCrashLogging(args);
		chdirStable(args.cwd);
	}

	// 1.2.0 E1（§3.7.3）：启动时三方比对（外置副本 / profile 内 / 自身 package.json）。
	// 不一致 → 原子刷新（临时目录 + rename）；失败只告警不阻断；外置副本缺失 → 回落 profile 内路径（1.1.7 行为）。
	// 绝不对启动失败负责：syncExternalRescue 内部吞掉所有异常，最坏情况只是"外置副本这条救援线没刷新"。
	if (!lightRun) {
		const externalSync = syncExternalRescue(args);
		if (externalSync.action === "refreshed" || externalSync.action === "stale" || externalSync.action === "error") {
			console.log(`[open-boot] ${externalSync.action === "refreshed" ? "救援层外置化" : "⚠ 救援层外置化"}：${externalSync.message}`);
		}
		if (externalSync.profileMismatch) {
			console.log(`[open-boot] ⚠ profile 内 dsh-drydock（v${externalSync.profileVersion}）与本次运行版本（v${externalSync.selfVersion}）不一致：`
				+ "外置救援副本以本次运行版本为准；profile 内的包请用插件安装器升级（启动器不越权改它）。");
		}
	}

	// 1.1.0：读一次官方 bundle 目录（PROTECTED_PLUGINS / HIDDEN_BUNDLES）——
	// 兜底页的"核心 / 引擎内置 / 用户"三分区与 3080 管理台必须同源，否则两页分组对不上。
	// 读不到就用静态回落副本（只影响分区标注，不影响启停功能本身）。
	if (!lightRun) {
		try {
			await refreshOfficialCatalog();
		} catch {
			// refreshOfficialCatalog 内部已兜底；这里再兜一层，保证启动不受影响
		}
	}

	// 1.1.0 首启环境探测：装完第一次启动就把宿主形态 + 证据写进 `<DSH_HOME>/.drydock/host-profile.json`。
	// 只做一次（有新鲜缓存就跳过）；**探测/写盘失败绝不阻塞启动** —— 引擎起不来的机器上更要把启动页拉起来。
	// 想彻底关掉：`DSH_DRYDOCK_NO_HOST_PROBE=1`（测试与纯净环境用）。
	if (!lightRun && process.env.DSH_DRYDOCK_NO_HOST_PROBE !== "1") {
		try {
			const probed = ensureHostProfile();
			if (probed.firstLaunch) {
				const where = probed.write?.ok === false ? `（画像写入失败：${probed.write.error}）` : "";
				console.log(`[open-boot] 首启环境探测：${probed.profile.form} · ${String(probed.profile.reason).slice(0, 80)}${where}`);
			}
		} catch (error) {
			console.log(`[open-boot] 环境探测跳过（不影响启动）：${error instanceof Error ? error.message : String(error)}`);
		}
	}

	// 1.1.0：自更新提醒 —— 上次选了「稍后」的更新，在下次启动时再提示一次（只打印，不动任何东西；
	// 真正的执行永远是 `dsh-drydock-update --now` 或 GUI 上点「现在」）。
	if (!lightRun && process.env.DSH_DRYDOCK_NO_UPDATE_PROMPT !== "1") {
		try {
			const pending = readSelfUpdateState({ dshHome: resolveSelfUpdateHome() });
			if (pending !== null && pending.phase === "pending" && pending.decision !== "now") {
				console.log(`[open-boot] 有待安装的 drydock 更新：${pending.currentVersion} → ${pending.targetVersion}（通道 ${pending.channel}）`);
				console.log("[open-boot]   现在装：node <包>/bin/drydock-update.mjs --now    稍后再说：--later（不再提示用 DSH_DRYDOCK_NO_UPDATE_PROMPT=1）");
			}
		} catch {
			// 更新提醒失败绝不影响启动（读状态是纯读，失败只可能是路径/权限问题）
		}
	}

	if (args.uninstall) { const r = await uninstallLauncher(args); console.log(r.message); return r.exitCode ?? (r.ok ? 0 : 1); }
	if (args.autostart === "install") { const r = installAutostart(args); console.log(r.message); return r.ok ? 0 : 1; }
	if (args.autostart === "uninstall") { const r = uninstallAutostart(args); console.log(r.message); return r.ok ? 0 : 1; }
	if (args.autostart === "status") { const r = await autostartStatus(args); console.log(r.message); return r.ok ? 0 : 1; }
	if (args.status) { const r = await reportStatus(args); console.log(r.message); return r.ok ? 0 : 1; }
	if (args.supervise) { mkdirSync(args.profile, { recursive: true }); ensureLauncherCmd(args); return await supervise(args); }
	if (args.ensure) {
		mkdirSync(args.profile, { recursive: true });
		const result = await ensureServer(args);
		if (result.message) console.log(`[open-boot] ${result.message}`);
		return result.ok ? 0 : 1;
	}
	startServer(args);
	return null; // 常驻：不退出
}

/** 只在"直接运行本文件"时执行入口（被 import 时不执行，便于测试）。 */
function isDirectRun() {
	if (process.env.DSH_LAUNCHER_IMPORT_ONLY === "1") return false;
	const entry = process.argv[1];
	// argv[1] 缺失（`node -e "import(...)"` / `--input-type=module -e`）说明不是"运行脚本"：
	// 此时若判成直接运行，会在 import 时就地启动服务（t9 实测会去 bind 3081）。→ 一律不执行入口。
	if (!entry) return false;
	const norm = (p) => {
		try { return realpathSync(p).replace(/\\/g, "/").toLowerCase(); }
		catch { try { return resolve(p).replace(/\\/g, "/").toLowerCase(); } catch { return p; } }
	};
	return norm(entry) === norm(SELF);
}

if (isDirectRun()) {
	const code = await main();
	if (code !== null) process.exit(code);
}

export {
	HELP_TEXT, autostartStatus, bootPageHtml, buildShimLines, healthLogPath, installAutostart, installCrashLogging,
	main, parseArgs, reportStatus, startServer, uninstallAutostart, writeShim,
	// rc.2 测试面：单测直接驱动这些函数（不经过 HTTP）
	CORE_BUNDLES, MANAGER_SELF_NAME, PKG_NAME_RE, runPnpm, writeFileAtomic, engineBusyGate,
	// 1.1.0 测试面：3081 兜底页的列表分类（必须与 3080 管理台同口径，见 test-mod-list.mjs）
	classifyProfileBundles, isCoreBundle, listBundles, setBundleEnabled, refreshOfficialCatalog,
	uninstallPackageTransactional, updatePackage, checkUpdates, healthReport, restartEngine, ensureLauncherCmd,
	// 1.3.0 P5 桌面控制面测试面：启动流程 / 看门狗直达拉起（desktop 下必须零 spawn 提前返回）
	boot, runWatchdogStart,
	// 1.0.3 任务 C 测试面：Host 校验 / 安全响应头 / 有界缓冲 / updates 缓存
	isAllowedHost, SECURITY_HEADERS, PNPM_OUTPUT_CAP, createBoundedBuffer, lockfileStamp, resetUpdatesCacheForTests,
	// 1.2.5 A-04 测试面：无令牌 GET 响应路径脱敏（maskLocalPaths / installPathMasking）
	maskLocalPaths, installPathMasking,
	// U1 测试面：兜底页 HTML 静态断言（test-ux.mjs）直接检查页面结构，不用起浏览器
	pluginsPageHtml,
	// 1.2.0 E1 测试面：外置救援副本的安装/比对/清理接线（fs 与探针全部可注入）
	prepareExternalRescue, syncExternalRescue, externalRootOf, externalProfileArg, cleanupExternalForProfile,
	autostartTombstonePath, autostartMarkerPath, readAutostartMarker, writeAutostartMarker, readHealState, writeHealState,
	// 1.2.0 E2 测试面：自启三项校验探针（真实注册表/进程探针；测试一律传 deps 覆盖）
	probeAutostartForHeal,
	// 1.3.2 测试面：启动器 pid 归属必须验命令行（防 PID 复用把 dsh web 当卡死启动器结束）
	readLivePid, isOwnLauncherCommandLine
};
