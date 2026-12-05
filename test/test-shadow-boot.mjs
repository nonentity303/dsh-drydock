#!/usr/bin/env node
/**
 * test-shadow-boot.mjs — 自更新预演（`lib/shadow-boot.mjs`）的离线契约测试。
 *
 * 钉住的契约（全部用注入的假 spawn / 假 fsx 驱动，**不起真实引擎、不碰真实磁盘**）：
 *   ① 端口守卫：3080/3081/33080 在禁用列表里一律拒绝；显式端口已被监听也拒绝；两种情况都不 spawn；
 *   ② 隔离守卫：dshHome 等于 / 位于用户真实 `~/.dsh` 时立即 ok:false，不写任何东西；
 *   ③ 成功路径：steps 顺序 prepare→install→start→ready→stop→cleanup，端口/目录清理，token 脱敏；
 *   ④ 装包失败：ok:false + phase=install + 引擎从未启动 + 仍清理临时 profile；
 *   ⑤ 启动超时：ok:false + phase=start，但会 kill 进程树并清理（不留现场）；
 *   ⑥ 清理失败：ok 仍 true，cleanup.leftovers 非空且 reason 有提示；
 *   ⑦ keep=true：保留隔离目录（不删、cleanup.kept=true）；
 *   ⑧ 默认 spec 取本包 package.json 的 version；本地 tgz 路径不存在时在 prepare 阶段就拒。
 *
 * 用法：node test/test-shadow-boot.mjs
 * 退出码：0 = 全绿；1 = 有 FAIL。
 */
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { runShadowBoot, summarizeShadowBoot } from "../lib/shadow-boot.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------- 测试脚手架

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

/** 假的子进程：EventEmitter + stdout/stderr 流（模块只用到 on/once/emit/pid/kill/unref）。 */
function fakeChild(pid) {
	const child = new EventEmitter();
	child.pid = pid;
	child.stdout = new EventEmitter();
	child.stderr = new EventEmitter();
	child.kill = () => {
		setTimeout(() => child.emit("exit", 0, "SIGTERM"), 0);
		return true;
	};
	child.unref = () => {};
	return child;
}

/**
 * 假 spawn：按参数分流 —— taskkill / --dump-config / plugin add / --no-open（引擎）/ 其它。
 * 引擎成功场景会在 stdout 里吐带 token 的入口 URL（与真实引擎第一行同形）。
 */
function createSpawn({ port = 33091, addCode = 0, initCode = 0, engine = "ready", taskkillCode = 0, addStderr = null } = {}) {
	const calls = [];
	const state = { engineChild: null };
	const closeSoon = (code) => {
		const child = fakeChild(2000 + calls.length);
		setTimeout(() => child.emit("close", code, null), 0);
		return child;
	};
	const spawn = (command, args = []) => {
		calls.push({ command: String(command), args: args.map(String) });
		if (/taskkill/i.test(String(command))) return closeSoon(taskkillCode);
		if (args.includes("--dump-config")) return closeSoon(initCode);
		if (args.includes("plugin")) {
			if (addStderr !== null) {
				const child = fakeChild(3000 + calls.length);
				setTimeout(() => child.stderr.emit("data", String(addStderr)), 0);
				setTimeout(() => child.emit("close", addCode, null), 5);
				return child;
			}
			return closeSoon(addCode);
		}
		if (args.includes("--no-open")) {
			const child = fakeChild(4242);
			state.engineChild = child;
			if (engine === "ready") {
				setTimeout(() => child.stdout.emit("data", "dsh web: http://127.0.0.1:" + port + "/?token=secret-token-abc\n"), 0);
			}
			return child;
		}
		return closeSoon(0);
	};
	return { spawn, calls, state };
}

