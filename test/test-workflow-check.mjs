// test-workflow-check.mjs — 「门禁现代化」自己的门禁：tools/dev/workflow-check.mjs 的回归（2026-12-03）。
//
// 为什么要有它：workflow-check 是用来拦住"CI 配置悄悄变坏"的脚本（permissions: write-all、
// 发布腿丢了 --provenance、test 腿没有 node 24、run: 空块、TAB 缩进）。它自己如果不被测，
// 就会变成"看着在跑、其实只认一种 YAML 写法"的假门禁——
// 1.1.5 就现场踩过一次：矩阵简写 `node: [22, 24]` 被旧实现判成"没有 node 24 腿"。
//
// 做法：用真实仓库的两个工作流 + 临时样例（test.yml / release.yml）跑 CLI，只看退出码（0/1/2）；
// 子进程 stdio 用 ignore（本机沙箱禁管道，不抓输出也能判成败）。
// 注意：临时样例按 basename 判定 release/test/generic 角色，所以 release 样例必须叫 release.yml。
// C-05（2026-12-22）：新增 release.yml 权限拆分 / actions 钉 SHA / attestation 真实验签的回归。
// C-07（2026-12-23）：新增 test.yml 运行时依赖门禁（npm audit --omit=dev，网络波动不误杀）的回归。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
/** 造一个只含指定文件的临时目录（角色判定看 basename）。 */
function fixtureFile(name, filename, text) {
	const home = join(dir, name);
	mkdirSync(home, { recursive: true });
	const file = join(home, filename);
	writeFileSync(file, text, "utf8");
	return file;
}
/** 造一个只含 test.yml 的临时目录。 */
function fixture(name, text) {
	return fixtureFile(name, "test.yml", text);
}
/** 造一个只含 release.yml 的临时目录（release 角色）。 */
function releaseFixture(name, text) {
	return fixtureFile(name, "release.yml", text);
}
const PINNED_CHECKOUT = "11d5960a326750d5838078e36cf38b85af677262";
/**
 * 一份「符合 C-05」的 release 工作流样板：verify 只读 + publish 才有 id-token，
 * actions 钉 SHA，发布后 npm audit signatures 真实验签 + DSSE subject/证书身份比对。各负控只改坏一处。
 */
