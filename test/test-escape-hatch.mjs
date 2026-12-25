#!/usr/bin/env node
/**
 * test-escape-hatch.mjs — W6 逃生舱契约测试（默认轻量；只写临时目录、只起隔离子进程、不碰真实 `~/.dsh`、
 * 不碰 3080/3081/3082、不联网安装）。
 *
 * 背景（W2 接触面报告，0.3.0-rc.2 实测）：
 *   - `engines.dsh` 不满足时 0.3 会把 drydock **整包跳过**（含 `cordis.patch.yml`），只留 stderr 告警；
 *   - `/rescue`、`/plugins-launcher` 在 0.3 引擎内默认 required（未登录 401）——所以逃生舱必须在引擎外。
 * 本套件钉住 W6 的「逃生舱」契约：
 *   ① 宿主侧门禁对照（`evaluateHostGate`）：0.3.0-rc.2 + 候选 drydock（engines.dsh `<0.3.0-0`）→ refuse
 *      `requirements-unmet`（与 0.3 引擎拒载同因）；内核未知在严格模式（install/update）refuse，在
 *      修复语义（repair/fix）只是 warn 放行；`detectHostKernelVersion` 在有/无 manifest 时分别返回版本/null。
 *   ② 隔离 profile 模拟「0.3 拒载现场」（假 drydock 包 `engines.dsh` 不满足 0.3.0-rc.2 + 一个坏 bundle）：
 *      - 3081 `bin/open-boot.mjs`：`/api/status` → `app === "dsh-open-boot"`；`/plugins` 200 且页面带令牌；
 *        `/rescue/api/verify` 200（`ok:true`、`healthy:false`）；`POST /rescue/api/fix`（同源+令牌）隔离坏 bundle
 *        后 `healthy:true`；`POST /plugins/api/uninstall` 卸载 drydock 自己成功（假 pnpm）；
 *      - 3082 `bin/rescue-daemon.mjs`：`/api/status` → `app === "dsh-rescue-daemon"`；`/api/verify` 200；
 *        `POST /api/fix` 同源+令牌成功。
 *   ③ 内核版本**未知**（profile 内无 `@deepseek-ai/dsh-app-boot` / `@deepseek-ai/dsh` manifest）：3081/3082
 *      照常起且 verify/plugins 可用（救援优先：不是 refuse，也不是依赖内核门禁的 fail-closed）。
 *
 * 用法：
 *   node test/test-escape-hatch.mjs                 # 默认：上面的轻量断言（约数秒，不安装任何引擎）
 *   node test/test-escape-hatch.mjs --with-engine   # 追加真实 0.3 引擎干跑/启动验证（需本机 0.3 runtime）：
 *                                                    #   E:\harness\.dsh-tmp\dsh03-w2-runtime（可用环境变量
 *                                                    #   ESCAPE_HATCH_ENGINE_RUNTIME 覆盖）
 *                                                    #   profile 模板：E:\harness\.dsh-tmp\dsh03-w2-home\profiles\web
 *                                                    #   （可用 ESCAPE_HATCH_PROFILE_TEMPLATE 覆盖）
 *   引擎腿做的事：把模板 profile 复制到新隔离 home → 把隔离 profile 内 drydock 的 `engines.dsh` 改成立即
 *   不满足 → `dsh web --dump-config` 断言 stderr 有 `skipping profile bundle "dsh-drydock"` 且配置树无
 *   drydock patch 行 → 起 0.3 引擎用登录链接拿 HTML，断言 drydock count=0 且官方插件页条目仍在。
 * 退出码：0 = 全绿；1 = 有 FAIL。
 */
import { spawn, spawnSync } from "node:child_process";
import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { detectHostKernelVersion } from "../lib/preflight.mjs";
import { evaluateHostGate, satisfiesRange } from "../lib/compat.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WITH_ENGINE = process.argv.includes("--with-engine");

const candidateManifest = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
const DRYDOCK_ENGINES_DSH = candidateManifest?.engines?.dsh;
// 模拟「0.3 拒载现场」用的不兼容区间：1.3.0-rc 起候选 engines.dsh 已包含 0.3.0-rc.2，不能用候选现值。
const SIMULATED_REFUSAL_ENGINES = ">=0.0.1 <0.0.2";

const results = [];
async function check(name, fn) {
	let ok = false;
	let detail = "";
	try {
		detail = (await fn()) ?? "";
		ok = true;
	} catch (error) {
		detail = error instanceof Error ? error.message : String(error);
	}
	results.push({ name, ok, detail });
}

function assert(condition, label) {
	if (!condition) throw new Error(label);
}