/** 假 fsx：默认"什么都不存在"（预演前的隔离目录是干净的）；rmSync 只记账不落盘。 */
function createFsx({ rmFails = false, version = null } = {}) {
	const calls = { rm: [], mkdir: [], write: [] };
	const fsx = {
		existsSync: () => false,
		mkdirSync: (path) => { calls.mkdir.push(String(path)); },
		readFileSync: (path) => {
			if (version !== null) return JSON.stringify({ name: "dsh-drydock", version });
			throw new Error("ENOENT: " + String(path));
		},
		writeFileSync: (path) => { calls.write.push(String(path)); },
		rmSync: (path) => {
			calls.rm.push(String(path));
			if (rmFails) throw new Error("EBUSY: 文件被占用");
		}
	};
	return { fsx, calls };
}

const SHADOW_HOME = join(tmpdir(), "drydock-shadow-boot-test-home");

/**
 * 组装一次预演的入参：假 spawn + 假 fsx + 假端口/pid/HTTP 探测。
 * `isPortFree` 默认"全部空闲"，`httpStatus` 默认 200。
 */
function scenario({ port = 33091, addCode = 0, initCode = 0, engine = "ready", rmFails = false, version = null, isPortFree = null, httpStatus = 200, addStderr = null, extra = {} } = {}) {
	const fake = createSpawn({ port, addCode, initCode, engine, addStderr });
	const fakeFsx = createFsx({ rmFails, version });
	const options = {
		spec: "dsh-drydock@1.1.5",
		dshHome: SHADOW_HOME,
		port,
		profile: "shadow-test",
		timeoutMs: 6000,
		keep: false,
		deps: {
			spawn: fake.spawn,
			fsx: fakeFsx.fsx,
			isPortFree: isPortFree ?? (async () => true),
			isPidAlive: () => true,
			httpGet: async () => ({ status: httpStatus })
		},
		...extra
	};
	return { options, fake, fakeFsx };
}

const realDshHome = () => join(process.env.USERPROFILE || homedir(), ".dsh");

// ---------------------------------------------------------------- ① 端口守卫

await check("端口守卫：3080/3081/33080 一律拒绝（连 spawn 都不发生）", async () => {
	for (const port of [3080, 3081, 33080]) {
		const { options, fake } = scenario({ port });
		const result = await runShadowBoot(options);
		assert(result.ok === false, "端口 " + port + " 应被拒绝");
		eq(result.phase, "prepare", "端口 " + port + " 的失败阶段");
		assert(/禁用/.test(result.reason ?? ""), "端口 " + port + " 的原因应提到禁用列表：" + result.reason);
		eq(fake.calls.length, 0, "端口 " + port + " 不应 spawn 任何进程");
	}
});

await check("端口已被监听 → 拒绝（不 spawn、不改任何文件）", async () => {
	const { options, fake, fakeFsx } = scenario({ port: 33091, isPortFree: async () => false });
	const result = await runShadowBoot(options);
	eq(result.ok, false, "应失败");
	eq(result.phase, "prepare", "phase");
	assert(/监听|占用/.test(result.reason ?? ""), "原因应说明被占用：" + result.reason);
	eq(fake.calls.length, 0, "不应 spawn");
	eq(fakeFsx.calls.mkdir.length, 0, "不应创建隔离目录");
});

// ---------------------------------------------------------------- ② 隔离守卫

await check("dshHome 等于/位于用户真实 ~/.dsh → 拒绝", async () => {
	const home = realDshHome();
	for (const dshHome of [home, join(home, "profiles", "shadow-x")]) {
		const { options, fake, fakeFsx } = scenario();
		const result = await runShadowBoot({ ...options, dshHome });
		eq(result.ok, false, dshHome + " 应被拒绝");
		eq(result.phase, "prepare", "phase");
		assert(/真实|~\/\.dsh/.test(result.reason ?? ""), "原因应点明真实 ~/.dsh：" + result.reason);
		eq(fake.calls.length, 0, "不应 spawn");
		eq(fakeFsx.calls.mkdir.length, 0, "不应创建目录");
	}
});

// ---------------------------------------------------------------- ③ 成功路径