const releaseWorkflow = ({
	topPermissions = "  contents: read",
	verifyPermissions = "    permissions:\n      contents: read",
	publishPermissions = "    permissions:\n      contents: read\n      id-token: write",
	checkoutRef = `actions/checkout@${PINNED_CHECKOUT}`,
	publishExtra = "",
	auditStep = true,
	digestStep = true,
	digestHex = true
} = {}) => `name: Fixture Release
on:
  push:
    tags: ["v*"]
permissions:
${topPermissions}
jobs:
  verify:
    runs-on: ubuntu-latest
${verifyPermissions}
    steps:
      - uses: ${checkoutRef}
      - name: deps
        run: npm ci
      - name: test
        run: npm test
  publish:
    needs: verify
    runs-on: ubuntu-latest
${publishPermissions}
    steps:
      - uses: ${checkoutRef}
      - name: publish
        run: npm publish --provenance --tag latest
${auditStep ? "      - name: audit\n        run: npm audit signatures --json --include-attestations\n" : ""}${digestStep ? `      - name: subject\n        run: |\n          const payload = bundle.dsseEnvelope.payload\n          const digest = sha512\n          const san = subjectAltName\n${digestHex ? "          $localSha512Hex = (Get-FileHash $local -Algorithm SHA512).Hash.ToLower()\n" : ""}` : ""}${publishExtra}`;
const AUDIT_STEP = `      - name: prod audit
        shell: bash
        run: |
          for attempt in 1 2 3; do
            npm audit --omit=dev --json --audit-level=high > audit.json 2>&1 || true
            node -e 'const c = JSON.parse(fs.readFileSync("audit.json", "utf8")).metadata.vulnerabilities; if (Number(c.high || 0) + Number(c.critical || 0) > 0) process.exit(1)'
          done
          echo "[audit-gate] UNAVAILABLE"
          exit 0
`;
const testWorkflow = (matrixNode, steps = "", { auditStep = true } = {}) => `name: Fixture Test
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
${auditStep ? AUDIT_STEP : ""}${steps}`;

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

	// ⑦ C-05 release.yml 权限拆分 / 钉 SHA / attestation 真实验签（正控 + 负控）
	const goodRelease = releaseFixture("release-good", releaseWorkflow());
	check("release：拆分权限 + 钉 SHA + 真实验签 正控通过", 0, run(["--file", goodRelease]));

	const topIdToken = releaseFixture(
		"release-top-idtoken",
		releaseWorkflow({ topPermissions: "  contents: read\n  id-token: write" })
	);
	check("release：顶层 permissions 含 id-token: write 会失败", 1, run(["--file", topIdToken]));

	const publishNoIdToken = releaseFixture(
		"release-publish-no-idtoken",
		releaseWorkflow({ publishPermissions: "    permissions:\n      contents: read" })
	);
	check("release：发布 job 缺 job 级 id-token: write 会失败", 1, run(["--file", publishNoIdToken]));

	const verifyWithIdToken = releaseFixture(
		"release-verify-idtoken",
		releaseWorkflow({ verifyPermissions: "    permissions:\n      contents: read\n      id-token: write" })
	);
	check("release：测试 job 持有 id-token: write 会失败", 1, run(["--file", verifyWithIdToken]));

	const publishRunsTests = releaseFixture(
		"release-publish-tests",
		releaseWorkflow({ publishExtra: "      - name: sneaky tests\n        run: npm test\n" })
	);
	check("release：发布 job 跑 npm test 会失败", 1, run(["--file", publishRunsTests]));

	const floatingRef = releaseFixture("release-floating", releaseWorkflow({ checkoutRef: "actions/checkout@v4" }));
	check("release：actions 用浮动 tag 会失败", 1, run(["--file", floatingRef]));

	const noAuditStep = releaseFixture("release-no-audit", releaseWorkflow({ auditStep: false }));
	check("release：缺 npm audit signatures 真实验签会失败", 1, run(["--file", noAuditStep]));

	const noDigestStep = releaseFixture("release-no-digest", releaseWorkflow({ digestStep: false }));
	check("release：缺 subject digest / 证书身份比对会失败", 1, run(["--file", noDigestStep]));

	const base64Digest = releaseFixture("release-base64-digest", releaseWorkflow({ digestHex: false }));
	check("release：subject digest 未用十六进制 sha512（缺 Get-FileHash -Algorithm SHA512）会失败", 1, run(["--file", base64Digest]));

	// ⑧ C-07 test.yml 运行时依赖门禁（正控由 ① 真实工作流覆盖；这里补负控）
	const noAuditGate = fixture("no-audit-gate", testWorkflow("        node: [22, 24]", "", { auditStep: false }));
	check("test：缺 npm audit --omit=dev 门禁会失败", 1, run(["--file", noAuditGate]));

	const fullAuditGate = fixture(
		"full-audit-gate",
		testWorkflow("        node: [22, 24]").replace("npm audit --omit=dev --json", "npm audit --json")
	);
	check("test：npm audit 未 --omit=dev（会审 dev 依赖）会失败", 1, run(["--file", fullAuditGate]));

	const noNetworkFallback = fixture(
		"audit-no-fallback",
		testWorkflow("        node: [22, 24]").replace("[audit-gate] UNAVAILABLE", "[audit-gate] FATAL")
	);
	check("test：audit 报告不可用时不放行（会误杀）会失败", 1, run(["--file", noNetworkFallback]));

	const auditInExperimental = fixture(
		"audit-experimental",
		testWorkflow("        node: [22, 24]").replace("  build:\n    runs-on: ubuntu-latest", "  build:\n    continue-on-error: true\n    runs-on: ubuntu-latest")
	);
	check("test：audit 门禁位于 continue-on-error 的实验性 job 会失败", 1, run(["--file", auditInExperimental]));

	// ⑨ 1.2.6 首次真实发布暴露：`npm install <pkg> --no-save` 装出的包是 extraneous，
	// npm audit signatures 的 verified 列表不会包含它；必须先写临时 package.json 的 dependencies。
	const releaseText = readFileSync(join(ROOT, ".github", "workflows", "release.yml"), "utf8");
	const depWriteAt = releaseText.indexOf("dependencies = @{ $name = $want }");
	const auditInstallAt = releaseText.indexOf("npm install --ignore-scripts --no-audit --no-fund 2>&1 | Out-Host");
	const oldNoSaveInstall = releaseText.includes('npm install "$name@$want" --ignore-scripts --no-audit --no-fund --no-save');
	check(
		"release：npm audit signatures 前把目标包写入临时 package.json dependencies（不能依赖 --no-save 的 extraneous 包）",
		true,
		depWriteAt >= 0 && auditInstallAt > depWriteAt && !oldNoSaveInstall
	);
} finally {
	rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${failed === 0 ? "PASS" : "FAIL"} ${passed} / ${passed + failed}`);
if (failed > 0) process.exit(1);
