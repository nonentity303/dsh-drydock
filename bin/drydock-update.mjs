#!/usr/bin/env node
/**
 * dsh-drydock-update — drydock 自更新（1.1.0-desktop.1 起）
 *
 * 一条命令走完：**查权威源 → 校验并暂存 → 现在/稍后 → 停引擎 → 装新包 → 健康检查 → 重启（失败自动回滚）**。
 *
 * 用法：
 *   dsh-drydock-update --check                 # 只查（不下载、不写状态）
 *   dsh-drydock-update --fetch                 # 下载 + 校验 + 落暂存，然后打印「现在 / 稍后」提示
 *   dsh-drydock-update --accept-local <tgz>    # 用本地 tgz（必须显式确认来源）
 *   dsh-drydock-update --prompt                # 有 pending 就输出提示文本（给 UI / 脚本用）
 *   dsh-drydock-update --now                   # 现在升级：起一个脱离父进程的 worker 去停引擎→装→重启
 *   dsh-drydock-update --later                 # 稍后：保留 pending，下次启动再提示
 *   dsh-drydock-update --status [--json]       # 看状态（不改任何东西）
 *   dsh-drydock-update --rollback              # 失败后手动回滚到当前记录的版本
 *   dsh-drydock-update --worker                # 内部：worker 本体（由 --now 拉起，不建议手敲）
 *   dsh-drydock-update --test [--spec <名@版本|tgz>] [--timeout 秒] [--json] [--keep]
 *                                              # 预演：隔离 DSH_HOME + 临时端口把目标版本装一次、起一次，跑完清理
 *
 * 安全默认：
 *   · 只认 npm 官方 registry 的 **https** tarball + **SRI 摘要**；无摘要 / http / 名字不符 / 降级一律拒；
 *   · 本地 tgz 必须 `--accept-local`（没有权威源可对照，记录 sha512 且标注 source=local-file）；
 *   · 桌面形态**绝不自己装**（profile 由 Electron 独占）——只提示，由人按官方流程操作；
 *   · `--now` 才动引擎；`--no-restart` 可只装不重启（你自己重启）。
 *   · `--test` 只在隔离 DSH_HOME + 临时端口（默认 33090 起）上预演，禁用 3080/3081/33080，
 *     **不碰正在运行的引擎、不写真实 ~/.dsh**；跑完立刻停进程、清临时 profile（`--keep` 可保留）。
 *
 * 退出码：0 = 正常；1 = 有错误 / 更新失败；2 = 用法错误。
 */
import { existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	DEFAULT_SHADOW_TIMEOUT_MS,
	NPM_REGISTRY,
	acquireSelfUpdateLock,
	canSelfApply,
	checkForUpdate,
	decide,
	distTagForForm,
	handoffSelfUpdateLock,
	isStaleState,
	localCandidate,
	nowPreflight,
	promptText,
	readSelfUpdateStatus,
	readState,
	releaseSelfUpdateLock,
	resolveDshHome,
	spawnDetachedWorker,
	stageCandidate,
	statePath,
	statusText,
	writeState
} from "../lib/self-update.mjs";
import { runWorker, engineDeps } from "../lib/self-update.mjs";
import { detectActiveTurns, formatTurnState } from "../lib/active-turn.mjs";
import { engineHealth, readPidInfo, startEngine, stopEngine, waitForEngine } from "../lib/enginectl.mjs";
import { readHostProfile, resolveHostForm } from "../lib/host-profile.mjs";
import { runShadowBoot, summarizeShadowBoot, SHADOW_PHASE_LABELS } from "../lib/shadow-boot.mjs";

const SELF = fileURLToPath(import.meta.url);
const PKG_NAME = "dsh-drydock";

