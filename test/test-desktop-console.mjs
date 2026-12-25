import {listenTest} from "./dd13-loopback.mjs";
// test/test-desktop-console.mjs — 1.3.0 P5 桌面控制面（desktop profile 引擎托管 + 运行中/持锁只读）
//
// 覆盖：
//   §1 lib/desktop-console.mjs 判定纯函数（只认目录名 desktop；桌面应用运行中 或 lock 存在 或 探测失败 → 只读）
//   §2 3081（open-boot）desktop 持锁：读接口/verify/preview 可用；引擎启停/重启与所有写入口 409，0 写盘
//   §3 3081 函数级兜底：boot / runWatchdogStart / restartEngine / spawnBootWindow / setBundleEnabled / updatePackage / uninstallPackageTransactional
//   §4 3081 web 回归：lock 文件不误伤 web；fix / 插件启停照旧可用
//   §5 3081 desktop 解锁（无 lock 且未探测到桌面应用）：允许离线 profile 写操作，引擎生命周期仍被托管（409）
//   §6 3082 子进程（bin/rescue-daemon.mjs）：desktop 持锁只读、引擎入口 409、serverLog 不写 profile
//   §7 3081 子进程：POST /api/launcher/stop 持锁 409 且服务不死（避免进程内测试被误退出）
//   §8 子进程（DSH_DRYDOCK_TEST_DESKTOP_RUNNING=1）：无 lock 但桌面应用运行中 → 3081/3082 只读、写入口 409、0 写盘
//
// 全部离线：临时 DSH_HOME / profile，不碰 ~/.dsh 与已装 profile；不启动任何引擎子进程。
// 1.3.0 P5 修正：官方桌面运行时不常驻 profiles/desktop/lock（写操作期间才临时持锁），
// 因此「运行中」= lock 存在 || 同步探测到桌面应用进程（探测失败按只读 fail-closed）。
// 测试用 DSH_DRYDOCK_TEST_DESKTOP_RUNNING=0|1 覆盖进程探测，不依赖本机是否真的开着桌面应用。

import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TMP_BASE = (() => { try { return realpathSync.native(tmpdir()); } catch { return tmpdir(); } })();
const root = mkdtempSync(join(TMP_BASE, "drydock-desktop-console-"));

async function freePort() {
	const server = createServer();
	const port = await listenTest(server);
	await new Promise(done => server.close(done));
	return port;
}

// 隔离环境（必须在动态 import 之前设置：open-boot / rescue-daemon 在模块加载时读端口）
const [enginePort, portDesktop, portWeb, portUnlocked, rescuePort, portSub, portRun3081, portRun3082] = await Promise.all([
	freePort(), freePort(), freePort(), freePort(), freePort(), freePort(), freePort(), freePort()
]);
process.env.DSH_HOME = join(root, "home");
process.env.DSH_PM_NO_SCRIPTS = "1";
process.env.DSH_DRYDOCK_NO_HOST_PROBE = "1";
process.env.DSH_DRYDOCK_NO_UPDATE_PROMPT = "1";
process.env.DSH_PM_RUN_KEY = "drydock-desktop-console-test";
process.env.DSH_ENGINE_PORT = String(enginePort);
process.env.DSH_LAUNCHER_PORT = String(portDesktop);
process.env.DSH_RESCUE_PORT = String(rescuePort);
// 测试基线：确定性「桌面应用未运行」（否则真机开着桌面应用时，无 lock 的可写用例会全部变只读）；
// 需要「运行中」语义的用例在子进程里显式传 DSH_DRYDOCK_TEST_DESKTOP_RUNNING=1。
process.env.DSH_DRYDOCK_TEST_DESKTOP_RUNNING = "0";

const { default: assert } = await import("node:assert/strict");
const {
	DESKTOP_LOCKED_CODE, DESKTOP_MANAGED_CODE, desktopConsoleStatus, desktopLockPath,
	detectPosixDesktopProcess, detectWindowsDesktopProcess, engineManagementBlock, isDesktopLocked, isDesktopProfile,
	probeDesktopApp, profileWriteBlock, resetDesktopProbeCache, TEST_DESKTOP_RUNNING_ENV
} = await import("../lib/desktop-console.mjs");
const openBoot = await import("../bin/open-boot.mjs");
const { boot, parseArgs, restartEngine, runWatchdogStart, setBundleEnabled, spawnBootWindow, startServer, uninstallPackageTransactional, updatePackage } = openBoot;
const { fixProfile, verifyProfile } = await import("../lib/preflight.mjs");