const tempDirs = [];
const TMP_BASE = (() => { try { return realpathSync.native(tmpdir()); } catch { return tmpdir(); } })();
function tempDir(prefix = "escape-hatch-") {
	// 1.3.1 consolePolicy 走 regularDirectory：Windows runner RUNNER~1 短名 / macOS /var symlink
	// 会让夹具的 resolve 与 realpath 文本不同而误报 unverified；临时根先落到规范真实路径。
	const dir = mkdtempSync(join(TMP_BASE, prefix));
	tempDirs.push(dir);
	return dir;
}

function writeJson(path, value) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, JSON.stringify(value, null, 2) + "\n", "utf8");
}

// ── 隔离 profile 构造 ─────────────────────────────────────────────────────────

/**
 * 造一个隔离 profile（`<home>/profiles/web`），模拟 W6 的「0.3 拒载现场」：
 *   - 假 drydock 包 `engines.dsh` 用 SIMULATED_REFUSAL_ENGINES（在 0.3.0-rc.2 上立即不满足）；
 *   - 可选 `broken:true` 加一个没有 `dsh.bundle.patch` 的坏 bundle（供 verify/fix 用）；
 *   - 可选 `kernelVersion` 写 `@deepseek-ai/dsh-app-boot` manifest（缺省 = 内核版本未知）。
 */
function makeProfile(home, { kernelVersion = null, bundles = ["dsh-drydock"], broken = false } = {}) {
	const profile = join(home, "profiles", "web");
	const nodeModules = join(profile, "node_modules");
	mkdirSync(nodeModules, { recursive: true });

	const allBundles = [...bundles];
	const deps = {};
	for (const name of bundles) deps[name] = "1.0.0";
	if (broken) {
		allBundles.push("broken-plugin");
		deps["broken-plugin"] = "0.0.1";
		writeJson(join(nodeModules, "broken-plugin", "package.json"), { name: "broken-plugin", version: "0.0.1" });
	}
	writeJson(join(profile, "package.json"), {
		name: "escape-hatch-profile",
		private: true,
		dependencies: deps,
		dsh: { profile: { bundles: allBundles } }
	});
	writeFileSync(join(profile, "cordis.patch.yml"), "[]\n", "utf8");

	// 假 drydock 包：manifest 形状与真包一致（verifyProfile 只读 package.json 的 dsh.bundle.patch）。
	writeJson(join(nodeModules, "dsh-drydock", "package.json"), {
		name: "dsh-drydock",
		version: candidateManifest.version,
		engines: { dsh: SIMULATED_REFUSAL_ENGINES },
		dsh: { bundle: { patch: "./cordis.patch.yml" } }
	});
	writeFileSync(join(nodeModules, "dsh-drydock", "cordis.patch.yml"), "[]\n", "utf8");

	if (kernelVersion) {
		writeJson(join(nodeModules, "@deepseek-ai", "dsh-app-boot", "package.json"), {
			name: "@deepseek-ai/dsh-app-boot",
			version: kernelVersion
		});
	}
	return profile;
}

// ── 进程 / 环境 / HTTP helpers ───────────────────────────────────────────────

/** 宿主的 DSH 注入变量必须从测试子进程环境里剔除，避免误连真实 profile/端口/注册表。 */
const HOST_ENV_KEYS = [
	"DSH_PROFILE_DIR", "DSH_PROFILE", "DSH_WEB_URL", "DSH_INSTALL_DIR", "DSH_NODE_EXECUTABLE",
	"DSH_SESSION_ID", "DSH_SHELL", "DSH_LAUNCHER_IMPORT_ONLY", "LAUNCHER_STRICT", "DSH_PM_RUN_KEY",
	"DSH_DRYDOCK_FORCE_HOST", "DSH_DRYDOCK_ALLOW_DESKTOP_ORIGIN"
];

function baseEnv(home, extra = {}, pathPrefix = null) {
	const env = { ...process.env };
	for (const key of HOST_ENV_KEYS) delete env[key];
	const tmp = join(home, "tmp");
	mkdirSync(tmp, { recursive: true });
	if (pathPrefix) {
		const sep = process.platform === "win32" ? ";" : ":";
		const key = Object.keys(env).find((k) => k.toLowerCase() === "path") ?? "PATH";
		env[key] = pathPrefix + sep + (env[key] ?? "");
	}
	return {
		...env,
		...extra,
		DSH_HOME: home,
		TEMP: tmp,
		TMP: tmp,
		DSH_DRYDOCK_NO_HOST_PROBE: "1",
		DSH_DRYDOCK_NO_UPDATE_PROMPT: "1",
		DSH_PM_RUN_KEY: `HKCU\\Software\\DSHPluginManagerTest\\Run-${process.pid}`
	};
}

