// test-preflight-roots.mjs — verifyProfile 的全局 npm 根解析回归（2026-12-03）。
//
// 背景（CI 实证）：1.1.4 的 `lib/preflight.mjs` 在解析全局 npm 根时写
//   join(process.env.LOCALAPPDATA || process.env.APPDATA, "npm", "node_modules")
// 在 Linux runner 上两个变量都不存在 → `join(undefined, …)` 抛 ERR_INVALID_ARG_TYPE，
// `.filter(Boolean)` 根本来不及生效，导致 `test-launcher.mjs --strict` 在 ubuntu 腿必红
// （堆栈：resolveBundleExportsPatch → verifyProfile）。Windows 上永远复现不到，所以必须有这条测试。
//
// 这条测试**真的把 APPDATA / LOCALAPPDATA 删掉**再调用 verifyProfile，覆盖 Linux 形状；
// 结束后恢复环境变量。全程离线、只用临时目录。
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyProfile } from "../lib/preflight.mjs";
import { npmGlobalRootsFor } from "../lib/platform.js";

let passed = 0;
let failed = 0;
function assert(cond, msg) {
	if (cond) {
		passed += 1;
		console.log(`PASS  ${msg}`);
	} else {
		failed += 1;
		console.error(`FAIL  ${msg}`);
	}
}

const saved = { APPDATA: process.env.APPDATA, LOCALAPPDATA: process.env.LOCALAPPDATA };
const dir = mkdtempSync(join(tmpdir(), "drydock-preflight-roots-"));
try {
	writeFileSync(join(dir, "package.json"), JSON.stringify({
		name: "fixture-profile",
		dependencies: { "@deepseek-ai/dsh-base": "^0.2.2-rc.5" },
		"dsh.bundle": { patch: "./cordis.patch.yml" }
	}, null, 2));
	writeFileSync(join(dir, "cordis.patch.yml"), "[]\n");

	// ① Linux 形状：两个 Windows 变量都不存在时，verifyProfile 不得抛异常（旧代码在这里崩）
	delete process.env.APPDATA;
	delete process.env.LOCALAPPDATA;
	let linuxResult = null;
	let linuxError = null;
	try {
		linuxResult = verifyProfile(dir);
	} catch (error) {
		linuxError = error;
	}
	assert(linuxError === null, `Linux 形状（无 APPDATA/LOCALAPPDATA）下 verifyProfile 不抛异常${linuxError ? `（实际 ${linuxError.message}）` : ""}`);
	assert(linuxResult !== null && typeof linuxResult.ok === "boolean", "Linux 形状下返回 {ok:boolean} 结构");
	assert(Array.isArray(linuxResult?.issues), "Linux 形状下 issues 是数组");
	assert(
		linuxResult?.issues?.every((issue) => typeof issue?.reason === "string" && issue.reason !== ""),
		"每个 issue 都有非空 reason（不出现 undefined 文案）"
	);

	// ② Windows 形状还原后同样可用（回归环境变量恢复逻辑本身）
	process.env.APPDATA = saved.APPDATA ?? "C:\\Users\\fixture\\AppData\\Roaming";
	const windowsResult = verifyProfile(dir);
	assert(typeof windowsResult.ok === "boolean", "Windows 形状下 verifyProfile 正常返回");
	assert(Array.isArray(windowsResult.issues), "Windows 形状下 issues 是数组");

	// ③ platform.js 的候选表本身是纯函数：不依赖真实环境，也不抛
	const linuxRoots = npmGlobalRootsFor("linux", {}, "/home/ci");
	assert(Array.isArray(linuxRoots) && linuxRoots.length >= 2, "linux 候选表非空（$HOME + 系统前缀）");
	assert(linuxRoots.includes("/usr/local/lib/node_modules"), "linux 候选表含 /usr/local/lib/node_modules");
	assert(!linuxRoots.some((root) => typeof root !== "string" || root.trim() === ""), "linux 候选表无空值/非字符串");
	const winRoots = npmGlobalRootsFor("win32", {}, "C:\\Users\\ci");
	assert(Array.isArray(winRoots) && winRoots.length === 0, "win32 缺 APPDATA 时返回空数组（不编路径）");
	const winRoots2 = npmGlobalRootsFor("win32", { APPDATA: "C:\\Users\\ci\\AppData\\Roaming" }, "C:\\Users\\ci");
	assert(winRoots2.length === 1 && winRoots2[0].includes("npm"), "win32 有 APPDATA 时给出 npm 全局根");
} finally {
	if (saved.APPDATA === undefined) delete process.env.APPDATA;
	else process.env.APPDATA = saved.APPDATA;
	if (saved.LOCALAPPDATA === undefined) delete process.env.LOCALAPPDATA;
	else process.env.LOCALAPPDATA = saved.LOCALAPPDATA;
	rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${failed === 0 ? "PASS" : "FAIL"} ${passed} / ${passed + failed}`);
if (failed > 0) process.exit(1);