const HELP = `用法: dsh-drydock-update [选项]

  --check                 只查权威源（不下载、不写状态）
  --fetch                 下载 + 校验 + 落暂存，打印「现在 / 稍后」提示
  --accept-local <tgz>    用本地 tgz（必须显式确认来源；记录 sha512，标注未经权威源比对）
  --prompt                输出待处理更新的提示文本（没有则退出码 0、空白）
  --now                   现在升级（起 detached worker：活跃 turn 探测 → 隔离预演 → 停引擎 → 装 → 健康检查 → 重启；失败回滚）
  --skip-shadow           跳过隔离预演（显式选择：直接停引擎安装，快但没先证明新版本能启动）
  --force-restart         有活跃 turn / turn 状态未知时仍继续（会打断正在进行的回答；回执记录 bypass）
  --later                 稍后（保留 pending，下次启动再提示）
  --status [--json]       查看状态（只读；含最近一次升级回执）
  --rollback              按状态里记录的 currentVersion 手动回滚
  --worker                内部 worker 本体（由 --now 拉起）
  --already-tested        内部：宿主刚做过同一 spec 的预演并通过，worker 可复用结果（默认仍重跑）

  --test                  自更新预演：在隔离 DSH_HOME + 临时端口把目标版本装一次、起一次，跑完立即清理
                          （不碰 3080/3081、不碰正在运行的引擎、不写真实 ~/.dsh；不用 --home/--profile）
  --spec <名@版本|tgz>    预演目标（默认 dsh-drydock@<当前读到的版本>；也可给本地 .tgz 绝对路径）
  --timeout <秒>          预演整体预算（默认 180；到点即判失败并清理）
  --keep                  预演结束后保留隔离目录（排障用，默认清理）
                          隔离目录默认在系统临时目录下（<tmp>/dsh-drydock-shadow），不碰用户真实 ~/.dsh
                          临时端口从 33090 起自动挑空闲；3080/3081/33080 一律拒绝

路径与形态：
  --home <dir>            DSH_HOME（默认 $DSH_HOME > ~/.dsh）
  --profile <名|目录>     目标 profile（默认 web；桌面形态请传 desktop）
  --form <web|desktop>    覆盖形态判定（默认读首启画像 host-profile.json，没有就实测一次、不落盘）
  --dsh <命令>            dsh CLI（默认 dsh；Windows 会经 cmd /c 调 .cmd）
  --registry <url>        权威源（默认 ${NPM_REGISTRY}；只允许 https）
  --no-restart            只装不重启（你自己重启引擎）
  --json                  机器可读输出
  --help, -h              本帮助

状态文件：<DSH_HOME>/.drydock/self-update.json（原子写；坏数据自愈为"无待处理更新"）
暂存目录：<DSH_HOME>/.drydock/self-update/
回执目录：<DSH_HOME>/.drydock/self-update/receipts/（每次升级一份，保留最近 20 份）`;

function parseArgs(argv) {
	const opt = (name, fallback = null) => {
		const i = argv.indexOf(name);
		if (i < 0) return fallback;
		const v = argv[i + 1];
		return v && !v.startsWith("--") ? v : fallback;
	};
	const has = (n) => argv.includes(n);
	return {
		help: has("--help") || has("-h"),
		check: has("--check"),
		fetch: has("--fetch"),
		acceptLocal: opt("--accept-local", null),
		prompt: has("--prompt"),
		now: has("--now"),
		skipShadow: has("--skip-shadow"),
		forceRestart: has("--force-restart"),
		later: has("--later"),
		status: has("--status"),
		rollback: has("--rollback"),
		worker: has("--worker"),
		alreadyTested: has("--already-tested"),
		log: opt("--log", null),
		test: has("--test"),
		spec: opt("--spec", null),
		timeout: opt("--timeout", null),
		keep: has("--keep"),
		json: has("--json"),
		noRestart: has("--no-restart"),
		force: has("--force"),
		home: opt("--home", null),
		profile: opt("--profile", "web"),
		form: opt("--form", null),
		dsh: opt("--dsh", "dsh"),
		registry: opt("--registry", NPM_REGISTRY),
		unknown: argv.filter((a, i) => a.startsWith("-") && !HELP_FLAGS.has(a) && !(i > 0 && HELP_FLAGS_WITH_VALUE.has(argv[i - 1])))
	};
}
const HELP_FLAGS = new Set(["--help", "-h", "--check", "--fetch", "--prompt", "--now", "--skip-shadow", "--force-restart", "--later", "--status", "--rollback", "--worker", "--already-tested", "--log", "--test", "--spec", "--timeout", "--keep", "--json", "--no-restart", "--force", "--accept-local", "--home", "--profile", "--form", "--dsh", "--registry"]);
const HELP_FLAGS_WITH_VALUE = new Set(["--accept-local", "--home", "--profile", "--form", "--dsh", "--registry", "--spec", "--timeout", "--log"]);