function freePort() {
	return new Promise((resolvePort, reject) => {
		const srv = net.createServer();
		srv.once("error", reject);
		srv.listen(0, "127.0.0.1", () => {
			const port = srv.address().port;
			srv.close(() => resolvePort(port));
		});
	});
}

function readLogTail(logPath, max = 4000) {
	try {
		const text = readFileSync(logPath, "utf8");
		return text.length > max ? "…" + text.slice(-max) : text;
	} catch {
		return "(无日志)";
	}
}

function spawnService(script, args, env, logPath, cwd = REPO_ROOT) {
	const fd = openSync(logPath, "a");
	const child = spawn(process.execPath, [script, ...args], {
		cwd, env, stdio: ["ignore", fd, fd], windowsHide: true
	});
	closeSync(fd);
	child.__logPath = logPath;
	return child;
}

function stopChild(child) {
	return new Promise((resolveStop) => {
		if (!child || child.exitCode !== null || child.signalCode !== null) return resolveStop();
		const timer = setTimeout(() => {
			try { child.kill("SIGKILL"); } catch { /* 已退出 */ }
			resolveStop();
		}, 5000);
		child.once("exit", () => { clearTimeout(timer); resolveStop(); });
		try { child.kill(); } catch { clearTimeout(timer); resolveStop(); }
	});
}

async function waitHttp(url, timeoutMs = 30000, predicate = () => true) {
	const deadline = Date.now() + timeoutMs;
	let lastError = null;
	while (Date.now() < deadline) {
		try {
			const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
			const text = await res.text();
			if (predicate(res, text)) return { status: res.status, text, headers: res.headers };
			lastError = new Error(`HTTP ${res.status}`);
		} catch (error) {
			lastError = error;
		}
		await new Promise((r) => setTimeout(r, 150));
	}
	throw new Error(`等待 ${url} 超时（${timeoutMs}ms）：${lastError instanceof Error ? lastError.message : "unknown"}`);
}

async function fetchText(url, init = {}) {
	const res = await fetch(url, { signal: AbortSignal.timeout(30000), ...init });
	return { status: res.status, text: await res.text(), headers: res.headers };
}

function parseJson(text) {
	try { return JSON.parse(text); } catch { return null; }
}

function tokenFromHtml(html) {
	const m = /<meta name="dsh-pm-token" content="([^"]*)">/.exec(html);
	return m ? m[1] : "";
}

/** 同源 + 一次性令牌的写请求（3081/3082 的写接口防护要求）。 */
function postJson(url, port, token, body) {
	return fetchText(url, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"X-DSH-PM-Token": token,
			Origin: `http://127.0.0.1:${port}`
		},
		body: JSON.stringify(body ?? {})
	});
}

// ── 假 pnpm（只被卸载事务调用；绝不联网、只改隔离 profile 的 package.json）───

function writeFakePnpm(root) {
	const binDir = join(root, "fakebin");
	mkdirSync(binDir, { recursive: true });
	const script = join(binDir, "fake-pnpm.mjs");
	writeFileSync(script, `import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const manifestPath = join(process.cwd(), "package.json");
const [cmd, ...rest] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
if (cmd === "remove") {
  for (const name of rest) { if (name.startsWith("--")) break; delete manifest.dependencies?.[name]; }
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\\n");
  console.log("fake-pnpm: removed");
  process.exit(0);
}
if (cmd === "ls") {
  const name = rest[0];
  if (manifest.dependencies && manifest.dependencies[name]) console.log(name + " " + manifest.dependencies[name]);
  process.exit(0);
}
console.error("fake-pnpm: unsupported " + cmd);
process.exit(2);
`, "utf8");
	writeFileSync(join(binDir, "pnpm.cmd"), "@node \"%~dp0fake-pnpm.mjs\" %*\r\n", "utf8");
	const sh = join(binDir, "pnpm");
	writeFileSync(sh, `#!/bin/sh\nexec node "$(dirname "$0")/fake-pnpm.mjs" "$@"\n`, "utf8");
	if (process.platform !== "win32") chmodSync(sh, 0o755);
	return binDir;
}

// ── 轻量断言（不启动服务）─────────────────────────────────────────────────────