await check("全流程成功：steps 顺序正确 + 端口/目录清理 + token 脱敏", async () => {
	const { options, fake, fakeFsx } = scenario({ port: 33091 });
	const result = await runShadowBoot(options);
	assert(result.ok === true, "应成功：" + String(result.reason ?? "") + "（steps=" + JSON.stringify(result.steps) + "）");
	eq(result.steps.map((step) => step.phase), ["prepare", "install", "start", "ready", "stop", "cleanup"], "steps 顺序");
	eq(result.steps.every((step) => step.ok === true), true, "每一步都应成功");
	eq(result.phase, "done", "成功时 phase");
	eq(result.port, 33091, "端口");
	eq(result.profile, "shadow-test", "profile");
	eq(result.spec, "dsh-drydock@1.1.5", "spec");
	eq(result.dshHome, SHADOW_HOME, "dshHome");
	eq(result.cleanup.ok, true, "cleanup.ok");
	eq(result.cleanup.leftovers, [], "无残留");
	eq(result.cleanup.kept, false, "未保留");
	eq(fakeFsx.calls.rm.length, 1, "应删除临时 profile 一次");
	assert(fake.calls.some((call) => call.args.includes("--no-open")), "应起过一次引擎");
	assert(fake.calls.some((call) => call.args.includes("plugin")), "应装过一次包");
	if (process.platform === "win32") {
		assert(fake.calls.some((call) => /taskkill/i.test(call.command)), "Windows 应用 taskkill 停引擎");
	}
	assert(typeof result.ms === "number" && result.ms >= 0, "ms 是数字");
	assert(!result.logTail.includes("secret-token-abc"), "token 必须脱敏：" + result.logTail);
	assert(/预演：通过/.test(summarizeShadowBoot(result).text), "摘要文案");
});

await check("装包失败（registry 没有该版本）→ 原因追加「预期失败」提示", async () => {
	const { options } = scenario({ addCode: 1, addStderr: "ERR_PNPM_FETCH_404  No matching version found for dsh-drydock@1.1.5" });
	const result = await runShadowBoot(options);
	eq(result.ok, false, "ok");
	eq(result.phase, "install", "phase");
	assert(/registry 上还没有这个版本/.test(result.reason ?? ""), "应追加 registry 无版本提示：" + result.reason);
	assert(/预期失败/.test(result.reason ?? ""), "提示应说明是预期失败：" + result.reason);
});

// ---------------------------------------------------------------- ④ 安装失败

await check("装包失败 → ok:false / phase=install / 引擎未启动 / 仍清理", async () => {
	const { options, fake, fakeFsx } = scenario({ addCode: 1 });
	const result = await runShadowBoot(options);
	eq(result.ok, false, "ok");
	eq(result.phase, "install", "phase");
	assert(/安装/.test(result.reason ?? ""), "原因应说明安装失败：" + result.reason);
	assert(/退出码 1/.test(result.reason ?? ""), "原因应带退出码：" + result.reason);
	eq(fake.calls.filter((call) => call.args.includes("--no-open")).length, 0, "不能起引擎");
	assert(result.steps.some((step) => step.phase === "install" && step.ok === false), "install 失败步骤");
	assert(result.steps.some((step) => step.phase === "cleanup"), "仍然有清理步骤");
	eq(fakeFsx.calls.rm.length, 1, "init 成功后应清理临时 profile");
	assert(/预演：失败/.test(summarizeShadowBoot(result).text), "失败摘要文案");
});

await check("模板 profile 初始化失败 → 未创建 profile 时不做删除，cleanup 仍 ok", async () => {
	const { options, fake, fakeFsx } = scenario({ initCode: 1 });
	const result = await runShadowBoot(options);
	eq(result.ok, false, "ok");
	eq(result.phase, "install", "phase");
	eq(fake.calls.filter((call) => call.args.includes("--no-open")).length, 0, "不能起引擎");
	eq(fakeFsx.calls.rm.length, 0, "未创建 profile 时不应尝试删除");
	eq(result.cleanup.ok, true, "cleanup.ok");
});