/** 目标 profile 目录：名字 → `<DSH_HOME>/profiles/<名字>`；给绝对路径则原样用。 */
function resolveProfileDir({ dshHome, profile }) {
	if (typeof profile === "string" && /[\\/]/.test(profile)) return resolve(profile);
	return join(dshHome, "profiles", profile);
}

/** 当前安装版本：优先读 profile 里真实安装的那份 package.json；读不到就退回本包自己。 */
function resolveCurrentVersion(profileDir) {
	const candidates = [join(profileDir, "node_modules", PKG_NAME, "package.json"), join(dirname(dirname(SELF)), "package.json")];
	for (const file of candidates) {
		try {
			if (!existsSync(file)) continue;
			const v = JSON.parse(readFileSync(file, "utf8")).version;
			if (typeof v === "string" && v !== "") return v;
		} catch {
			/* 换下一个候选 */
		}
	}
	return null;
}

/** 形态：显式 --form > 首启画像 > 实测一次（只读，不落盘）。 */
function resolveForm({ dshHome, override }) {
	if (override === "web" || override === "desktop" || override === "unknown") return { form: override, source: "--form 覆盖" };
	const cached = readHostProfile({ dshHome });
	if (cached !== null) return { form: cached.form, source: `首启画像（${cached.profiledAt}）` };
	const probed = resolveHostForm();
	return { form: probed.form, source: `实测（${probed.reason.slice(0, 40)}…，未落盘）` };
}

/**
 * 引擎端口：优先用 `.rescue-daemon.pid` 里记录的**真实**端口（open-boot 可能用非默认端口起引擎），
 * 读不到才回落到环境变量默认（1.1.3：不这样做的话，非默认端口下 worker 会探/起错端口）。
 */
function resolveEnginePort(profileDir) {
	const info = readPidInfo(profileDir);
	return typeof info?.port === "number" && info.port > 0 ? info.port : null;
}

function out(json, payload, text) {
	if (json) console.log(JSON.stringify(payload, null, 2));
	else console.log(text);
}

/** 预演默认预算（秒）。 */
const DEFAULT_TEST_TIMEOUT_SEC = 180;

/** `--timeout <秒>`：只认 1..3600 的纯数字；非法返回 null（调用方报用法错误）。 */
function parseTimeoutSeconds(raw) {
	if (typeof raw !== "string") return null;
	const text = raw.trim();
	if (!/^\d+$/.test(text)) return null;
	const value = Number(text);
	return value >= 1 && value <= 3600 ? value : null;
}

/**
 * 自更新预演（`--test`）：隔离 DSH_HOME + 临时端口里「装一次 → 起一次 → 验一次 → 清掉」。
 * 人读输出形如：
 *   预演：通过（12.3s，端口 33091，隔离目录已清理）
 *   预演：失败（阶段=启动，原因=…）
 */
async function runShadowTest(args) {
	const timeoutSec = parseTimeoutSeconds(args.timeout);
	if (args.timeout !== null && timeoutSec === null) {
		console.error(`--timeout 需要 1..3600 的正整数秒：${args.timeout}`);
		return 2;
	}
	const shadow = await runShadowBoot({
		spec: typeof args.spec === "string" ? args.spec : undefined,
		timeoutMs: (timeoutSec ?? DEFAULT_TEST_TIMEOUT_SEC) * 1000,
		keep: args.keep === true
	});
	if (args.json) {
		console.log(JSON.stringify(shadow, null, 2));
		return shadow.ok ? 0 : 1;
	}
	for (const step of shadow.steps) {
		const label = SHADOW_PHASE_LABELS[step.phase] ?? step.phase;
		console.log(`  ${step.ok ? "✓" : "✘"} ${label}（${(step.ms / 1000).toFixed(1)}s）${step.detail ? `：${step.detail}` : ""}`);
	}
	const summary = summarizeShadowBoot(shadow);
	console.log(summary.text);
	if (summary.note) console.log(`注意：${summary.note}`);
	if (!shadow.ok && shadow.logTail) console.log(`引擎日志尾部（已脱敏）：\n${shadow.logTail}`);
	if (shadow.logFile) console.log(`预演日志：${shadow.logFile}`);
	return shadow.ok ? 0 : 1;
}