await check("门禁对照：候选 engines.dsh 已覆盖 0.3.0-rc.1 与 0.3.0-rc.2；模拟旧区间在 0.3.0-rc.2 上 → gate refuse requirements-unmet", () => {
	assert(typeof DRYDOCK_ENGINES_DSH === "string" && DRYDOCK_ENGINES_DSH.length > 0, "候选 package.json 缺 engines.dsh");
	assert(satisfiesRange("0.3.0-rc.1", DRYDOCK_ENGINES_DSH), `候选 engines.dsh 应覆盖 0.3.0-rc.1，实际 ${DRYDOCK_ENGINES_DSH}`);
	assert(satisfiesRange("0.3.0-rc.2", DRYDOCK_ENGINES_DSH), `候选 engines.dsh 应覆盖 0.3.0-rc.2，实际 ${DRYDOCK_ENGINES_DSH}`);
	assert(satisfiesRange("0.2.2-rc.5", DRYDOCK_ENGINES_DSH), `候选 engines.dsh 应保持覆盖 0.2.2-rc.5，实际 ${DRYDOCK_ENGINES_DSH}`);
	const gate = evaluateHostGate({
		host: { form: "web", kernel: { version: "0.3.0-rc.2" }, source: "test/@deepseek-ai/dsh-app-boot" },
		target: { name: "dsh-drydock", version: candidateManifest.version, engines: { dsh: SIMULATED_REFUSAL_ENGINES } },
		mode: "install",
		table: { hosts: [] }
	});
	const code = gate.code ?? gate.primaryCode;
	assert(gate.verdict === "refuse", `期望 refuse，实际 verdict=${JSON.stringify(gate.verdict)} code=${JSON.stringify(code)}`);
	assert(gate.allowed === false, `期望 allowed=false，实际 ${JSON.stringify(gate.allowed)}`);
	assert(code === "requirements-unmet", `期望 code=requirements-unmet，实际 ${JSON.stringify(code)}`);
	assert(typeof DRYDOCK_ENGINES_DSH === "string" && DRYDOCK_ENGINES_DSH.length > 0, "候选 package.json 缺 engines.dsh");
	return `verdict=${gate.verdict} code=${code} engines.dsh=${DRYDOCK_ENGINES_DSH}`;
});

await check("内核版本未知：严格模式 refuse、修复语义（repair）warn 放行——救援入口不是 fail-closed", () => {
	const host = { form: "web", kernel: { version: null }, source: "test/kernel-missing" };
	const target = { name: "dsh-drydock", version: candidateManifest.version, engines: { dsh: DRYDOCK_ENGINES_DSH } };
	const strict = evaluateHostGate({ host, target, mode: "install", table: { hosts: [] } });
	assert(strict.verdict === "refuse" && strict.allowed === false, `strict 模式期望 refuse，实际 verdict=${strict.verdict} allowed=${strict.allowed}`);
	assert(strict.reasons.some((r) => r.code === "host-version-unavailable"), `strict 模式缺 host-version-unavailable 原因：${JSON.stringify(strict.reasons.map((r) => r.code))}`);
	const repair = evaluateHostGate({ host, target, mode: "repair", table: { hosts: [] } });
	assert(repair.verdict === "warn", `repair 模式期望 warn，实际 verdict=${repair.verdict}`);
	assert(repair.allowed === true, `repair 模式期望 allowed=true，实际 ${repair.allowed}`);
	return `strict=${strict.verdict}(${strict.reasons.map((r) => r.code).join(",")}) repair=${repair.verdict}/allowed=${repair.allowed}`;
});

await check("detectHostKernelVersion：有 manifest 返回 0.3.0-rc.2；无 manifest 返回 null（内核未知）", () => {
	const tmp = tempDir();
	const withKernel = makeProfile(join(tmp, "known"), { kernelVersion: "0.3.0-rc.2" });
	const known = detectHostKernelVersion(withKernel);
	assert(known.version === "0.3.0-rc.2", `期望 0.3.0-rc.2，实际 ${JSON.stringify(known)}`);
	const unknownProfile = makeProfile(join(tmp, "unknown"));
	const unknown = detectHostKernelVersion(unknownProfile);
	assert(unknown.version === null, `期望 null，实际 ${JSON.stringify(unknown)}`);
	return `known=${known.version}(${known.source}) unknown=${JSON.stringify(unknown)}`;
});

// ── 3081 / 3082 逃生舱（隔离子进程）────────────────────────────────────────────

