// test-workflow-check.mjs — 「门禁现代化」自己的门禁：tools/dev/workflow-check.mjs 的回归（2026-12-03）。
//
// 为什么要有它：workflow-check 是用来拦住"CI 配置悄悄变坏"的脚本（permissions: write-all、
// 发布腿丢了 --provenance、test 腿没有 node 24、run: 空块、TAB 缩进）。它自己如果不被测，
// 就会变成"看着在跑、其实只认一种 YAML 写法"的假门禁——
// 1.1.5 就现场踩过一次：矩阵简写 `node: [22, 24]` 被旧实现判成"没有 node 24 腿"。
//
// 做法：用真实仓库的两个工作流 + 三个临时样例跑 CLI，只看退出码（0/1/2）；
// 子进程 stdio 用 ignore（本机沙箱禁管道，不抓输出也能判成败）。
// 注意：临时样例必须命名为 test.yml（脚本按 basename 判定 release/test/generic 角色）。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "tools", "dev", "workflow-check.mjs");
const dir = mkdtempSync(join(tmpdir(), "drydock-wfcheck-"));

let passed = 0;
let failed = 0;
function check(name, want, got) {
	if (got === want) {
		passed += 1;
		console.log(`PASS  ${name}（exit=${got}）`);
	} else {
		failed += 1;
		console.error(`FAIL  ${name}（期望 exit=${want}，实际 exit=${got}）`);
	}
}
function run(args) {
	const result = spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, stdio: "ignore" });
	return result.status;
}
/** 造一个只含 test.yml 的临时目录（角色判定看 basename）。 */
function fixture(name, text) {
	const home = join(dir, name);
	mkdirSync(home, { recursive: true });
	const file = join(home, "test.yml");
	writeFileSync(file, text, "utf8");
	return file;
}
const testWorkflow = (matrixNode, steps = "") => `name: Fixture Test
on:
  push:
    branches: [master]
permissions:
  contents: read
jobs:
  build:
    runs-on: ubuntu-latest
    strategy:
      matrix:
${matrixNode}
    steps:
      - uses: actions/checkout@v4
      - name: gate
        run: node tools/dev/gate-check.mjs
${steps}`;

try {
	// ① 真实仓库：两个工作流都必须过（本仓库常态）
	check("真实工作流两文件通过", 0, run([]));

	// ② 矩阵简写 `node: [22, 24]` 必须被判为"有 node 24 腿"（1.1.5 修复的回归点）
	const shorthand = fixture("shorthand", testWorkflow("        node: [22, 24]"));
	check("矩阵简写 node: [22, 24] 通过", 0, run(["--file", shorthand]));

	// ③ 只有 node 22 的 test 腿 → 必须失败
	const noNode24 = fixture("no24", testWorkflow("        node: [22]"));
	check("缺 node 24 腿会失败", 1, run(["--file", noNode24]));

	// ④ permissions: write-all → 必须失败
	const writeAll = fixture("writeall", testWorkflow("        node: [22, 24]").replace("contents: read", "write-all"));
	check("permissions: write-all 会失败", 1, run(["--file", writeAll]));

	// ⑤ 空 run 块 → 必须失败
	const emptyRun = fixture("emptyrun", testWorkflow("        node: [22, 24]", "      - name: empty\n        run:\n"));
	check("空 run 块会失败", 1, run(["--file", emptyRun]));

	// ⑥ 用法错误 → exit 2（未知参数不能被静默忽略）
	check("未知参数 exit 2", 2, run(["--definitely-not-a-flag"]));
} finally {
	rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${failed === 0 ? "PASS" : "FAIL"} ${passed} / ${passed + failed}`);
if (failed > 0) process.exit(1);
