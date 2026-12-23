#!/usr/bin/env node
/**
 * test-fix-g2-shadow-env.mjs — G2 安全修复回归（B-04 环境泄露 / B-05 shell:true）。
 *
 * 钉住的契约：
 *   ① buildShadowEnv：只给白名单（PATH/SystemRoot/ComSpec/TEMP/TMP/隔离 HOME/隔离 DSH_HOME），
 *      宿主凭据键（*_KEY / *_TOKEN / *SECRET* / NODE_OPTIONS）不得出现；带 userinfo 的代理/registry 不透传；
 *   ② runShadowBoot 的真实 spawn 调用（plugin add / dump-config / 引擎 / taskkill）：
 *      env 不含宿主敏感键、DSH_HOME 指向隔离目录、USERPROFILE/HOME/TEMP/APPDATA 都在隔离目录内、cwd 在隔离目录内；
 *   ③ 任何 spawn 都不得带 shell:true；win32 上无 node bin.js 时走 cmd.exe /d /s /c + 逐参数引用，
 *      参数里出现 cmd 元字符（%）时拒绝执行而不是交给 shell。
 *
 * 用法：node test/test-fix-g2-shadow-env.mjs
 * 退出码：0 = 全绿；1 = 有 FAIL。
 */
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildShadowEnv, runShadowBoot } from "../lib/shadow-boot.mjs";

const results = [];
async function check(name, fn) {
	try {
		await fn();
		results.push({ name, ok: true });
	} catch (error) {
		results.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error) });
	}
}
const assert = (condition, message) => {
	if (!condition) throw new Error(message);
};
const eq = (actual, expected, label) => {
	const a = JSON.stringify(actual);
	const b = JSON.stringify(expected);
	if (a !== b) throw new Error(label + "：期望 " + b + "，实际 " + a);
};
const inside = (child, parent) => {
	const norm = (p) => String(p).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
	return norm(child) === norm(parent) || norm(child).startsWith(norm(parent) + "/");
};

function fakeChild(pid, emit) {
	const child = new EventEmitter();
	child.pid = pid;
	child.stdout = new EventEmitter();
	child.stderr = new EventEmitter();
	child.kill = () => {
		setTimeout(() => child.emit("exit", 0, "SIGTERM"), 0);
		return true;
	};
	child.unref = () => {};
	if (emit) emit(child);
	return child;
}

const closeSoon = (code, pid) => {
	const child = fakeChild(pid);
	setTimeout(() => child.emit("close", code, null), 0);
	return child;
};

/**
 * 假 spawn：记录 options（env/cwd/shell），同时兼容两种命令形态：
 *   - bin.js 形态：args 是独立参数（--dump-config / plugin / --no-open）；
 *   - cmd.exe 包装形态（win32 无 bin.js）：所有参数在 args[3] 一行字符串里。
 */
function createSpawn({ port = 33091 } = {}) {
	const calls = [];
	const spawn = (command, args = [], options = {}) => {
		const cmd = String(command);
		const argv = args.map(String);
		calls.push({ command: cmd, args: argv, options: { ...options } });
		const line = argv.join(" ");
		if (/taskkill/i.test(cmd)) return closeSoon(0, 2000 + calls.length);
		if (/--dump-config/.test(line)) return closeSoon(0, 2000 + calls.length);
		if (/(^|\s)plugin(\s|$)/.test(line)) return closeSoon(0, 3000 + calls.length);
		if (/--no-open/.test(line)) {
			const child = fakeChild(4242);
			setTimeout(() => child.stdout.emit("data", "dsh web: http://127.0.0.1:" + port + "/?token=secret-token-abc\n"), 0);
			return child;
		}
		return closeSoon(0, 2000 + calls.length);
	};
	return { spawn, calls };
}

function createFsx() {
	const calls = { mkdir: [] };
	return {
		existsSync: () => false,
		mkdirSync: (path) => { calls.mkdir.push(String(path)); },
		readFileSync: () => {
			throw new Error("ENOENT");
		},
		writeFileSync: () => {},
		rmSync: () => {},
		calls
	};
}

const HOST_SENSITIVE = [
	"G2_TEST_API_KEY",
	"G2_TEST_ACCESS_TOKEN",
	"G2_TEST_CLIENT_SECRET",
	"NODE_OPTIONS",
	"AWS_SECRET_ACCESS_KEY",
	"DSH_TEST_CREDENTIAL"
];

for (const key of HOST_SENSITIVE) process.env[key] = "host-secret-" + key;
process.env.HTTP_PROXY = "http://user:pass@proxy.invalid:8080";
process.env.HTTPS_PROXY = "http://proxy.invalid:8080";

const SHADOW_HOME = join(tmpdir(), "drydock-shadow-env-test-home");