/** 3081 open-boot 在 0.3 拒载现场：起服务 → status/plugins/rescue verify/fix/self-uninstall 全通。 */
await check("3081 open-boot：0.3 拒载现场仍起，/api/status、/plugins、/rescue/api/verify、POST fix、POST uninstall（自卸载）可用", async () => {
	const tmp = tempDir("escape-hatch-3081-");
	const home = join(tmp, "home");
	const profile = makeProfile(home, { kernelVersion: "0.3.0-rc.2", broken: true });
	const enginePort = await freePort();
	const port = await freePort();
	const fakePnpm = writeFakePnpm(tmp);
	const env = baseEnv(home, { DSH_ENGINE_PORT: String(enginePort) }, fakePnpm);
	const logPath = join(tmp, "open-boot.log");
	const child = spawnService(
		join(REPO_ROOT, "bin", "open-boot.mjs"),
		["--no-window", "--port", String(port), "--profile", profile, "--external-dir", join(tmp, "external"), "--cwd", tmp],
		env, logPath
	);
	const base = `http://127.0.0.1:${port}`;
	try {
		try {
			const status = await waitHttp(`${base}/api/status`, 30000, (res, text) => res.status === 200 && parseJson(text)?.app === "dsh-open-boot");
			const statusJson = parseJson(status.text);
			assert(statusJson?.app === "dsh-open-boot", `期望 app=dsh-open-boot，实际 ${JSON.stringify(statusJson?.app)}`);

			const plugins = await fetchText(`${base}/plugins`);
			assert(plugins.status === 200, `/plugins 期望 200，实际 ${plugins.status}`);
			const token = tokenFromHtml(plugins.text);
			assert(token.length > 0, "/plugins 页面缺 dsh-pm-token meta");

			const rescue = await fetchText(`${base}/rescue`);
			assert(rescue.status === 200, `/rescue 期望 200，实际 ${rescue.status}`);

			const verify1 = await fetchText(`${base}/rescue/api/verify`);
			const verify1Json = parseJson(verify1.text);
			assert(verify1.status === 200 && verify1Json?.ok === true, `verify 期望 200/ok:true，实际 ${verify1.status} ${verify1.text.slice(0, 200)}`);
			assert(verify1Json?.healthy === false, `verify 期望 healthy:false（有坏 bundle），实际 ${JSON.stringify(verify1Json?.healthy)}`);
			assert(Array.isArray(verify1Json?.issues) && verify1Json.issues.some((issue) => issue?.name === "broken-plugin"),
				`verify issues 期望含 broken-plugin，实际 ${JSON.stringify(verify1Json?.issues)}`);

			const fix = await postJson(`${base}/rescue/api/fix`, port, token, {});
			const fixJson = parseJson(fix.text);
			assert(fix.status === 200 && fixJson?.ok === true, `fix 期望 200/ok:true，实际 ${fix.status} ${fix.text.slice(0, 300)}`);
			assert(fixJson?.applied === true, `fix 期望 applied:true，实际 ${JSON.stringify(fixJson?.applied)}`);
			const verify2 = parseJson((await fetchText(`${base}/rescue/api/verify`)).text);
			assert(verify2?.healthy === true, `fix 后 verify 期望 healthy:true，实际 ${JSON.stringify(verify2?.healthy)} ${JSON.stringify(verify2?.issues)}`);

			const uninstall = await postJson(`${base}/plugins/api/uninstall`, port, token, { name: "dsh-drydock" });
			const uninstallJson = parseJson(uninstall.text);
			assert(uninstall.status === 200 && uninstallJson?.ok === true,
				`uninstall 期望 200/ok:true，实际 ${uninstall.status} ${uninstall.text.slice(0, 4000)}`);
			assert(uninstallJson?.self === true, `uninstall 期望 self:true，实际 ${JSON.stringify(uninstallJson?.self)}`);
			const steps = Array.isArray(uninstallJson?.steps) ? uninstallJson.steps : [];
			for (const action of ["pnpm-remove", "bundle-cleanup", "patch-cleanup", "verify"]) {
				const step = steps.find((s) => s?.action === action);
				assert(step !== undefined, `uninstall 缺步骤 ${action}；实际 steps=${JSON.stringify(steps.map((s) => s?.action))}`);
				assert(step.status !== "fail", `uninstall 步骤 ${action} 失败：${JSON.stringify(step)}`);
			}
			const manifestAfter = parseJson(readFileSync(join(profile, "package.json"), "utf8"));
			assert(manifestAfter?.dependencies?.["dsh-drydock"] === undefined, `卸载后 dependencies 仍含 dsh-drydock：${JSON.stringify(manifestAfter?.dependencies)}`);
			assert(!(manifestAfter?.dsh?.profile?.bundles ?? []).includes("dsh-drydock"), `卸载后 bundles 仍含 dsh-drydock：${JSON.stringify(manifestAfter?.dsh?.profile?.bundles)}`);

			return `status app=dsh-open-boot; /plugins 200; verify(healthy:false→fix→healthy:true); self-uninstall ok（steps: ${steps.map((s) => `${s.action}:${s.status}`).join(" ")}）`;
		} catch (error) {
			error.message += `\n--- open-boot log (tail) ---\n${readLogTail(logPath)}`;
			throw error;
		}
	} finally {
		await stopChild(child);
	}
});