const children = [];
let total = 0;
let failed = 0;
async function check(name, fn) {
	total += 1;
	try {
		const detail = await fn();
		console.log(`PASS ${name}${detail ? ` — ${detail}` : ""}`);
	} catch (error) {
		failed += 1;
		console.error(`FAIL ${name}\n    原因：${error instanceof Error ? error.message : String(error)}`);
	}
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeProfile(base, name, { bundles = ["missing-bundle-x", "other-plugin"], lock = true, patch = "[]\n" } = {}) {
	const dir = join(base, "profiles", name);
	mkdirSync(join(dir, "node_modules"), { recursive: true });
	writeFileSync(join(dir, "package.json"), JSON.stringify({
		name: `fixture-${name}`, version: "1.0.0", dependencies: {},
		dsh: { profile: { bundles } }
	}, null, 2) + "\n", "utf8");
	writeFileSync(join(dir, "cordis.patch.yml"), patch, "utf8");
	if (lock) writeFileSync(join(dir, "lock"), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + "\n", "utf8");
	return dir;
}

function treeHash(dir) {
	if (!existsSync(dir)) return "missing";
	const hash = createHash("sha256");
	const walk = (current, rel) => {
		for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			const abs = join(current, entry.name);
			const relPath = rel ? `${rel}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				hash.update(`D:${relPath}\n`);
				walk(abs, relPath);
			} else if (entry.isFile()) {
				const buf = readFileSync(abs);
				hash.update(`F:${relPath}:${buf.length}\n`);
				hash.update(buf);
			}
		}
	};
	walk(dir, "");
	return hash.digest("hex");
}

async function waitHttp(url, timeoutMs = 15000) {
	const deadline = Date.now() + timeoutMs;
	let lastError = null;
	while (Date.now() < deadline) {
		try {
			const res = await fetch(url);
			if (res.status < 500) return res;
			lastError = new Error(`HTTP ${res.status}`);
		} catch (error) { lastError = error; }
		await sleep(120);
	}
	throw new Error(`等待 ${url} 超时：${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

async function tokenOf(base, pagePath) {
	const html = await (await fetch(`${base}${pagePath}`)).text();
	const token = /<meta name="dsh-pm-token" content="([^"]+)"/.exec(html)?.[1] ?? "";
	if (token === "") throw new Error(`${pagePath} 页面缺少 dsh-pm-token meta`);
	return token;
}

async function api(base, path, { method = "GET", token = null, body, origin = base } = {}) {
	const headers = {};
	if (method !== "GET") {
		headers["Content-Type"] = "application/json";
		if (origin !== null) headers.Origin = origin;
	}
	if (token) headers["X-DSH-PM-Token"] = token;
	const res = await fetch(`${base}${path}`, {
		method, headers,
		body: method === "GET" ? undefined : body === undefined ? "{}" : JSON.stringify(body)
	});
	const text = await res.text();
	let json = null;
	try { json = JSON.parse(text); } catch { /* 非 JSON */ }
	return { status: res.status, json, text };
}

function assertManaged(step, body) {
	assert.equal(step.status, 409, `${step.text.slice(0, 200)}`);
	assert.equal(step.json?.ok, false, step.text.slice(0, 200));
	assert.equal(step.json?.code, DESKTOP_MANAGED_CODE, step.text.slice(0, 200));
	assert.equal(step.json?.desktop, true, step.text.slice(0, 200));
	assert.match(String(step.json?.error ?? step.json?.message ?? ""), /桌面/, step.text.slice(0, 200));
}

function assertLocked(step, body) {
	assert.equal(step.status, 409, `${step.text.slice(0, 200)}`);
	assert.equal(step.json?.ok, false, step.text.slice(0, 200));
	assert.equal(step.json?.code, DESKTOP_LOCKED_CODE, step.text.slice(0, 200));
	assert.equal(step.json?.readOnly, true, step.text.slice(0, 200));
	assert.match(String(step.json?.error ?? step.json?.message ?? ""), /持锁|退出/, step.text.slice(0, 200));
}

function spawnServer(script, args, extraEnv = {}) {
	// stdio: "ignore"：受限沙箱下 Node 的管道捕获会 EPERM（文档明确的边界）；被断言的输出一律走 HTTP。
	const child = spawn(process.execPath, [join(ROOT, "bin", script), ...args], {
		env: { ...process.env, ...extraEnv }, stdio: "ignore", windowsHide: true
	});
	children.push(child);
	return child;
}

async function stopChild(child) {
	if (!child || child.exitCode !== null) return;
	await new Promise((resolveExit) => {
		const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* ignore */ } resolveExit(); }, 3000);
		child.once("exit", () => { clearTimeout(timer); resolveExit(); });
		try { child.kill(); } catch { clearTimeout(timer); resolveExit(); }
	});
}