// ---------------------------------------------------------------- ① 白名单

await check("buildShadowEnv：不含宿主凭据键，HOME/TEMP/APPDATA 指向隔离目录", async () => {
	const env = buildShadowEnv({ dshHome: SHADOW_HOME, port: 33091, baseEnv: process.env });
	assert(env.PATH, "应保留 PATH");
	assert(env.SystemRoot || process.platform !== "win32", "Windows 应保留 SystemRoot");
	assert(env.ComSpec || process.platform !== "win32", "Windows 应保留 ComSpec");
	for (const key of HOST_SENSITIVE) {
		assert(!Object.prototype.hasOwnProperty.call(env, key), "不应透传宿主敏感键 " + key);
	}
	for (const key of Object.keys(env)) {
		assert(!/(^|_)(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)(_|$)/i.test(key), "env 不应含凭据形状的键：" + key);
	}
	eq(env.DSH_HOME, SHADOW_HOME, "DSH_HOME");
	eq(env.DSH_ENGINE_PORT, "33091", "DSH_ENGINE_PORT");
	eq(env.TEMP, join(SHADOW_HOME, "tmp"), "TEMP");
	eq(env.TMP, join(SHADOW_HOME, "tmp"), "TMP");
	eq(env.USERPROFILE, join(SHADOW_HOME, "home"), "USERPROFILE");
	eq(env.HOME, join(SHADOW_HOME, "home"), "HOME");
	eq(env.APPDATA, join(SHADOW_HOME, "appdata", "roaming"), "APPDATA");
	eq(env.LOCALAPPDATA, join(SHADOW_HOME, "appdata", "local"), "LOCALAPPDATA");
});

await check("buildShadowEnv：带 userinfo 的代理/registry 凭据不透传，无凭据代理保留", async () => {
	const env = buildShadowEnv({ dshHome: SHADOW_HOME, baseEnv: process.env });
	assert(!Object.prototype.hasOwnProperty.call(env, "HTTP_PROXY"), "带凭据的 HTTP_PROXY 应丢弃");
	eq(env.HTTPS_PROXY, "http://proxy.invalid:8080", "无凭据 HTTPS_PROXY 应保留");
	const env2 = buildShadowEnv({
		dshHome: SHADOW_HOME,
		baseEnv: { npm_config_registry: "https://user:token@registry.invalid/", NO_PROXY: "localhost" }
	});
	assert(!Object.prototype.hasOwnProperty.call(env2, "npm_config_registry"), "带凭据的 registry 应丢弃");
	eq(env2.NO_PROXY, "localhost", "NO_PROXY 应保留");
	const env3 = buildShadowEnv({ dshHome: SHADOW_HOME, baseEnv: { NPM_CONFIG_REGISTRY: "https://registry.npmmirror.com/" } });
	eq(env3.NPM_CONFIG_REGISTRY, "https://registry.npmmirror.com/", "无凭据 registry 应保留");
	assert(!Object.keys(env3).some((k) => /^G2_TEST/.test(k)), "任何宿主测试凭据键都不应出现");
});

// ---------------------------------------------------------------- ② 候选进程 env / cwd

await check("runShadowBoot：所有真实 spawn 的 env 不含宿主敏感键，cwd/env 都在隔离目录内", async () => {
	const fake = createSpawn();
	const fsx = createFsx();
	const result = await runShadowBoot({
		spec: "dsh-drydock@1.1.5",
		dshHome: SHADOW_HOME,
		port: 33091,
		profile: "shadow-env-fix",
		timeoutMs: 6000,
		dshBin: join(SHADOW_HOME, "fake-bin.js"),
		deps: {
			spawn: fake.spawn,
			fsx,
			isPortFree: async () => true,
			isPidAlive: () => true,
			httpGet: async () => ({ status: 200 })
		}
	});
	assert(result.ok === true, "预演应成功：" + String(result.reason));
	assert(fake.calls.length >= 4, "应有 dump-config/plugin add/引擎/taskkill 多次 spawn");
	for (const call of fake.calls) {
		const env = call.options.env;
		assert(env && typeof env === "object", "spawn 必须传 env：" + call.command);
		for (const key of HOST_SENSITIVE) {
			assert(!Object.prototype.hasOwnProperty.call(env, key), "spawn env 泄露宿主敏感键 " + key + "（" + call.command + "）");
		}
		eq(env.DSH_HOME, SHADOW_HOME, "spawn env DSH_HOME");
		assert(inside(env.USERPROFILE, SHADOW_HOME), "USERPROFILE 应在隔离目录内：" + env.USERPROFILE);
		assert(inside(env.HOME, SHADOW_HOME), "HOME 应在隔离目录内：" + env.HOME);
		assert(inside(env.TEMP, SHADOW_HOME), "TEMP 应在隔离目录内：" + env.TEMP);
		assert(inside(env.APPDATA, SHADOW_HOME), "APPDATA 应在隔离目录内：" + env.APPDATA);
		assert(inside(call.options.cwd, SHADOW_HOME), "cwd 应在隔离目录内：" + call.options.cwd);
		assert(call.options.shell !== true, "spawn 不得带 shell:true");
	}
	assert(fsx.calls.mkdir.includes(join(SHADOW_HOME, "tmp")), "应创建隔离 tmp 目录");
	assert(fsx.calls.mkdir.includes(join(SHADOW_HOME, "home")), "应创建隔离 home 目录");
	assert(fsx.calls.mkdir.includes(join(SHADOW_HOME, "cwd")), "应创建隔离 cwd 目录");
});