/** 3082 rescue-daemon 在 0.3 拒载现场：status/verify/fix 可用。 */
await check("3082 rescue-daemon：0.3 拒载现场仍起，/api/status（app=dsh-rescue-daemon）、/api/verify、POST /api/fix 可用", async () => {
	const tmp = tempDir("escape-hatch-3082-");
	const home = join(tmp, "home");
	const profile = makeProfile(home, { kernelVersion: "0.3.0-rc.2", broken: true });
	const enginePort = await freePort();
	const port = await freePort();
	const env = baseEnv(home, { DSH_ENGINE_PORT: String(enginePort) });
	const logPath = join(tmp, "rescue-daemon.log");
	const child = spawnService(
		join(REPO_ROOT, "bin", "rescue-daemon.mjs"),
		["--profile", profile, "--port", String(port), "--cwd", tmp],
		env, logPath
	);
	const base = `http://127.0.0.1:${port}`;
	try {
		try {
			const status = await waitHttp(`${base}/api/status`, 30000, (res, text) => res.status === 200 && parseJson(text)?.app === "dsh-rescue-daemon");
			const statusJson = parseJson(status.text);
			assert(statusJson?.app === "dsh-rescue-daemon", `期望 app=dsh-rescue-daemon，实际 ${JSON.stringify(statusJson?.app)}`);

			const page = await fetchText(`${base}/`);
			assert(page.status === 200, `/ 期望 200，实际 ${page.status}`);
			const token = tokenFromHtml(page.text);
			assert(token.length > 0, "/ 页面缺 dsh-pm-token meta");

			const verify1 = await fetchText(`${base}/api/verify`);
			const verify1Json = parseJson(verify1.text);
			assert(verify1.status === 200 && verify1Json?.ok === true, `verify 期望 200/ok:true，实际 ${verify1.status} ${verify1.text.slice(0, 200)}`);
			assert(verify1Json?.healthy === false, `verify 期望 healthy:false，实际 ${JSON.stringify(verify1Json?.healthy)}`);
			assert(Array.isArray(verify1Json?.issues) && verify1Json.issues.some((issue) => issue?.name === "broken-plugin"),
				`verify issues 期望含 broken-plugin，实际 ${JSON.stringify(verify1Json?.issues)}`);

			const fix = await postJson(`${base}/api/fix`, port, token, {});
			const fixJson = parseJson(fix.text);
			assert(fix.status === 200 && fixJson?.ok === true, `fix 期望 200/ok:true，实际 ${fix.status} ${fix.text.slice(0, 300)}`);
			assert(fixJson?.applied === true, `fix 期望 applied:true，实际 ${JSON.stringify(fixJson?.applied)}`);
			const verify2 = parseJson((await fetchText(`${base}/api/verify`)).text);
			assert(verify2?.healthy === true, `fix 后 verify 期望 healthy:true，实际 ${JSON.stringify(verify2?.healthy)}`);

			return `status app=dsh-rescue-daemon; verify(healthy:false→fix→healthy:true)`;
		} catch (error) {
			error.message += `\n--- rescue-daemon log (tail) ---\n${readLogTail(logPath)}`;
			throw error;
		}
	} finally {
		await stopChild(child);
	}
});