// ---------------------------------------------------------------- ⑤ 启动超时

await check("启动超时 → 失败于 start，但会 kill + cleanup", async () => {
	const { options, fake, fakeFsx } = scenario({ engine: "silent", httpStatus: 0 });
	const result = await runShadowBoot({ ...options, timeoutMs: 600 });
	eq(result.ok, false, "ok");
	eq(result.phase, "start", "phase");
	assert(/就绪|超时|token|应答/.test(result.reason ?? ""), "原因应说明未就绪：" + result.reason);
	if (process.platform === "win32") {
		assert(fake.calls.some((call) => /taskkill/i.test(call.command)), "应 kill 进程树");
	}
	assert(result.steps.some((step) => step.phase === "stop"), "应有停止步骤");
	assert(result.steps.some((step) => step.phase === "cleanup"), "应有清理步骤");
	eq(fakeFsx.calls.rm.length, 1, "应清理临时 profile");
});

// ---------------------------------------------------------------- ⑥ 清理失败

await check("清理失败 → leftovers 非空、ok 仍 true、reason 有提示", async () => {
	const { options } = scenario({ rmFails: true });
	const result = await runShadowBoot(options);
	eq(result.ok, true, "预演本身成功");
	eq(result.cleanup.ok, false, "cleanup.ok");
	eq(result.cleanup.leftovers.length, 1, "应有一条残留：" + JSON.stringify(result.cleanup.leftovers));
	assert(/残留/.test(result.reason ?? ""), "reason 应提示残留：" + result.reason);
	const cleanupStep = result.steps.find((step) => step.phase === "cleanup");
	assert(cleanupStep && /清理|删除/.test(cleanupStep.detail ?? ""), "清理步骤应说明失败");
});

// ---------------------------------------------------------------- ⑦ keep

await check("keep=true → 保留隔离目录（不删、cleanup.kept）", async () => {
	const { options, fakeFsx } = scenario({ extra: { keep: true } });
	const result = await runShadowBoot(options);
	eq(result.ok, true, "ok");
	eq(result.cleanup.ok, true, "cleanup.ok");
	eq(result.cleanup.kept, true, "kept");
	eq(fakeFsx.calls.rm.length, 0, "不应删除目录");
	const cleanupStep = result.steps.find((step) => step.phase === "cleanup");
	assert(/保留/.test(cleanupStep?.detail ?? ""), "清理步骤说明保留");
	assert(/隔离目录已保留/.test(summarizeShadowBoot(result).text), "摘要应说明保留");
});

// ---------------------------------------------------------------- ⑧ spec 解析

await check("默认 spec 取本包 package.json 的 version", async () => {
	const { options } = scenario({ version: "9.9.9" });
	const result = await runShadowBoot({ ...options, spec: undefined });
	eq(result.spec, "dsh-drydock@9.9.9", "默认 spec");
	eq(result.ok, true, "ok");
});

await check("本地 tgz 路径不存在 → prepare 失败且不 spawn", async () => {
	const { options, fake } = scenario();
	const result = await runShadowBoot({ ...options, spec: join(SHADOW_HOME, "nope.tgz") });
	eq(result.ok, false, "ok");
	eq(result.phase, "prepare", "phase");
	assert(/tgz/.test(result.reason ?? ""), "原因应提到 tgz：" + result.reason);
	eq(fake.calls.length, 0, "不应 spawn");
});

// ---------------------------------------------------------------- ⑨ 自动选端口

await check("自动选端口：从 33090 起探测，跳过占用端口", async () => {
	const probed = [];
	const { options } = scenario({ isPortFree: async (port) => { probed.push(port); return port === 33092; } });
	const result = await runShadowBoot({ ...options, port: undefined });
	eq(result.ok, true, "ok");
	eq(result.port, 33092, "选中端口");
	assert(probed.slice(0, 3).join(",") === "33090,33091,33092", "探测顺序：" + probed.join(","));
});