await check("runShadowBoot：显式 cwd 仍被尊重（仅默认值隔离）", async () => {
	const fake = createSpawn();
	const cwd = mkdtempSync(join(tmpdir(), "drydock-shadow-cwd-"));
	try {
		await runShadowBoot({
			spec: "dsh-drydock@1.1.5",
			dshHome: SHADOW_HOME,
			port: 33091,
			profile: "shadow-env-cwd",
			timeoutMs: 6000,
			cwd,
			dshBin: join(SHADOW_HOME, "fake-bin.js"),
			deps: {
				spawn: fake.spawn,
				fsx: createFsx(),
				isPortFree: async () => true,
				isPidAlive: () => true,
				httpGet: async () => ({ status: 200 })
			}
		});
		for (const call of fake.calls) eq(call.options.cwd, cwd, "显式 cwd");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- ③ B-05：无 shell:true

await check("runShadowBoot：无 node bin.js 时不使用 shell:true；win32 走 cmd.exe /d /s /c 逐参引用", async () => {
	const fake = createSpawn();
	const result = await runShadowBoot({
		spec: "dsh-drydock@1.1.5",
		dshHome: SHADOW_HOME,
		port: 33091,
		profile: "shadow-env-shell",
		timeoutMs: 6000,
		dshBin: "not-a-node-script",
		dsh: "dsh",
		deps: {
			spawn: fake.spawn,
			fsx: createFsx(),
			isPortFree: async () => true,
			isPidAlive: () => true,
			httpGet: async () => ({ status: 200 })
		}
	});
	assert(result.ok === true, "预演应成功：" + String(result.reason));
	assert(fake.calls.length > 0, "应有 spawn");
	for (const call of fake.calls) {
		assert(call.options.shell !== true, "不得 shell:true：" + call.command + " " + call.args.join(" "));
		if (process.platform === "win32" && !/taskkill/i.test(call.command)) {
			assert(/cmd(\.exe)?$/i.test(call.command), "win32 无 bin.js 应经 cmd.exe 启动：" + call.command);
			eq(call.args.slice(0, 3), ["/d", "/s", "/c"], "cmd.exe 参数");
			assert(call.args.length === 4, "cmd.exe 只接受一条命令字符串");
			assert(call.args[3].startsWith("\"") && call.args[3].endsWith("\""), "整条命令外层再包一层引号（/s 会剥掉最外层）");
			assert(call.options.windowsVerbatimArguments === true, "cmd.exe spawn 启用 windowsVerbatimArguments（不把内层引号转义成 \\\"）");
		}
	}
});

if (process.platform === "win32") {
	await check("runShadowBoot：win32 cmd 包装对含 % 的参数拒绝执行（不交给 shell 展开）", async () => {
		const fake = createSpawn();
		const result = await runShadowBoot({
			spec: "dsh-drydock@1.1.5",
			dshHome: SHADOW_HOME,
			port: 33091,
			profile: "shadow-env-percent",
			timeoutMs: 3000,
			dshBin: "not-a-node-script",
			dsh: "ds%h",
			deps: {
				spawn: fake.spawn,
				fsx: createFsx(),
				isPortFree: async () => true,
				isPidAlive: () => true,
				httpGet: async () => ({ status: 200 })
			}
		});
		assert(result.ok === false, "含 % 的 dsh 命令应失败而不是被 shell 展开");
		assert(/拒绝执行/.test(String(result.reason)), "失败原因应写明拒绝：" + String(result.reason));
		assert(fake.calls.length === 0, "不应真的 spawn 出子进程");
	});
}

// ---------------------------------------------------------------- 汇总

let failed = 0;
for (const item of results) {
	if (item.ok) {
		console.log("PASS  " + item.name);
	} else {
		failed += 1;
		console.log("FAIL  " + item.name + " → " + item.detail);
	}
}
console.log("\n" + (failed === 0 ? "PASS" : "FAIL") + " " + (results.length - failed) + " / FAIL " + failed);
process.exit(failed === 0 ? 0 : 1);