/** 内核版本未知（无 manifest）：3081 照常起并可用（救援优先，不是 refuse）。 */
await check("内核未知：3081 open-boot 仍起，/api/status、/plugins、/rescue/api/verify 可用", async () => {
	const tmp = tempDir("escape-hatch-3081-unknown-");
	const home = join(tmp, "home");
	const profile = makeProfile(home, { kernelVersion: null });
	const enginePort = await freePort();
	const port = await freePort();
	const env = baseEnv(home, { DSH_ENGINE_PORT: String(enginePort) });
	const logPath = join(tmp, "open-boot.log");
	const child = spawnService(
		join(REPO_ROOT, "bin", "open-boot.mjs"),
		["--no-window", "--port", String(port), "--profile", profile, "--external-dir", join(tmp, "external"), "--cwd", tmp],
		env, logPath
	);
	const base = `http://127.0.0.1:${port}`;
	try {
		try {
			const status = await waitHttp(`${base}/api/status`, 30000, (res, text) => res.status === 200 && parseJson(text)?.app === "dsh-open-boot");
			assert(parseJson(status.text)?.app === "dsh-open-boot", "app 不是 dsh-open-boot");
			const plugins = await fetchText(`${base}/plugins`);
			assert(plugins.status === 200, `/plugins 期望 200，实际 ${plugins.status}`);
			const verify = await fetchText(`${base}/rescue/api/verify`);
			const verifyJson = parseJson(verify.text);
			assert(verify.status === 200 && verifyJson?.ok === true, `verify 期望 200/ok:true，实际 ${verify.status} ${verify.text.slice(0, 200)}`);
			return `kernel=${JSON.stringify(detectHostKernelVersion(profile))} status=ok plugins=200 verify ok=${verifyJson.ok} healthy=${verifyJson.healthy}`;
		} catch (error) {
			error.message += `\n--- open-boot log (tail) ---\n${readLogTail(logPath)}`;
			throw error;
		}
	} finally {
		await stopChild(child);
	}
});

/** 内核版本未知（无 manifest）：3082 照常起并可用（救援优先，不是 refuse）。 */
await check("内核未知：3082 rescue-daemon 仍起，/api/status、/api/verify 可用", async () => {
	const tmp = tempDir("escape-hatch-3082-unknown-");
	const home = join(tmp, "home");
	const profile = makeProfile(home, { kernelVersion: null });
	const enginePort = await freePort();
	const port = await freePort();
	const env = baseEnv(home, { DSH_ENGINE_PORT: String(enginePort) });
	const logPath = join(tmp, "rescue-daemon.log");
	const child = spawnService(
		join(REPO_ROOT, "bin", "rescue-daemon.mjs"),
		["--profile", profile, "--port", String(port), "--cwd", tmp],
		env, logPath
	);
	const base = `http://127.0.0.1:${port}`;
	try {
		try {
			const status = await waitHttp(`${base}/api/status`, 30000, (res, text) => res.status === 200 && parseJson(text)?.app === "dsh-rescue-daemon");
			assert(parseJson(status.text)?.app === "dsh-rescue-daemon", "app 不是 dsh-rescue-daemon");
			const verify = await fetchText(`${base}/api/verify`);
			const verifyJson = parseJson(verify.text);
			assert(verify.status === 200 && verifyJson?.ok === true, `verify 期望 200/ok:true，实际 ${verify.status} ${verify.text.slice(0, 200)}`);
			return `kernel=${JSON.stringify(detectHostKernelVersion(profile))} status=ok verify ok=${verifyJson.ok} healthy=${verifyJson.healthy}`;
		} catch (error) {
			error.message += `\n--- rescue-daemon log (tail) ---\n${readLogTail(logPath)}`;
			throw error;
		}
	} finally {
		await stopChild(child);
	}
});

// ── 可选真实 0.3 引擎腿（--with-engine，不进默认 npm test）────────────────────