// ---------------------------------------------------------------- ⑩ 隔离目录默认值（1.1.5 装机回归）
// 事故：host 曾把 `<DSH_HOME>/.drydock/shadow` 当 dshHome 传进来（在用户真实 ~/.dsh 里），
// 模块守卫正确拒绝 →「预演：0s 失败 · 阶段 prepare · dshHome 不能是 / 位于用户真实 ~/.dsh」。
// 现在默认值必须在系统临时目录、且 host 不许再自己拼路径。

await check("默认隔离目录：系统临时目录下、不在用户真实 ~/.dsh 里", async () => {
	const { DEFAULT_SHADOW_HOME } = await import("../lib/shadow-boot.mjs");
	assert(isAbsolute(DEFAULT_SHADOW_HOME), "默认值必须是绝对路径：" + DEFAULT_SHADOW_HOME);
	eq(DEFAULT_SHADOW_HOME, join(tmpdir(), "dsh-drydock-shadow"), "默认值");
	const realHome = join(process.env.USERPROFILE || homedir(), ".dsh");
	const norm = (p) => resolve(p).toLowerCase().replace(/[\\/]+$/, "");
	assert(!norm(DEFAULT_SHADOW_HOME).startsWith(norm(realHome) + sep) && norm(DEFAULT_SHADOW_HOME) !== norm(realHome), "默认值不得位于真实 ~/.dsh：" + DEFAULT_SHADOW_HOME);
});