try {
	// ───────────────────────────────────────── §1 判定纯函数
	const unitBase = join(root, "unit");
	const unitDesktop = join(unitBase, "profiles", "desktop");
	const unitWeb = join(unitBase, "profiles", "web");
	const unitClone = join(unitBase, "profiles", "desktop-verify");
	mkdirSync(unitDesktop, { recursive: true });
	mkdirSync(unitWeb, { recursive: true });
	mkdirSync(unitClone, { recursive: true });
	writeFileSync(join(unitWeb, "lock"), "{}\n", "utf8");
	writeFileSync(join(unitClone, "lock"), "{}\n", "utf8");

	await check("§1-01 isDesktopProfile：只认目录名 desktop（大小写不敏感；克隆/后缀名不算）", () => {
		assert.equal(isDesktopProfile(unitDesktop), true);
		assert.equal(isDesktopProfile(unitDesktop + "/"), true);
		assert.equal(isDesktopProfile(join(unitBase, "profiles", "Desktop")), true);
		assert.equal(isDesktopProfile(unitWeb), false);
		assert.equal(isDesktopProfile(unitClone), false);
		assert.equal(isDesktopProfile(join(unitBase, "my-desktop")), false);
		assert.equal(isDesktopProfile(""), false);
		assert.equal(isDesktopProfile(null), false);
		assert.equal(isDesktopProfile(undefined), false);
		assert.equal(desktopLockPath(unitWeb), null);
		assert.equal(desktopLockPath(unitDesktop), join(unitDesktop, "lock"));
		return "desktop/Desktop 命中；web/desktop-verify/my-desktop/空值不命中";
	});

	await check("§1-02 isDesktopLocked：无 lock → false；有 lock → true；非 desktop 即使有 lock → false", () => {
		assert.equal(isDesktopLocked(unitDesktop), false);
		writeFileSync(join(unitDesktop, "lock"), "{}\n", "utf8");
		assert.equal(isDesktopLocked(unitDesktop), true);
		assert.equal(isDesktopLocked(unitWeb), false);
		assert.equal(isDesktopLocked(unitClone), false);
		const st = desktopConsoleStatus(unitDesktop);
		assert.deepEqual(
			{ desktop: st.desktop, managed: st.managed, locked: st.locked, readOnly: st.readOnly, lockPath: st.lockPath },
			{ desktop: true, managed: true, locked: true, readOnly: true, lockPath: join(unitDesktop, "lock") }
		);
		const stWeb = desktopConsoleStatus(unitWeb);
		assert.equal(stWeb.desktop, false);
		assert.equal(stWeb.managed, false);
		assert.equal(stWeb.locked, false);
		assert.equal(stWeb.lockPath, null);
		return "desktop+lock = locked/readOnly；web+lock 不误判";
	});

	await check("§1-03 engineManagementBlock：web → null；desktop（持锁/解锁）都返回 409 desktop-managed 中文说明", () => {
		assert.equal(engineManagementBlock(unitWeb, "启动引擎"), null);
		const locked = engineManagementBlock(unitDesktop, "启动引擎");
		assert.equal(locked.ok, false);
		assert.equal(locked.code, DESKTOP_MANAGED_CODE);
		assert.equal(locked.status, 409);
		assert.equal(locked.desktop, true);
		assert.equal(locked.locked, true);
		assert.match(locked.message, /桌面/);
		assert.match(locked.message, /启动引擎/);
		assert.match(locked.message, /未启动、未停止、未重启/);
		rmSync(join(unitDesktop, "lock"));
		const unlocked = engineManagementBlock(unitDesktop, "停止引擎");
		assert.equal(unlocked.code, DESKTOP_MANAGED_CODE);
		assert.equal(unlocked.locked, false);
		assert.match(unlocked.message, /停止引擎/);
		return "desktop 持锁/解锁都拦截；web 原样放行";
	});

	await check("§1-04 profileWriteBlock：web+lock → null；desktop 无 lock → null；desktop+lock → 409 desktop-locked readOnly", () => {
		assert.equal(profileWriteBlock(unitWeb, "修改"), null);
		assert.equal(profileWriteBlock(unitClone, "修改"), null);
		assert.equal(profileWriteBlock(unitDesktop, "修改"), null);
		writeFileSync(join(unitDesktop, "lock"), "{}\n", "utf8");
		const block = profileWriteBlock(unitDesktop, "修复引擎配置");
		assert.equal(block.ok, false);
		assert.equal(block.code, DESKTOP_LOCKED_CODE);
		assert.equal(block.status, 409);
		assert.equal(block.readOnly, true);
		assert.match(block.message, /持锁/);
		assert.match(block.message, /修复引擎配置/);
		assert.match(block.message, /退出/);
		rmSync(join(unitDesktop, "lock"));
		return "web/clone 不受 lock 影响；desktop 无 lock 放行";
	});

	await check("§1-05 环境变量=1 且无 lock：判运行中只读（appRunning=true/lockPresent=false/failClosed=false），写闸 409，引擎仍 desktop-managed", () => {
		process.env[TEST_DESKTOP_RUNNING_ENV] = "1";
		try {
			assert.equal(existsSync(join(unitDesktop, "lock")), false);
			assert.equal(isDesktopLocked(unitDesktop), true);
			const st = desktopConsoleStatus(unitDesktop);
			assert.deepEqual(
				{
					desktop: st.desktop, managed: st.managed, locked: st.locked, readOnly: st.readOnly,
					appRunning: st.appRunning, lockPresent: st.lockPresent, lockError: st.lockError,
					probeSource: st.probeSource, probeError: st.probeError, probeFailed: st.probeFailed, failClosed: st.failClosed
				},
				{
					desktop: true, managed: true, locked: true, readOnly: true,
					appRunning: true, lockPresent: false, lockError: null,
					probeSource: "test-env", probeError: null, probeFailed: false, failClosed: false
				}
			);
			assert.equal(st.lockPath, join(unitDesktop, "lock"));
			assert.equal(st.checkedAt > 0, true);
			const block = profileWriteBlock(unitDesktop, "修改 profile");
			assert.equal(block.ok, false);
			assert.equal(block.code, DESKTOP_LOCKED_CODE);
			assert.equal(block.status, 409);
			assert.equal(block.readOnly, true);
			assert.equal(block.appRunning, true);
			assert.equal(block.lockPresent, false);
			assert.equal(block.failClosed, false);
			assert.equal(block.probeSource, "test-env");
			assert.match(block.message, /桌面应用进程正在运行/);
			assert.match(block.message, /退出/);
			assert.doesNotMatch(block.message, /持锁/);
			const managed = engineManagementBlock(unitDesktop, "重启引擎");
			assert.equal(managed.code, DESKTOP_MANAGED_CODE);
			assert.equal(managed.appRunning, true);
			assert.equal(managed.lockPresent, false);
			assert.match(managed.message, /重启引擎/);
			return "running/no-lock → 只读 409";
		} finally {
			process.env[TEST_DESKTOP_RUNNING_ENV] = "0";
		}
	});

	await check("§1-06 环境变量=0：无 lock 放行；有 lock 仅按「持锁」只读（appRunning=false/lockPresent=true/failClosed=false）", () => {
		const unlocked = desktopConsoleStatus(unitDesktop);
		assert.equal(unlocked.locked, false);
		assert.equal(unlocked.appRunning, false);
		assert.equal(unlocked.lockPresent, false);
		assert.equal(unlocked.probeSource, "test-env");
		assert.equal(unlocked.failClosed, false);
		assert.equal(profileWriteBlock(unitDesktop, "修改"), null);
		writeFileSync(join(unitDesktop, "lock"), "{}\n", "utf8");
		const st = desktopConsoleStatus(unitDesktop);
		assert.equal(st.locked, true);
		assert.equal(st.appRunning, false);
		assert.equal(st.lockPresent, true);
		assert.equal(st.lockError, null);
		assert.equal(st.probeError, null);
		assert.equal(st.failClosed, false);
		const block = profileWriteBlock(unitDesktop, "修复");
		assert.equal(block.code, DESKTOP_LOCKED_CODE);
		assert.equal(block.appRunning, false);
		assert.equal(block.lockPresent, true);
		assert.equal(block.failClosed, false);
		assert.match(block.message, /持锁/);
		assert.doesNotMatch(block.message, /进程正在运行/);
		rmSync(join(unitDesktop, "lock"));
		return "lock only → 只读；无 lock → 放行";
	});

	await check("§1-07 非 desktop（web/clone）即使环境变量=1 也不探测、不拦截（probeSource=not-desktop）", () => {
		process.env[TEST_DESKTOP_RUNNING_ENV] = "1";
		try {
			for (const dir of [unitWeb, unitClone]) {
				assert.equal(isDesktopLocked(dir), false);
				assert.equal(profileWriteBlock(dir, "修改"), null);
				const st = desktopConsoleStatus(dir);
				assert.equal(st.desktop, false);
				assert.equal(st.managed, false);
				assert.equal(st.locked, false);
				assert.equal(st.readOnly, false);
				assert.equal(st.appRunning, false);
				assert.equal(st.lockPresent, false);
				assert.equal(st.probeSource, "not-desktop");
				assert.equal(st.probeError, null);
				assert.equal(st.probeFailed, false);
				assert.equal(st.failClosed, false);
				assert.equal(st.checkedAt, null);
				assert.equal(st.lockPath, null);
			}
			assert.equal(engineManagementBlock(unitWeb), null);
			return "web/clone 不命中";
		} finally {
			process.env[TEST_DESKTOP_RUNNING_ENV] = "0";
		}
	});

	await check("§1-08 探测失败 fail-closed：无 lock 也判只读（appRunning=null/probeFailed/failClosed），写闸 409 说明探测失败", () => {
		const probe = () => ({ running: null, source: "unit-probe", error: "模拟 tasklist 不可用", checkedAt: 1 });
		const st = desktopConsoleStatus(unitDesktop, { probe });
		assert.equal(st.locked, true);
		assert.equal(st.readOnly, true);
		assert.equal(st.appRunning, null);
		assert.equal(st.lockPresent, false);
		assert.equal(st.probeFailed, true);
		assert.equal(st.failClosed, true);
		assert.equal(st.probeError, "模拟 tasklist 不可用");
		assert.equal(st.probeSource, "unit-probe");
		assert.equal(isDesktopLocked(unitDesktop, { probe }), true);
		const blocked = profileWriteBlock(unitDesktop, "修复", { probe });
		assert.equal(blocked.ok, false);
		assert.equal(blocked.code, DESKTOP_LOCKED_CODE);
		assert.equal(blocked.appRunning, null);
		assert.equal(blocked.lockPresent, false);
		assert.equal(blocked.failClosed, true);
		assert.match(blocked.message, /探测失败/);
		assert.match(blocked.message, /只读/);
		assert.match(blocked.message, /模拟 tasklist 不可用/);
		const managed = engineManagementBlock(unitDesktop, "启动", { probe });
		assert.equal(managed.code, DESKTOP_MANAGED_CODE);
		assert.equal(managed.failClosed, true);
		assert.equal(managed.appRunning, null);
		assert.equal(engineManagementBlock(unitWeb, "启动", { probe }), null);
		return "probe 失败 → 只读（fail-closed）";
	});

	await check("§1-09 进程输出解析：Windows tasklist CSV 只认桌面进程名；POSIX 命中应用 comm/args，排除自身/drydock 脚本/解释器文本", () => {
		assert.equal(detectWindowsDesktopProcess('"DeepSeek Harness.exe","1234","Console","1","120,000 K"\r\n"node.exe","1","Console","1","10 K"\r\n'), true);
		assert.equal(detectWindowsDesktopProcess('"DEEPSEEK HARNESS.EXE","1","Console","1","5 K"'), true);
		assert.equal(detectWindowsDesktopProcess('"node.exe","1","Console","1","10 K"\n"tasklist.exe","2","Console","1","5 K"'), false);
		assert.equal(detectWindowsDesktopProcess('"DeepSeek Harness.exe.bak","1","Console","1","5 K"'), false);
		assert.equal(detectWindowsDesktopProcess(""), false);
		assert.equal(detectPosixDesktopProcess(
			new Map([["424242", "DeepSeek Harness"]]),
			new Map([["424242", "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness"]]),
		), true);
		// drydock 自己的脚本/子进程即使命令行带 profile 路径也不算
		assert.equal(detectPosixDesktopProcess(
			new Map([["424243", "node"]]),
			new Map([["424243", "node /opt/dsh/bin/open-boot.mjs --profile /x/profiles/desktop"]]),
		), false);
		// 文本工具/外壳的参数里出现关键词也不算
		assert.equal(detectPosixDesktopProcess(
			new Map([["424244", "zsh"]]),
			new Map([["424244", 'grep -i "DeepSeek Harness" /tmp/log']]),
		), false);
		assert.equal(detectPosixDesktopProcess(
			new Map([["424245", "python3"]]),
			new Map([["424245", "python3 -c print('deepseek-harness')"]]),
		), false);
		// Electron 壳 + bundle 路径 / dsh-desktop-host 命中
		assert.equal(detectPosixDesktopProcess(
			new Map([["424246", "electron"]]),
			new Map([["424246", "electron /opt/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness"]]),
		), true);
		assert.equal(detectPosixDesktopProcess(
			new Map([["424247", "sh"]]),
			new Map([["424247", "sh /opt/dsh/bin/dsh-desktop-host --port 1"]]),
		), true);
		// 自身 pid 不误判（即使 comm 恰好是桌面名，比如将来测试进程被改名）
		assert.equal(detectPosixDesktopProcess(
			new Map([[String(process.pid), "DeepSeek Harness"]]),
			new Map([[String(process.pid), "DeepSeek Harness"]]),
		), false);
		return "CSV/ps 解析正确";
	});

	await check("§1-10 probeDesktopApp：环境变量 0/1 覆盖且绕缓存（source=test-env）；resetDesktopProbeCache 可调用", () => {
		const yes = probeDesktopApp({ env: { [TEST_DESKTOP_RUNNING_ENV]: "1" }, now: () => 123, cache: false });
		assert.deepEqual(
			{ running: yes.running, source: yes.source, error: yes.error, checkedAt: yes.checkedAt },
			{ running: true, source: "test-env", error: null, checkedAt: 123 }
		);
		const no = probeDesktopApp({ env: { [TEST_DESKTOP_RUNNING_ENV]: "0" }, now: () => 456, cache: true });
		assert.equal(no.running, false);
		assert.equal(no.source, "test-env");
		assert.equal(no.checkedAt, 456);
		resetDesktopProbeCache();
		return "env 覆盖生效";
	});

	// ───────────────────────────────────────── §2 3081 desktop 持锁
	const desktopDir = makeProfile(join(root, "locked"), "desktop", { bundles: ["missing-bundle-x", "other-plugin"] });
	const desktopBefore = treeHash(desktopDir);
	startServer(parseArgs(["--port", String(portDesktop), "--profile", desktopDir, "--no-window"]));
	const base = `http://127.0.0.1:${portDesktop}`;
	await waitHttp(`${base}/api/status`);
	const token = await tokenOf(base, "/rescue");

	await check("§2-01 GET /api/status：desktop.managed/locked/readOnly 均为 true，引擎端口未监听", async () => {
		const r = await api(base, "/api/status");
		assert.equal(r.status, 200);
		assert.equal(r.json.desktop?.desktop, true);
		assert.equal(r.json.desktop?.managed, true);
		assert.equal(r.json.desktop?.locked, true);
		assert.equal(r.json.desktop?.readOnly, true);
		assert.equal(r.json.desktop?.lockPath, join("<profile>", "lock")); // 合并 1.2.6 后 /api/status 路径打码（G1 status-paths）
		assert.equal(r.json.engineUp, false);
		return `desktop=${JSON.stringify({ managed: r.json.desktop.managed, locked: r.json.desktop.locked })}`;
	});

	await check("§2-02 GET /rescue、/preview、/plugins 页面 200；preview meta 保留", async () => {
		for (const path of ["/rescue", "/preview", "/plugins"]) {
			const res = await fetch(`${base}${path}`);
			assert.equal(res.status, 200, path);
		}
		const previewHtml = await (await fetch(`${base}/preview`)).text();
		assert.match(previewHtml, /name="dsh-preview"/);
		return "三个页面 200";
	});

	await check("§2-03 GET /rescue/api/verify 只读诊断仍可用（healthy=false 透出缺失 bundle）", async () => {
		const r = await api(base, "/rescue/api/verify");
		assert.equal(r.status, 200, r.text.slice(0, 200));
		assert.equal(r.json.ok, true);
		assert.equal(r.json.healthy, false);
		assert.ok(Array.isArray(r.json.issues));
		return `issues=${r.json.issues.length}`;
	});

	await check("§2-04 写接口防护不变：缺令牌 401、跨源 403（/api/boot）", async () => {
		const noToken = await api(base, "/api/boot", { method: "POST", token: null, body: {} });
		assert.equal(noToken.status, 401, noToken.text.slice(0, 200));
		const evilOrigin = await api(base, "/api/boot", { method: "POST", token, body: {}, origin: "http://evil.example" });
		assert.equal(evilOrigin.status, 403, evilOrigin.text.slice(0, 200));
		return "401/403";
	});

	await check("§2-05 POST /api/boot → 409 desktop-managed（零写入、不写 engine-intent）", async () => {
		const r = await api(base, "/api/boot", { method: "POST", token, body: {} });
		assertManaged(r);
		assert.equal(existsSync(join(desktopDir, ".drydock", "engine-intent.json")), false);
		return r.json.code;
	});

	await check("§2-06 POST /rescue/api/start、/stop、/restart → 409 desktop-managed", async () => {
		for (const path of ["/rescue/api/start", "/rescue/api/stop", "/rescue/api/restart"]) {
			const r = await api(base, path, { method: "POST", token, body: {} });
			assertManaged(r, path);
		}
		assert.equal(existsSync(join(desktopDir, ".drydock", "engine-intent.json")), false);
		return "3/3 拦截";
	});

	await check("§2-07 POST /plugins/api/engine/restart → 409 desktop-managed", async () => {
		const r = await api(base, "/plugins/api/engine/restart", { method: "POST", token, body: {} });
		assertManaged(r);
		return r.json.code;
	});

	await check("§2-08 POST /rescue/api/fix → 409 desktop-locked（不修 profile）", async () => {
		const r = await api(base, "/rescue/api/fix", { method: "POST", token, body: {} });
		assertLocked(r);
		return r.json.code;
	});

	await check("§2-09 POST /rescue/api/backup-restore → 409 desktop-locked（拦在探测/拉起之前）", async () => {
		const r = await api(base, "/rescue/api/backup-restore", { method: "POST", token, body: {} });
		assertLocked(r);
		return r.json.code;
	});

	await check("§2-10 POST /plugins/api/bundles（启用/禁用）→ 409 desktop-locked", async () => {
		const r = await api(base, "/plugins/api/bundles", { method: "POST", token, body: { action: "disable", name: "other-plugin" } });
		assertLocked(r);
		return r.json.code;
	});

	await check("§2-11 POST /plugins/api/update → 409 desktop-locked（不进单飞/pnpm）", async () => {
		const r = await api(base, "/plugins/api/update", { method: "POST", token, body: { name: "other-plugin" } });
		assertLocked(r);
		return r.json.code;
	});

	await check("§2-12 POST /plugins/api/uninstall → 409 desktop-locked（不进入卸载事务）", async () => {
		const r = await api(base, "/plugins/api/uninstall", { method: "POST", token, body: { name: "other-plugin" } });
		assertLocked(r);
		return r.json.code;
	});

	await check("§2-13 POST /api/launcher/stop → 409 desktop-locked（不退出、不删 pid）", async () => {
		const r = await api(base, "/api/launcher/stop", { method: "POST", token, body: {} });
		assertLocked(r);
		await sleep(1300);
		const again = await api(base, "/api/status");
		assert.equal(again.status, 200, "launcher 收到 stop 后不应退出");
		return "409 且服务仍在";
	});

	await check("§2-14 POST /preview/api/fix 演习仍可用：preview/applied=false/plan 含 quarantine-bundle", async () => {
		const r = await api(base, "/preview/api/fix", { method: "POST", token, body: {} });
		assert.equal(r.status, 200, r.text.slice(0, 200));
		assert.equal(r.json.preview, true);
		assert.equal(r.json.applied, false);
		assert.ok(Array.isArray(r.json.plan));
		assert.ok(r.json.plan.some((item) => item.action === "quarantine-bundle"));
		return `plan=${r.json.plan.length} 项`;
	});

	await check("§2-15 以上全部请求之后 desktop profile 哈希 0 变化（无 lock 外任何文件/日志落盘）", () => {
		assert.equal(treeHash(desktopDir), desktopBefore);
		assert.equal(existsSync(join(desktopDir, "rescue-daemon-server.log")), false);
		assert.equal(existsSync(join(desktopDir, "open-boot.log")), false);
		return "0 变化";
	});

	await check("§2-16 函数级兜底：setBundleEnabled / updatePackage / uninstallPackageTransactional 对持锁 desktop 返回 desktop-locked", async () => {
		const r1 = setBundleEnabled(desktopDir, "other-plugin", false);
		assert.equal(r1.ok, false);
		assert.equal(r1.code, DESKTOP_LOCKED_CODE);
		const r2 = await updatePackage(parseArgs(["--profile", desktopDir, "--no-window"]), "other-plugin");
		assert.equal(r2.ok, false);
		assert.equal(r2.code, DESKTOP_LOCKED_CODE);
		const r3 = await uninstallPackageTransactional(parseArgs(["--profile", desktopDir, "--no-window"]), "other-plugin");
		assert.equal(r3.ok, false);
		assert.equal(r3.code, DESKTOP_LOCKED_CODE);
		assert.equal(treeHash(desktopDir), desktopBefore);
		return "3/3 函数级拦截";
	});

	// ───────────────────────────────────────── §3 零 spawn 直达函数
	await check("§3-01 boot()：desktop 直接返回 desktop-managed/shouldOpen=false，onLog 记中文说明，不探端口不写盘", async () => {
		const logs = [];
		const r = await boot(parseArgs(["--profile", desktopDir, "--port", String(portDesktop), "--no-window"]), (m) => logs.push(m));
		assert.equal(r.ok, false);
		assert.equal(r.code, DESKTOP_MANAGED_CODE);
		assert.equal(r.desktop, true);
		assert.equal(r.shouldOpen, false);
		assert.match(r.message, /桌面/);
		assert.ok(logs.length === 1 && /桌面/.test(logs[0]));
		assert.equal(treeHash(desktopDir), desktopBefore);
		return r.code;
	});

	await check("§3-02 runWatchdogStart()：desktop 返回 skipped/decision=null/desktop-managed，不写 watchdog/intent", async () => {
		const r = await runWatchdogStart(parseArgs(["--profile", desktopDir, "--port", String(portDesktop), "--no-window"]));
		assert.equal(r.ok, false);
		assert.equal(r.skipped, true);
		assert.equal(r.decision, null);
		assert.equal(r.code, DESKTOP_MANAGED_CODE);
		assert.match(r.message, /看门狗/);
		assert.equal(treeHash(desktopDir), desktopBefore);
		return r.code;
	});

	await check("§3-03 spawnBootWindow()：desktop 在写 open-boot-window.command/.stderr.log 之前拦截", async () => {
		const r = await spawnBootWindow(parseArgs(["--profile", desktopDir, "--dsh", "dsh", "--port", String(portDesktop)]));
		assert.equal(r.ok, false);
		assert.equal(r.code, DESKTOP_MANAGED_CODE);
		assert.match(r.message, /桌面/);
		assert.equal(existsSync(join(desktopDir, "open-boot-window.command")), false);
		assert.equal(existsSync(join(desktopDir, "open-boot-window.stderr.log")), false);
		assert.equal(treeHash(desktopDir), desktopBefore);
		return r.code;
	});

	await check("§3-04 restartEngine()：desktop 不写 engine-intent、不停旧引擎、不拉新引擎（fake flight 确认 leave 被调）", async () => {
		let left = 0, cleared = 0;
		const flight = { leave() { left += 1; }, clear() { cleared += 1; } };
		const r = await restartEngine(parseArgs(["--profile", desktopDir, "--port", String(portDesktop), "--no-window"]), flight, { entry: "e" });
		assert.equal(r.ok, false);
		assert.equal(r.code, DESKTOP_MANAGED_CODE);
		assert.match(r.message, /桌面/);
		assert.equal(left, 1);
		assert.equal(cleared, 0);
		assert.equal(treeHash(desktopDir), desktopBefore);
		return r.code;
	});

	// ───────────────────────────────────────── §4 3081 web 回归
	const webDir = makeProfile(join(root, "web"), "web", { bundles: ["missing-bundle-x", "other-plugin"], lock: true });
	startServer(parseArgs(["--port", String(portWeb), "--profile", webDir, "--no-window"]));
	const webBase = `http://127.0.0.1:${portWeb}`;
	await waitHttp(`${webBase}/api/status`);
	const webToken = await tokenOf(webBase, "/rescue");

	await check("§4-01 web（带 lock 文件）+ /api/status：desktop.managed=false/locked=false", async () => {
		const r = await api(webBase, "/api/status");
		assert.equal(r.status, 200);
		assert.equal(r.json.desktop?.desktop, false);
		assert.equal(r.json.desktop?.managed, false);
		assert.equal(r.json.desktop?.locked, false);
		assert.equal(r.json.desktop?.lockPath, null);
		return "web 不受 desktop 判定影响";
	});

	await check("§4-02 web POST /rescue/api/fix 照旧修 profile（把缺失 bundle 写入 cordis.patch.yml 隔离）", async () => {
		const before = treeHash(webDir);
		const r = await api(webBase, "/rescue/api/fix", { method: "POST", token: webToken, body: {} });
		assert.equal(r.status, 200, r.text.slice(0, 300));
		assert.equal(r.json.ok, true);
		assert.equal(r.json.applied, true);
		assert.ok(r.json.quarantined.includes("missing-bundle-x"), `quarantined=${JSON.stringify(r.json.quarantined)}`);
		assert.notEqual(treeHash(webDir), before);
		const patch = readFileSync(join(webDir, "cordis.patch.yml"), "utf8");
		assert.match(patch, /missing-bundle-x/);
		assert.match(patch, /disabled: true/);
		return "已隔离 missing-bundle-x";
	});

	await check("§4-03 web POST /plugins/api/bundles 禁插件照旧生效（changed=true）", async () => {
		const r = await api(webBase, "/plugins/api/bundles", { method: "POST", token: webToken, body: { action: "disable", name: "other-plugin" } });
		assert.equal(r.status, 200, r.text.slice(0, 300));
		assert.equal(r.json.ok, true);
		assert.equal(r.json.changed, true);
		const manifest = JSON.parse(readFileSync(join(webDir, "package.json"), "utf8"));
		assert.equal((manifest?.dsh?.profile?.bundles ?? []).includes("other-plugin"), false);
		return "已禁用 other-plugin";
	});

	await check("DD13 控制台热重读策略，令牌通过后仍拒绝写入",async()=>{
		const dd=join(webDir,".drydock");
		mkdirSync(dd,{recursive:true});
		writeFileSync(join(dd,"drydock.ini"),"[drydock]\nmode=safe\n");
		const r=await api(webBase,"/plugins/api/bundles",{method:"POST",token:webToken,body:{action:"enable",name:"other-plugin"}});
		assert.equal(r.status,409);
		assert.equal(r.json.code,"forced-safe");
		writeFileSync(join(dd,"drydock.ini"),"[drydock]\nmode=auto\n");
	});

	await check("§4-04 web POST /preview/api/start → 409 preview-noop（演习语义未变）", async () => {
		const r = await api(webBase, "/preview/api/start", { method: "POST", token: webToken, body: {} });
		assert.equal(r.status, 409);
		assert.equal(r.json.code, "preview-noop");
		return "preview-noop";
	});

	// ───────────────────────────────────────── §5 3081 desktop 解锁（离线维护窗口）
	const unlockedDir = makeProfile(join(root, "unlocked"), "desktop", { bundles: ["missing-bundle-x", "other-plugin"], lock: false });
	startServer(parseArgs(["--port", String(portUnlocked), "--profile", unlockedDir, "--no-window"]));
	const unlockedBase = `http://127.0.0.1:${portUnlocked}`;
	await waitHttp(`${unlockedBase}/api/status`);
	const unlockedToken = await tokenOf(unlockedBase, "/rescue");

	await check("§5-01 解锁 desktop + /api/status：desktop=true managed=true locked=false readOnly=false", async () => {
		const r = await api(unlockedBase, "/api/status");
		assert.equal(r.status, 200);
		assert.equal(r.json.desktop?.desktop, true);
		assert.equal(r.json.desktop?.managed, true);
		assert.equal(r.json.desktop?.locked, false);
		assert.equal(r.json.desktop?.readOnly, false);
		return "locked=false";
	});

	await check("§5-02 解锁 desktop POST /rescue/api/fix 允许离线修复（applied=true，坏 bundle 隔离进 cordis.patch.yml）", async () => {
		const r = await api(unlockedBase, "/rescue/api/fix", { method: "POST", token: unlockedToken, body: {} });
		assert.equal(r.status, 200, r.text.slice(0, 300));
		assert.equal(r.json.ok, true);
		assert.equal(r.json.applied, true);
		assert.ok(r.json.quarantined.includes("missing-bundle-x"), `quarantined=${JSON.stringify(r.json.quarantined)}`);
		const patch = readFileSync(join(unlockedDir, "cordis.patch.yml"), "utf8");
		assert.match(patch, /missing-bundle-x/);
		assert.match(patch, /disabled: true/);
		return "已隔离 missing-bundle-x";
	});

	await check("§5-03 解锁 desktop POST /plugins/api/bundles 禁插件允许（changed=true）", async () => {
		const r = await api(unlockedBase, "/plugins/api/bundles", { method: "POST", token: unlockedToken, body: { action: "disable", name: "other-plugin" } });
		assert.equal(r.status, 200, r.text.slice(0, 300));
		assert.equal(r.json.ok, true);
		assert.equal(r.json.changed, true);
		const manifest = JSON.parse(readFileSync(join(unlockedDir, "package.json"), "utf8"));
		assert.equal((manifest?.dsh?.profile?.bundles ?? []).includes("other-plugin"), false);
		return "已禁用 other-plugin";
	});

	await check("§5-04 解锁 desktop：引擎生命周期仍被托管（/api/boot、/rescue/api/start、/plugins/api/engine/restart 均 409 desktop-managed，且无 intent/pid 写盘）", async () => {
		const hashBefore = treeHash(unlockedDir);
		for (const path of ["/api/boot", "/rescue/api/start", "/plugins/api/engine/restart"]) {
			const r = await api(unlockedBase, path, { method: "POST", token: unlockedToken, body: {} });
			assertManaged(r, path);
		}
		assert.equal(treeHash(unlockedDir), hashBefore);
		assert.equal(existsSync(join(unlockedDir, ".drydock", "engine-intent.json")), false);
		return "3/3 409，0 写入";
	});

	await check("§5-05 解锁 desktop：/api/launcher/stop 的写闸放行（真实退出路径会触发宿主清理，不在进程内执行）", async () => {
		// 解锁后 launcher/stop 写操作应放行；为了不把进程内测试进程杀掉，只断言 profileWriteBlock 为 null 且路由层不再被桌面锁拦截。
		assert.equal(profileWriteBlock(unlockedDir, "停止启动器并清理 pid 文件"), null);
		return "写闸放行（实际退出行为不在进程内触发）";
	});

	// ───────────────────────────────────────── §6 3082 子进程（desktop 持锁）
	const rescueDir = makeProfile(join(root, "rescue"), "desktop", { bundles: ["missing-bundle-x", "other-plugin"], lock: true });
	const rescueBefore = treeHash(rescueDir);
	spawnServer("rescue-daemon.mjs", ["--profile", rescueDir, "--port", String(rescuePort), "--cwd", root]);
	const rescueBase = `http://127.0.0.1:${rescuePort}`;
	await waitHttp(`${rescueBase}/api/status`);
	const rescueToken = await tokenOf(rescueBase, "/");

	await check("§6-01 3082 GET / 页面 200 且带 dsh-pm-token；GET /api/status desktop profile 正确", async () => {
		const r = await api(rescueBase, "/api/status");
		assert.equal(r.status, 200);
		assert.equal(r.json.port, rescuePort);
		assert.equal(r.json.profile, "<profile>"); // 合并 1.2.6 后 3082 /api/status 路径打码（G1 status-paths）
		assert.equal(r.json.profileName, "desktop");
		return `app=${r.json.app}`;
	});

	await check("§6-02 3082 GET /api/verify 只读可用（healthy=false 透出缺失 bundle）", async () => {
		const r = await api(rescueBase, "/api/verify");
		assert.equal(r.status, 200, r.text.slice(0, 200));
		assert.equal(r.json.ok, true);
		assert.equal(r.json.healthy, false);
		return `issues=${r.json.issues?.length ?? 0}`;
	});

	await check("§6-03 3082 POST /api/start、/api/stop → 409 desktop-managed", async () => {
		for (const path of ["/api/start", "/api/stop"]) {
			const r = await api(rescueBase, path, { method: "POST", token: rescueToken, body: {} });
			assertManaged(r, path);
		}
		return "2/2 拦截";
	});

	await check("§6-04 3082 POST /api/fix、/api/backup-restore → 409 desktop-locked（不修、不拉起恢复程序）", async () => {
		for (const path of ["/api/fix", "/api/backup-restore"]) {
			const r = await api(rescueBase, path, { method: "POST", token: rescueToken, body: {} });
			assertLocked(r, path);
		}
		return "2/2 拦截";
	});

	await check("§6-05 3082 持锁启动/请求后 profile 哈希 0 变化；serverLog 未写 rescue-daemon-server.log", async () => {
		assert.equal(treeHash(rescueDir), rescueBefore);
		assert.equal(existsSync(join(rescueDir, "rescue-daemon-server.log")), false);
		return "0 变化（含日志）";
	});

	// ───────────────────────────────────────── §7 3081 子进程：/api/launcher/stop 真实退出路径验证
	const subDir = makeProfile(join(root, "sub"), "desktop", { bundles: ["missing-bundle-x"], lock: true });
	const subBefore = treeHash(subDir);
	const subChild = spawnServer("open-boot.mjs", ["--port", String(portSub), "--profile", subDir, "--no-window"]);
	const subBase = `http://127.0.0.1:${portSub}`;
	await waitHttp(`${subBase}/api/status`);
	const subToken = await tokenOf(subBase, "/rescue");

	await check("§7-01 3081 子进程 POST /api/launcher/stop 持锁 409 desktop-locked，1.3s 后进程仍存活且 profile 0 变化", async () => {
		const r = await api(subBase, "/api/launcher/stop", { method: "POST", token: subToken, body: {} });
		assertLocked(r);
		await sleep(1300);
		assert.equal(subChild.exitCode, null, "收到 stop 后启动器不应退出");
		const st = await api(subBase, "/api/status");
		assert.equal(st.status, 200);
		assert.equal(treeHash(subDir), subBefore);
		return "409，服务存活";
	});

	// ───────────────────────────────────────── §8 子进程：DSH_DRYDOCK_TEST_DESKTOP_RUNNING=1（无 lock，但桌面应用运行中）
	// 官方桌面运行时不常驻 profiles/desktop/lock：这里验证「运行中判定」覆盖 3081/3082 的写入口。
	const runDir = makeProfile(join(root, "running"), "desktop", { bundles: ["missing-bundle-x", "other-plugin"], lock: false });
	const runBefore = treeHash(runDir);
	spawnServer("open-boot.mjs", ["--port", String(portRun3081), "--profile", runDir, "--no-window"], { DSH_DRYDOCK_TEST_DESKTOP_RUNNING: "1" });
	const runBase = `http://127.0.0.1:${portRun3081}`;
	await waitHttp(`${runBase}/api/status`);
	const runToken = await tokenOf(runBase, "/rescue");

	await check("§8-01 运行中（无 lock）3081 /api/status：appRunning=true、lockPresent=false、locked/readOnly=true、probeSource=test-env；未创建 lock", async () => {
		const r = await api(runBase, "/api/status");
		assert.equal(r.status, 200);
		assert.equal(r.json.desktop?.desktop, true);
		assert.equal(r.json.desktop?.managed, true);
		assert.equal(r.json.desktop?.locked, true);
		assert.equal(r.json.desktop?.readOnly, true);
		assert.equal(r.json.desktop?.appRunning, true);
		assert.equal(r.json.desktop?.lockPresent, false);
		assert.equal(r.json.desktop?.probeSource, "test-env");
		assert.equal(r.json.desktop?.probeError, null);
		assert.equal(r.json.desktop?.failClosed, false);
		assert.equal(r.json.desktop?.lockPath, join("<profile>", "lock")); // 合并 1.2.6 后 /api/status 路径打码（G1 status-paths）
		assert.equal(existsSync(join(runDir, "lock")), false, "运行的桌面不会常驻 lock");
		assert.equal(r.json.engineUp, false);
		return "running/no-lock=locked";
	});

	await check("§8-02 运行中（无 lock）3081 写入口全 409 desktop-locked（fix/backup-restore/bundles/update/uninstall/launcher/stop）", async () => {
		const routes = [
			["/rescue/api/fix", {}],
			["/rescue/api/backup-restore", {}],
			["/plugins/api/bundles", { action: "disable", name: "other-plugin" }],
			["/plugins/api/update", { name: "other-plugin" }],
			["/plugins/api/uninstall", { name: "other-plugin" }],
			["/api/launcher/stop", {}]
		];
		for (const [path, body] of routes) {
			const r = await api(runBase, path, { method: "POST", token: runToken, body });
			assertLocked(r, path);
			assert.equal(r.json.appRunning, true, path);
			assert.equal(r.json.lockPresent, false, path);
			assert.equal(r.json.failClosed, false, path);
			assert.match(String(r.json.message ?? ""), /桌面应用进程正在运行/, path);
		}
		await sleep(1300);
		const alive = await api(runBase, "/api/status");
		assert.equal(alive.status, 200, "launcher/stop 不应退出服务");
		return `${routes.length}/${routes.length} 拦截，服务存活`;
	});

	await check("§8-03 运行中（无 lock）3081：引擎入口仍 409 desktop-managed；verify 与 preview 演习只读可用", async () => {
		for (const path of ["/api/boot", "/rescue/api/start", "/rescue/api/stop", "/rescue/api/restart", "/plugins/api/engine/restart"]) {
			const r = await api(runBase, path, { method: "POST", token: runToken, body: {} });
			assertManaged(r, path);
		}
		const verify = await api(runBase, "/rescue/api/verify");
		assert.equal(verify.status, 200, verify.text.slice(0, 200));
		assert.equal(verify.json.ok, true);
		const preview = await api(runBase, "/preview/api/fix", { method: "POST", token: runToken, body: {} });
		assert.equal(preview.status, 200, preview.text.slice(0, 200));
		assert.equal(preview.json.preview, true);
		assert.equal(preview.json.applied, false);
		return "5/5 managed；verify/preview 可用";
	});

	await check("§8-04 运行中（无 lock）3081 全部请求后 profile 0 变化（无 lock、无日志、无 .drydock）", () => {
		assert.equal(treeHash(runDir), runBefore);
		assert.equal(existsSync(join(runDir, "lock")), false);
		assert.equal(existsSync(join(runDir, ".drydock")), false);
		assert.equal(existsSync(join(runDir, "open-boot.log")), false);
		return "0 变化";
	});

	// ── 3082 子进程：运行中（无 lock）
	const rescueRunDir = makeProfile(join(root, "running-rescue"), "desktop", { bundles: ["missing-bundle-x", "other-plugin"], lock: false });
	const rescueRunBefore = treeHash(rescueRunDir);
	spawnServer("rescue-daemon.mjs", ["--profile", rescueRunDir, "--port", String(portRun3082), "--cwd", root], { DSH_DRYDOCK_TEST_DESKTOP_RUNNING: "1" });
	const rescueRunBase = `http://127.0.0.1:${portRun3082}`;
	await waitHttp(`${rescueRunBase}/api/status`);
	const rescueRunToken = await tokenOf(rescueRunBase, "/");

	await check("§8-05 运行中（无 lock）3082 /api/status 带 desktop 诊断字段；verify 可用；fix/backup-restore 409 desktop-locked；start/stop 409 desktop-managed；profile 0 变化", async () => {
		const st = await api(rescueRunBase, "/api/status");
		assert.equal(st.status, 200);
		assert.equal(st.json.desktop?.desktop, true);
		assert.equal(st.json.desktop?.managed, true);
		assert.equal(st.json.desktop?.locked, true);
		assert.equal(st.json.desktop?.readOnly, true);
		assert.equal(st.json.desktop?.appRunning, true);
		assert.equal(st.json.desktop?.lockPresent, false);
		assert.equal(st.json.desktop?.probeSource, "test-env");
		assert.equal(st.json.desktop?.probeError, null);
		assert.equal(st.json.desktop?.failClosed, false);
		const verify = await api(rescueRunBase, "/api/verify");
		assert.equal(verify.status, 200, verify.text.slice(0, 200));
		assert.equal(verify.json.ok, true);
		for (const path of ["/api/fix", "/api/backup-restore"]) {
			const r = await api(rescueRunBase, path, { method: "POST", token: rescueRunToken, body: {} });
			assertLocked(r, path);
			assert.equal(r.json.appRunning, true, path);
			assert.equal(r.json.lockPresent, false, path);
			assert.match(String(r.json.message ?? ""), /桌面应用进程正在运行/, path);
		}
		for (const path of ["/api/start", "/api/stop"]) {
			const r = await api(rescueRunBase, path, { method: "POST", token: rescueRunToken, body: {} });
			assertManaged(r, path);
		}
		assert.equal(treeHash(rescueRunDir), rescueRunBefore);
		assert.equal(existsSync(join(rescueRunDir, "lock")), false);
		assert.equal(existsSync(join(rescueRunDir, "rescue-daemon-server.log")), false);
		return "3082 running/no-lock 只读，0 写入";
	});
} finally {
	for (const child of children) {
		try { await stopChild(child); } catch { /* ignore */ }
	}
	try { rmSync(root, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
}

console.log(`\n${failed === 0 ? "全部通过" : "测试失败"}：${total - failed}/${total} 项通过`);
process.exit(failed === 0 ? 0 : 1);