if (WITH_ENGINE) {
	const runtime = process.env.ESCAPE_HATCH_ENGINE_RUNTIME || "E:\\harness\\.dsh-tmp\\dsh03-w2-runtime";
	const template = process.env.ESCAPE_HATCH_PROFILE_TEMPLATE || "E:\\harness\\.dsh-tmp\\dsh03-w2-home\\profiles\\web";
	const engineBin = join(runtime, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");

	await check("真实 0.3 引擎腿：engines.dsh 不满足 → --dump-config 整包跳过（无 drydock patch 行）+ 启动 HTML drydock count=0 且官方插件页条目仍在", async () => {
		assert(existsSync(engineBin), `找不到 0.3 引擎入口 ${engineBin}（用 ESCAPE_HATCH_ENGINE_RUNTIME 指向本机 0.3 runtime）`);
		assert(existsSync(template), `找不到 0.3 profile 模板 ${template}（用 ESCAPE_HATCH_PROFILE_TEMPLATE 覆盖）`);
		const tmp = tempDir("escape-hatch-engine-");
		const home = join(tmp, "home");
		const profile = join(home, "profiles", "web");
		// 复刻 W2 的隔离 profile：manifest + 已装 drydock（node_modules 直接复制，不联网安装）。
		mkdirSync(profile, { recursive: true });
		for (const f of ["package.json", "cordis.yml", "cordis.patch.yml"]) {
			if (existsSync(join(template, f))) cpSync(join(template, f), join(profile, f));
		}
		cpSync(join(template, "node_modules", "dsh-drydock"), join(profile, "node_modules", "dsh-drydock"), { recursive: true });
		// 把隔离 profile 内候选的 engines.dsh 改成立即不满足（模拟 0.3 拒载；不动仓库 package.json）。
		const pkgPath = join(profile, "node_modules", "dsh-drydock", "package.json");
		const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
		pkg.engines = { ...(pkg.engines ?? {}), dsh: ">=0.0.1 <0.0.2" };
		writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n", "utf8");

		const env = baseEnv(home);
		const dump = spawnSync(process.execPath, [engineBin, "web", "--dump-config"], {
			cwd: runtime, env, encoding: "utf8", timeout: 180000, windowsHide: true, maxBuffer: 64 * 1024 * 1024
		});
		assert(dump.error === undefined, `--dump-config 启动失败：${dump.error?.message}`);
		const dumpErr = String(dump.stderr ?? "");
		const dumpOut = String(dump.stdout ?? "");
		assert(/skipping profile bundle "dsh-drydock"/.test(dumpErr), `--dump-config stderr 未出现跳过文案（rc=${dump.status}）：${dumpErr.slice(0, 800)}`);
		assert(!/patched by dsh-drydock/.test(dumpOut), "--dump-config 配置树出现 drydock patch 行（应整包跳过含 patch）");
		assert(!/^- id: dsh-drydock\b/m.test(dumpOut), "--dump-config 配置树出现 dsh-drydock 条目");

		// 真实起引擎：等登录链接 → 取 HTML → 断言 drydock count=0、官方插件页条目仍在。
		const port = await freePort();
		const logPath = join(tmp, "engine.log");
		const fd = openSync(logPath, "a");
		const child = spawn(process.execPath, [engineBin, "web", "--no-open", "--port", String(port), "--host", "127.0.0.1"], {
			cwd: runtime, env, stdio: ["ignore", fd, fd], windowsHide: true
		});
		closeSync(fd);
		try {
			const urlRe = new RegExp(`http://127\\.0\\.0\\.1:${port}/\\?token=[^\\s"']+`);
			let url = null;
			const deadline = Date.now() + 120000;
			while (Date.now() < deadline && url === null) {
				const log = readLogTail(logPath, 100000);
				const m = urlRe.exec(log);
				if (m) { url = m[0]; break; }
				if (child.exitCode !== null) throw new Error(`0.3 引擎提前退出（code=${child.exitCode}）：\n${readLogTail(logPath)}`);
				await new Promise((r) => setTimeout(r, 200));
			}
			assert(url !== null, `120s 内未在引擎日志看到登录链接：\n${readLogTail(logPath)}`);
			const login = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(30000) });
			let html = await login.text();
			if (login.status !== 200) {
				const setCookie = login.headers.getSetCookie?.()[0] ?? login.headers.get("set-cookie") ?? "";
				const cookie = setCookie.split(";")[0];
				const homeRes = await fetch(`http://127.0.0.1:${port}/`, { headers: cookie ? { Cookie: cookie } : {}, signal: AbortSignal.timeout(30000) });
				html = await homeRes.text();
				assert(homeRes.status === 200, `0.3 首页期望 200，实际 ${homeRes.status}`);
			}
			const drydockCount = (html.match(/dsh-drydock/g) ?? []).length;
			const pluginManagerCount = (html.match(/dsh-client-ui-plugin-manager/g) ?? []).length;
			assert(drydockCount === 0, `0.3 首页 HTML drydock count 期望 0，实际 ${drydockCount}`);
			assert(pluginManagerCount > 0, `0.3 首页 HTML 官方插件页条目期望 >0，实际 ${pluginManagerCount}`);
			return `dump-config: skipping 文案命中、无 drydock patch 行；引擎 HTML: drydock count=${drydockCount}、dsh-client-ui-plugin-manager count=${pluginManagerCount}`;
		} catch (error) {
			error.message += `\n--- 0.3 engine log (tail) ---\n${readLogTail(logPath)}`;
			throw error;
		} finally {
			await stopChild(child);
		}
	});
}

// ── 结果输出 & 清理 ──────────────────────────────────────────────────────────

try {
	for (const { name, ok, detail } of results) {
		console.log(`[${ok ? "ok" : "FAIL"}] ${name}${detail ? " — " + detail : ""}`);
	}
	const failed = results.filter((r) => !r.ok).length;
	console.log(`\n${results.length - failed}/${results.length} 通过${failed ? `，${failed} 失败` : ""}`);
	if (failed > 0) process.exitCode = 1;
} finally {
	for (const dir of tempDirs) {
		try { rmSync(dir, { recursive: true, force: true }); } catch { /* 清理失败不改变结果 */ }
	}
}