await check("host 不再自己拼 dshHome（静态回归）", async () => {
	const source = readFileSync(join(ROOT, "lib", "index.js"), "utf8");
	assert(!/dshHome:\s*join\(\s*dshHome/.test(source), "lib/index.js 不应再把 <DSH_HOME>/.drydock/... 传给 runShadowBoot");
	assert(/lib\/shadow-boot\.mjs` 的默认值/.test(source), "应当在调用处写明「用模块默认值」的理由");
});

await check("CLI 帮助不再声称隔离目录在工作区里", async () => {
	const help = readFileSync(join(ROOT, "bin", "drydock-update.mjs"), "utf8");
	assert(!/dsh-test-engine-shadow/.test(help), "bin/drydock-update.mjs 里不应再有旧默认路径");
	assert(resolve(tmpdir()).toLowerCase().slice(0, 3).length === 3, "tmpdir 可解析");
});

// ---------------------------------------------------------------- ⑪ 1.1.7 隔离 pnpm store（真机 bug 回归）
// 事故：自更新「预演当前版本」装同名同版本包时，pnpm 全局 store 的**共享硬链接 inode** 被 link/unlink，
// 真实 profile 里 `lib/client.js` 的 ctime 改变 → DSH 客户端 HMR 按 mtime+ctime+size 算 rev → 重载
// dsh-drydock 客户端 → 布局 retainMainPanels 把 activePanelId 清空 → 界面莫名切回会话。
// 修法：预演的所有 `dsh plugin add/install` 都带 `--config.store-dir=<dshHome>/pnpm-store`，
// 不让隔离 profile 的硬链接指向真实 store 的 inode；并补 `--config.minimumReleaseAge=0`（模板 profile 没这条）。

await check("隔离 pnpm store：所有 plugin add 都带隔离 store-dir 与 minimumReleaseAge=0", async () => {
	const { options, fake } = scenario();
	const result = await runShadowBoot(options);
	eq(result.ok, true, "ok");
	const expectedStore = join(SHADOW_HOME, "pnpm-store");
	const addCalls = fake.calls.filter((call) => call.args.includes("plugin"));
	assert(addCalls.length > 0, "应有 plugin add 调用");
	for (const call of addCalls) {
		assert(call.args.includes("--config.store-dir=" + expectedStore), "缺少隔离 store 参数：" + call.args.join(" "));
		assert(call.args.includes("--config.minimumReleaseAge=0"), "缺少 minimumReleaseAge=0：" + call.args.join(" "));
	}
	eq(result.storeDir, expectedStore, "result.storeDir");
});

await check("组合预演：每一个 add 也带隔离 store 参数", async () => {
	const { options, fake } = scenario();
	const result = await runShadowBoot({ ...options, specs: ["a@1.0.0", "b@2.0.0"] });
	eq(result.ok, true, "ok");
	const adds = fake.calls.filter((call) => call.args.includes("plugin"));
	eq(adds.length, 2, "组合预演应逐个装 2 次");
	for (const call of adds) assert(call.args.includes("--config.store-dir=" + join(SHADOW_HOME, "pnpm-store")), "组合预演缺隔离 store");
});

// ---------------------------------------------------------------- ⑫ 1.1.7 全环境预演（整份 profile 依赖集）

await check("全环境预演：一条 add 装完整份依赖集 + spec 标 full-env + 结果带 store", async () => {
	const fullDeps = { "dsh-drydock": "1.1.7", "some-plugin": "2.0.0", "@scope/other": "3.1.4" };
	const { options, fake } = scenario({ extra: { fullDeps } });
	const result = await runShadowBoot(options);
	eq(result.ok, true, "ok：" + String(result.reason ?? ""));
	eq(result.spec, "full-env:3", "spec");
	const addCalls = fake.calls.filter((call) => call.args.includes("plugin"));
	eq(addCalls.length, 1, "全环境应一次装完（一条 plugin add）");
	const args = addCalls[0].args;
	for (const spec of ["dsh-drydock@1.1.7", "some-plugin@2.0.0", "@scope/other@3.1.4"]) {
		assert(args.includes(spec), "缺少依赖 " + spec + "：" + args.join(" "));
	}
	assert(/全环境预演已装入 3 个包/.test(JSON.stringify(result.steps)), "install 步骤应说明全环境：" + JSON.stringify(result.steps));
	eq(result.storeDir, join(SHADOW_HOME, "pnpm-store"), "storeDir");
});

await check("全环境预演：依赖超过 60 个时分批装，不撞命令行长度", async () => {
	const fullDeps = {};
	for (let i = 0; i < 70; i += 1) fullDeps["pkg-" + i] = "1.0.0";
	const { options, fake } = scenario({ extra: { fullDeps } });
	const result = await runShadowBoot(options);
	eq(result.ok, true, "ok");
	const addCalls = fake.calls.filter((call) => call.args.includes("plugin"));
	eq(addCalls.length, 2, "70 个依赖应分 2 批（60 + 10）");
	eq(result.spec, "full-env:70", "spec");
});

await check("全环境预演：安装失败 → phase=install 且原因写明全环境", async () => {
	const { options } = scenario({ addCode: 1, addStderr: "ERR_PNPM_PEER_DEP_ISSUES peer boom", extra: { fullDeps: { a: "1.0.0" } } });
	const result = await runShadowBoot(options);
	eq(result.ok, false, "ok");
	eq(result.phase, "install", "phase");
	assert(/全环境预演安装失败/.test(result.reason ?? ""), "原因应写明全环境：" + result.reason);
});

await check("fullDeps 为空/非法 → 不当作全环境，回落单包 spec 路径", async () => {
	const { options, fake } = scenario({ extra: { fullDeps: {} } });
	const result = await runShadowBoot(options);
	eq(result.ok, true, "ok");
	eq(result.spec, "dsh-drydock@1.1.5", "空 fullDeps 应回落单包 spec");
	const addCalls = fake.calls.filter((call) => call.args.includes("plugin"));
	assert(addCalls.some((call) => call.args.includes("dsh-drydock@1.1.5")), "应走单包路径");
});

// ---------------------------------------------------------------- 汇总

let passed = 0;
let failed = 0;
for (const item of results) {
	if (item.ok) {
		passed++;
		console.log("PASS  " + item.name);
	} else {
		failed++;
		console.log("FAIL  " + item.name + "  |  " + item.detail);
	}
}
console.log("");
console.log("PASS " + passed + " / FAIL " + failed);
if (failed > 0) process.exit(1);
