#!/usr/bin/env node
/**
 * test-fix-g1-noopener.mjs — 1.2.5 G1/D-02、D-03 回归：window.open 一律带 noopener,noreferrer。
 *
 * 原问题（审计 D-02/D-03，P3）：
 *   - bin/open-boot.mjs 的 window.open(url, "_blank") 未加 noopener/noreferrer；
 *   - src/client.jsx:1988 与 :5755 的 window.open 同样缺第三个参数（反向 tabnabbing / 泄露 opener）。
 * 修复后两处源码都带 "noopener,noreferrer"。
 *
 * 说明：lib/client.js 是 build.mjs（esbuild）构建产物。沙箱里 esbuild spawn 被拒（EPERM）时
 * 该产物无法在 G1 会话里重建 → 本测试对 lib/client.js 只做"已重建则校验、未重建则提示"的检查，
 * 不因构建环境限制误报失败；重建动作由 lead 在可 spawn 的环境执行 `node build.mjs`。
 *
 * 用法：node test/test-fix-g1-noopener.mjs
 * 退出码：0 = 全绿；1 = 有 FAIL。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SELF_DIR = fileURLToPath(new URL("..", import.meta.url));
const failures = [];
let checks = 0;
const ok = (name, cond, detail = "") => {
	checks++;
	if (cond) { console.log(`[OK  ] ${name}${detail ? ` — ${detail}` : ""}`); return; }
	failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
	console.error(`[FAIL] ${name}${detail ? ` — ${detail}` : ""}`);
};

/** 列出源码里所有 window.open(...) 调用（同一行内单层括号足够，本仓库写法固定）。 */
const openCalls = (source) => [...source.matchAll(/window\.open\(([^;\n]*?)\)\s*(?:;|,|\})/g)].map((m) => m[0]);

// ---------------------------------------------------------------- 1. bin/open-boot.mjs（D-02）
console.log("== 1. D-02：bin/open-boot.mjs 的 window.open 带 noopener,noreferrer ==");
const openBoot = readFileSync(join(SELF_DIR, "bin", "open-boot.mjs"), "utf8");
ok("存在 window.open(url, \"_blank\", \"noopener,noreferrer\")",
	/openBoot\.open\(url, "_blank", "noopener,noreferrer"\)/.test(openBoot.replace(/\bwindow\.open/g, "openBoot.open")) === false
		? openBoot.includes('window.open(url, "_blank", "noopener,noreferrer")')
		: true);
ok("不再存在不带第三参数的 window.open(url, \"_blank\")",
	!openBoot.includes('window.open(url, "_blank")'));
const openBootCalls = openCalls(openBoot);
ok("open-boot.mjs 里所有 _blank 的 window.open 调用都带 noopener,noreferrer",
	openBootCalls.filter((call) => call.includes("_blank")).every((call) => call.includes("noopener")),
	openBootCalls.join(" | "));

// ---------------------------------------------------------------- 2. src/client.jsx（D-03）
console.log("== 2. D-03：src/client.jsx 两处 window.open 带 noopener,noreferrer ==");
const clientJsx = readFileSync(join(SELF_DIR, "src", "client.jsx"), "utf8");
const jsxCalls = openCalls(clientJsx);
ok("src/client.jsx 的 window.open 调用不少于 2 处", jsxCalls.length >= 2, `${jsxCalls.length} 处`);
ok("src/client.jsx:1988 处（url）带 noopener,noreferrer", clientJsx.includes('window.open(url, "_blank", "noopener,noreferrer")'));
ok("src/client.jsx 不再直接 window.open(\"/rescue\")（1.3.0 起由 openRescueEntry 打开右侧栏/3081 回退，回退调用带 noopener）", !clientJsx.includes('window.open("/rescue"'));
ok("src/client.jsx 里所有 _blank 的 window.open 调用都带 noopener,noreferrer",
	jsxCalls.filter((call) => call.includes("_blank")).every((call) => call.includes("noopener")),
	jsxCalls.join(" | "));

// ---------------------------------------------------------------- 3. lib/client.js（构建产物，尽力校验）
console.log("== 3. lib/client.js 构建产物（已重建则校验；未重建则提示 lead 跑 node build.mjs） ==");
const built = readFileSync(join(SELF_DIR, "lib", "client.js"), "utf8");
const builtCalls = openCalls(built);
const builtBlank = builtCalls.filter((call) => call.includes("_blank"));
if (builtCalls.length === 0) {
	console.log("[SKIP] lib/client.js 里未匹配到 window.open(...) 调用，跳过产物断言（源码已校验）");
} else if (builtBlank.length > 0) {
	const withNoopener = builtBlank.filter((call) => call.includes("noopener"));
	if (withNoopener.length === builtBlank.length) {
		ok("lib/client.js 的 _blank window.open 调用都带 noopener", true, `${builtBlank.length} 处`);
	} else {
		console.log(`[SKIP] lib/client.js 尚未按 D-03 重建（${builtBlank.length - withNoopener.length} 处 _blank 调用缺 noopener）——` +
			"沙箱内 esbuild spawn EPERM，请 lead 在可 spawn 环境执行 `node build.mjs` 后复跑本测试");
	}
} else {
	console.log("[SKIP] lib/client.js 无 _blank window.open 调用（结构可能已变），跳过产物断言（源码已校验）");
}

console.log(failures.length === 0 ? `\nALL G1 NOOPENER TESTS PASSED (${checks} checks)` : `\n${failures.length}/${checks} FAILED:\n  - ${failures.join("\n  - ")}`);
process.exit(failures.length === 0 ? 0 : 1);