async function main(argv = process.argv.slice(2)) {
	const args = parseArgs(argv);
	if (args.help) {
		console.log(HELP);
		return 0;
	}
	if (args.unknown.length > 0) {
		console.error(`未知参数：${args.unknown.join(" ")}\n\n${HELP}`);
		return 2;
	}
	if (!/^https:\/\//i.test(args.registry)) {
		console.error(`拒绝非 https 权威源：${args.registry}`);
		return 2;
	}

	// ── --test（预演；隔离环境，不碰正在运行的引擎）────────
	if (args.test) return await runShadowTest(args);

	const dshHome = typeof args.home === "string" && args.home !== "" ? resolve(args.home) : resolveDshHome();
	const profileDir = resolveProfileDir({ dshHome, profile: args.profile });
	const currentVersion = resolveCurrentVersion(profileDir);
	if (currentVersion === null) {
		console.error(`读不到当前版本（profile 未安装 ${PKG_NAME}？）：${profileDir}`);
		return 1;
	}
	const { form, source: formSource } = resolveForm({ dshHome, override: args.form });
	// 陈旧状态自愈（2026-11-29）：显式版本直装后，旧 pending/failed 记录（target ≤ 已装版本）
	// 不能让 UI 一直提示「desktop.3 → latest」。这里统一按"无待处理更新"处理；不静默删除状态文件。
	const loadState = () => {
		const state = readState({ dshHome });
		return isStaleState(state, currentVersion) ? { ...state, phase: "applied", stale: true } : state;
	};

	// ── --status（只读）──────────────────────────────────────
	if (args.status) {
		// 1.1.4（A1）：状态读取逻辑收到 lib/self-update.mjs —— CLI 与 host 的进程内读取共用同一份实现。
		// 1.2.0（B2）：`readSelfUpdateStatus()` 额外带回最近一份升级回执（receipt），`--status --json` 直接可见。
		const status = readSelfUpdateStatus({ dshHome, currentVersion, form });
		out(
			args.json,
			{ ...status, profileDir, formSource },
			statusText(status.state, { receipt: status.receipt })
		);
		return 0;
	}

	// ── --prompt（只读）──────────────────────────────────────
	if (args.prompt) {
		const state = loadState();
		// 提示文案必须按**状态里记录的形态**渲染（暂存时的形态），而不是当前机器的形态：
		// 否则桌面暂存的包可能在网页机器上被渲染成「现在」按钮，点了必然失败。
		const promptForm = state?.form ?? form;
		const text = promptText(state, { canApply: canSelfApply(promptForm) });
		if (args.json) console.log(JSON.stringify({ state, canApply: canSelfApply(promptForm) }, null, 2));
		else if (text !== "") console.log(text);
		return 0;
	}

	// ── --later ─────────────────────────────────────────────
	if (args.later) {
		const state = loadState();
		if (state?.stale === true) {
			console.log(`当前已是 ${currentVersion}，没有待处理更新`);
			return 0;
		}
		const d = decide(state, "later");
		if (!d.ok) {
			console.error(d.message);
			return 1;
		}
		writeState(d.state, { dshHome });
		console.log(`已选「稍后」：${state.targetVersion} 保留在暂存里，下次启动会再提示（dsh-drydock-update --now 可随时继续）`);
		return 0;
	}

	// ── --now：起 detached worker ────────────────────────────
	if (args.now) {
		const state = loadState();
		if (state?.stale === true) {
			console.log(`当前已是 ${currentVersion}，无需升级（陈旧的 pending 记录已按"无更新"处理）`);
			return 0;
		}
		if (state === null) {
			console.error("没有待处理更新：先跑 dsh-drydock-update --fetch");
			return 1;
		}
		const d = decide(state, "now");
		if (!d.ok) {
			console.error(d.message);
			return 1;
		}
		// 1.2.5（P1-7/W-3）：连点 `--now` / 双入口并发时只允许一个升级跑起来（状态文件不动，直接拒绝）。
		const lock = acquireSelfUpdateLock({ dshHome, role: "cli", pid: process.pid, target: state.targetVersion });
		if (!lock.ok) {
			console.error(lock.message);
			return 1;
		}
		// B2 phase 0：活跃 turn 探测放在**写状态之前** —— 拒绝时状态文件一个字节都不动（B2-03/B2-04）。
		// 探测结果只用于「现在能不能停引擎」：active/unknown 默认拒绝，--force-restart 才继续并记 bypass。
		const turn = await detectActiveTurns({ dshHome });
		const pre = nowPreflight({ turn, forceRestart: args.forceRestart === true });
		if (!pre.ok) {
			const advice = formatTurnState(turn, { forceRestart: args.forceRestart === true });
			if (args.json) console.log(JSON.stringify({ ok: false, code: pre.code, message: advice.message, activeTurn: turn }, null, 2));
			else console.error(advice.message);
			releaseSelfUpdateLock({ dshHome, pid: process.pid });
			return 1;
		}
		const bypassNote = pre.bypass === null ? "" : `；已按 --force-restart 继续（bypass=${pre.bypass}，本次会打断正在进行的回答）`;
		const running = { ...d.state, phase: "running", startedAt: new Date().toISOString(), dshHome, profileDir, form, dshCmd: args.dsh, noRestart: args.noRestart === true, skipShadow: args.skipShadow === true, forceRestart: args.forceRestart === true, bypass: pre.bypass };
		writeState(running, { dshHome });
		const workerLog = join(dshHome, ".drydock", "self-update-worker.log");
		const spawned = spawnDetachedWorker({
			selfPath: SELF,
			dshHome,
			logFile: workerLog,
			alreadyTested: args.alreadyTested === true,
			// B-02：跳过预演只把本次显式 CLI 标志传给 worker（persist 的 state.skipShadow 不再作为授权来源）
			skipShadow: args.skipShadow === true,
			log: (line) => console.error(line)
		});
		if (!spawned.ok) {
			writeState({ ...running, phase: "failed", lastError: `worker 启动失败：${spawned.error}` }, { dshHome });
			releaseSelfUpdateLock({ dshHome, pid: process.pid });
			console.error(`worker 启动失败：${spawned.error}`);
			return 1;
		}
		writeState({ ...running, workerPid: spawned.pid }, { dshHome });
		handoffSelfUpdateLock({ dshHome, fromPid: process.pid, toPid: spawned.pid, target: state.targetVersion, fromNonce: lock.lock?.nonce ?? null });

		const what = args.skipShadow === true
			? "已显式跳过隔离预演（--skip-shadow）"
			: "先在隔离环境预演新版本（正式引擎此时不停，预演失败/超时就不会停引擎）";
		console.log(
			`已开始升级到 ${state.targetVersion}：${what}${bypassNote}；${args.noRestart ? "只装不重启（你稍后自己重启引擎生效）" : "通过后停引擎安装并重启（3080 会短暂不可用）"}；日志：${workerLog}`
		);
		console.log("进度：dsh-drydock-update --status（结束后可见回执：版本 / 停机时长 / 回滚点）");
		return 0;
	}

	// ── --rollback ──────────────────────────────────────────
	if (args.rollback) {
		const state = loadState();
		const version = state?.currentVersion ?? currentVersion;
		const rollbackProfileDir = state?.profileDir ?? profileDir;
		const r = await runWorker({
			// form 用**实测/画像**的结果（旧实现写死 "web"）——桌面形态下 canSelfApply 判定会因此走错分支
			state: { ...(state ?? {}), form, stagedFile: `${PKG_NAME}@${version}`, currentVersion: currentVersion, targetVersion: version },
			dshHome,
			profileDir: rollbackProfileDir,
			dshCmd: args.dsh,
			// 回滚是**救援**路径：不预演、不等 turn、不写升级回执（否则会覆盖「上次升级」的证据）
			deps: { ...engineDeps({ startEngine, stopEngine, waitForEngine, engineHealth, port: resolveEnginePort(rollbackProfileDir) }), skipShadow: true, forceRestart: true, receiptMode: "none" },
			log: (line) => console.log(line)
		});
		console.log(r.ok ? `已回滚到 ${version}` : `回滚失败：${r.message}`);
		return r.ok ? 0 : 1;
	}

	// ── --worker（内部）────────────────────────────────────
	if (args.worker) {
		// 1.2.4：Windows 走 WMI 拉起（无 stdout 继承）→ worker 自己把日志写进 --log 文件。
		let workerLogFd = null;
		if (typeof args.log === "string" && args.log !== "") {
			try {
				mkdirSync(dirname(args.log), { recursive: true });
				// 1.2.5（P2-6/W-10）：日志只追加不轮转，每次升级都往同一个文件里叠；
				// 超过 256KiB 就先滚成 `.1`（只留一份）再开新文件。
				try {
					if (existsSync(args.log) && statSync(args.log).size > 256 * 1024) {
						const rotated = `${args.log}.1`;
						if (existsSync(rotated)) rmSync(rotated, { force: true });
						renameSync(args.log, rotated);
					}
				} catch {
					/* 轮转失败不阻塞升级 */
				}
				workerLogFd = openSync(args.log, "a");
			} catch {
				workerLogFd = null;
			}
		}
		const emit = (line) => {
			if (workerLogFd !== null) {
				try {
					writeSync(workerLogFd, `${line}\n`);
				} catch {
					/* 日志写入失败不影响升级流程 */
				}
				return;
			}
			console.log(line);
		};
		const state = loadState();
		// 1.2.5（P1-7/W-3）：worker 也持同一把更新锁（接管 `--now` 进程留下的锁）；
		// 另一个活 worker / 活跃 CLI 存在时，第二个 worker 直接退出，不并发停引擎装包。
		const lock = acquireSelfUpdateLock({ dshHome, role: "worker", pid: process.pid, target: state?.targetVersion ?? null });
		if (!lock.ok) {
			emit(lock.message);
			return 1;
		}
		try {
			if (state?.stale === true) {
				emit(`状态已过期（目标 ≤ 已装 ${currentVersion}），worker 跳过`);
				return 0;
			}
			if (state === null) {
				emit("worker：没有待处理更新，退出");
				return 1;
			}
			const workerProfileDir = state.profileDir ?? profileDir;
			const r = await runWorker({
				state,
				dshHome,
				profileDir: workerProfileDir,
				dshCmd: state.dshCmd ?? args.dsh,
				deps: {
					...engineDeps({ startEngine, stopEngine, waitForEngine, engineHealth, noRestart: args.noRestart || state.noRestart === true, port: resolveEnginePort(workerProfileDir) }),
					// B2：--now 把决策写进状态，detached worker 只能从这里读（进程边界）
					// 1.2.5 安全修复 B-02：跳过预演只认 worker 本次的显式 `--skip-shadow`，
					// 不再读持久化 state.skipShadow（同用户可改的 JSON 不能授权跳门禁）。
					skipShadow: args.skipShadow === true,
					forceRestart: args.forceRestart || state.forceRestart === true,
					shadowTimeoutMs: DEFAULT_SHADOW_TIMEOUT_MS,
					// 1.2.5（P1-1/W-1）：--already-tested 保留兼容；worker 侧已不再据此跳过 Phase 1（B-02）。
					alreadyTested: args.alreadyTested === true
				},
				log: emit
			});
			const summary = r.ok ? `✓ ${r.message}` : `✘ ${r.message}`;
			emit(summary);
			if (r.receipt) {
				const receiptLine = `回执：${r.receipt.from} → ${r.receipt.to}，停机 ${(Number(r.receipt.downtimeMs ?? 0) / 1000).toFixed(1)}s，回滚点 ${r.receipt.rollback?.applied ? r.receipt.rollback.to : r.receipt.from}（${r.receipt.id}）`;
				emit(receiptLine);
			}
			return r.ok ? 0 : 1;
		} finally {
			releaseSelfUpdateLock({ dshHome, pid: process.pid });
		}
	}

	// ── --accept-local ──────────────────────────────────────
	if (typeof args.acceptLocal === "string") {
		const cand = await localCandidate({ file: args.acceptLocal, name: PKG_NAME, currentVersion, form, acceptLocal: true, dshHome });
		if (!cand.ok) {
			console.error(cand.message);
			return 1;
		}
		const state = {
			phase: "pending",
			name: PKG_NAME,
			form,
			channel: distTagForForm(form),
			currentVersion,
			targetVersion: cand.target.version,
			stagedFile: resolve(args.acceptLocal),
			integrity: null,
			registry: null,
			source: "local-file",
			fetchedAt: new Date().toISOString(),
			dshHome,
			profileDir
		};
		const wrote = writeState(state, { dshHome });
		if (!wrote.ok) {
			console.error(`无法写入更新状态：${wrote.error}`);
			return 1;
		}
		out(
			args.json,
			{ dshHome, profileDir, form, currentVersion, channel: state.channel, canApply: canSelfApply(form), state, prompt: promptText(state, { canApply: canSelfApply(form) }) },
			`${cand.message}\n\n${promptText(state, { canApply: canSelfApply(form) })}`
		);
		return 0;
	}

	// ── --check / --fetch（不指定时默认 --check）────────────
	const checked = await checkForUpdate({ name: PKG_NAME, currentVersion, form, registry: args.registry, allowDowngrade: args.force });
	if (!args.fetch) {
		if (args.json) console.log(JSON.stringify({ dshHome, profileDir, form, formSource, currentVersion, ...checked }, null, 2));
		else console.log(`${checked.ok ? "有更新" : "无更新"}：${checked.message}`);
		return checked.ok ? 0 : 0;
	}
	if (!checked.ok) {
		console.log(`没有可更新的版本：${checked.message}`);
		return 0;
	}

	console.log(`发现新版本：${checked.message}`);
	console.log(`  权威源：${args.registry}`);
	console.log(`  tarball：${checked.target.tarball}`);
	console.log(`  摘要：${checked.target.integrity.slice(0, 32)}…`);
	const staged = await stageCandidate({ candidate: checked, dshHome, log: (line) => console.log(`  ${line}`) });
	if (!staged.ok) {
		console.error(`下载/校验失败：${staged.message}`);
		return 1;
	}
	const state = {
		phase: "pending",
		name: PKG_NAME,
		form,
		channel: checked.channel,
		currentVersion,
		targetVersion: checked.target.version,
		stagedFile: staged.file,
		integrity: checked.target.integrity,
		tarball: checked.target.tarball,
		registry: args.registry,
		source: "registry",
		fetchedAt: new Date().toISOString(),
		dshHome,
		profileDir
	};
	const wrote = writeState(state, { dshHome });
	if (!wrote.ok) {
		console.error(`无法写入更新状态：${wrote.error}`);
		return 1;
	}
	out(
		args.json,
		{ dshHome, profileDir, form, currentVersion, channel: state.channel, canApply: canSelfApply(form), state, prompt: promptText(state, { canApply: canSelfApply(form) }) },
		`${staged.message}\n\n${promptText(state, { canApply: canSelfApply(form) })}`
	);
	return 0;
}

// 仅在被直接执行时跑 main()：`test/test-self-update.mjs` 会 import 本文件的 `parseArgs` 做参数断言，
// 被 import 时**不能**执行任何命令、不能 exit。
export { parseArgs };

const invokedDirectly = (() => {
	try {
		return resolve(process.argv[1] ?? "") === resolve(fileURLToPath(import.meta.url));
	} catch {
		return true;
	}
})();

if (invokedDirectly) {
	main()
		.then((code) => process.exit(code))
		.catch((error) => {
			console.error(`自更新失败：${error instanceof Error ? error.stack ?? error.message : String(error)}`);
			process.exit(1);
		});
}
