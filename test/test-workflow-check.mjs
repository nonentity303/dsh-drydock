// test-workflow-check.mjs — 「门禁现代化」自己的门禁：tools/dev/workflow-check.mjs 的回归（2026-12-03）。
//
// 为什么要有它：workflow-check 是用来拦住"CI 配置悄悄变坏"的脚本（permissions: write-all、
// 发布腿丢了 --provenance、test 腿没有 node 24、run: 空块、TAB 缩进）。它自己如果不被测，
// 就会变成"看着在跑、其实只认一种 YAML 写法"的假门禁——
// 1.1.5 就现场踩过一次：矩阵简写 `node: [22, 24]` 被旧实现判成"没有 node 24 腿"。
//
// 做法：用真实仓库的工作流 + 临时样例（test.yml / release.yml）跑 CLI，只看退出码（0/1/2）；
// 子进程 stdio 用 ignore（本机沙箱禁管道，不抓输出也能判成败）。
// 注意：临时样例按 basename 判定 release/test/generic 角色，所以 release 样例必须叫 release.yml。
// C-05（2026-12-22）：新增 release.yml 权限拆分 / actions 钉 SHA / attestation 真实验签的回归。
// C-07（2026-12-23）：新增 test.yml 运行时依赖门禁（npm audit --omit=dev，网络波动不误杀）的回归。
// 2026-12-25：CI 分层矩阵重设计的回归——固定 runner 标签（禁 -latest）、unit 三 OS × Node 矩阵、
//              Node 22.12.0 最低声明线独立腿（pnpm 11 只配 >=22.13）、真引擎 smoke 矩阵
//              （真装 @deepseek-ai/dsh + verify-isolated-engine + evidence 上传）、pack job、
//              report job（if: always + ci-report）、"无 job 级 continue-on-error"红线。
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
/** 改 fixture 文本；要替换的片段不存在时直接抛错（避免 fixture 漂移后负控悄悄测了别的东西）。 */
function mutate(text, from, to = "") {
	if (!text.includes(from)) throw new Error(`fixture 片段不存在：${from}`);
	return text.split(from).join(to);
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

// ──────────────────────────────────────────────────────────────
// test.yml 样板（2026-12-25 分层矩阵）：满足 workflow-check 全部 test 断言，各负控只改坏一处。
// 注意：这里是模板字符串，GitHub 表达式 `${{ ... }}` 必须写成 `\${{ ... }}` 才是字面量。
// ──────────────────────────────────────────────────────────────
const GOOD_UNIT_MATRIX = `        include:
          - { os: windows-2025, node: "22.24.0" }
          - { os: windows-2025, node: "24.22.3" }
          - { os: windows-2025, node: "26.15.0" }
          - { os: windows-2022, node: "24.22.3" }
          - { os: ubuntu-24.04, node: "22.24.0" }
          - { os: ubuntu-24.04, node: "24.22.3" }
          - { os: ubuntu-26.04, node: "24.22.3" }
          - { os: macos-26, node: "24.22.3" }
          - { os: macos-26, node: "26.15.0" }
          - { os: macos-15-intel, node: "24.22.3" }`;
// 矩阵简写写法（2) 的回归点）：os × node 的笛卡尔积，但不再写 include。
const SHORTHAND_UNIT_MATRIX = `        os: [windows-2025, windows-2022, ubuntu-24.04, macos-26, macos-15-intel]
        node: [22.24.0, 24.22.3, 26.15.0]`;
const GOOD_SMOKE_MATRIX = `        include:
          - { id: win25-n24-022, os: windows-2025, node: "24.22.3", dsh: "0.2.2-rc.5" }
          - { id: win25-n24-034, os: windows-2025, node: "24.22.3", dsh: "0.3.0-rc.4" }
          - { id: win25-n26-035, os: windows-2025, node: "26.15.0", dsh: "0.3.0-rc.5" }
          - { id: win22-n24-032, os: windows-2022, node: "24.22.3", dsh: "0.3.0-rc.2" }
          - { id: ubu24-n24-022, os: ubuntu-24.04, node: "24.22.3", dsh: "0.2.2-rc.5" }
          - { id: ubu24-n26-035, os: ubuntu-24.04, node: "26.15.0", dsh: "0.3.0-rc.5" }
          - { id: ubu26-n24-032, os: ubuntu-26.04, node: "24.22.3", dsh: "0.3.0-rc.2" }
          - { id: mac26-n26-035, os: macos-26, node: "26.15.0", dsh: "0.3.0-rc.5" }
          - { id: mac15intel-n24-022, os: macos-15-intel, node: "24.22.3", dsh: "0.2.2-rc.5" }
          - { id: mac15intel-n24-035, os: macos-15-intel, node: "24.22.3", dsh: "0.3.0-rc.5" }`;

const testWorkflow = ({
	unitMatrix = GOOD_UNIT_MATRIX,
	smokeMatrix = GOOD_SMOKE_MATRIX,
	auditStep = true,
	reportIf = "always()",
	reportNeeds = "[unit, smoke]",
	reportStep = true,
	reportUpload = true
} = {}) => `name: Fixture Test
on:
  push:
    branches: [master]
permissions:
  contents: read
jobs:
  unit:
    runs-on: \${{ matrix.os }}
    strategy:
      fail-fast: false
      matrix:
${unitMatrix}
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: \${{ matrix.node }}
      - name: deps
        run: npm ci
      - uses: pnpm/action-setup@v4
        with:
          version: 11
      - name: gate
        run: node tools/dev/gate-check.mjs
      - name: test
        run: npm test
${auditStep ? AUDIT_STEP : ""}  min-node:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: "22.12.0"
      - name: build
        run: node build.mjs
  pack:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "24.22.3"
      - name: pack
        run: npm pack --pack-destination dist
      - uses: actions/upload-artifact@v4
        with:
          name: drydock-candidate-tgz
          path: dist/*.tgz
  smoke:
    needs: [pack]
    runs-on: \${{ matrix.os }}
    strategy:
      fail-fast: false
      matrix:
${smokeMatrix}
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: \${{ matrix.node }}
      - uses: pnpm/action-setup@v4
        with:
          version: 11
      - name: deps
        run: npm ci
      - uses: actions/download-artifact@v4
        with:
          name: drydock-candidate-tgz
          path: \${{ runner.temp }}/candidate
      - name: install dsh
        shell: bash
        run: npm install --prefix "$RUNNER_TEMP/dsh-runtime-\${{ matrix.id }}" --no-audit --no-fund "@deepseek-ai/dsh@\${{ matrix.dsh }}"
      - name: smoke
        shell: bash
        run: |
          TGZ="$(find "$RUNNER_TEMP/candidate" -name '*.tgz' -print -quit)"
          node tools/dev/verify-isolated-engine.mjs --tgz "$TGZ" --dsh-prefix "$RUNNER_TEMP/dsh-runtime-\${{ matrix.id }}" --home "$RUNNER_TEMP/home-\${{ matrix.id }}" --profile web --port 33080 --expected-dsh "\${{ matrix.dsh }}" --lane "\${{ matrix.id }}" --evidence "$RUNNER_TEMP/evidence/\${{ matrix.id }}.json"
      - name: upload evidence
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: ci-evidence-\${{ matrix.id }}
          path: \${{ runner.temp }}/evidence/\${{ matrix.id }}.json
  report:
    needs: ${reportNeeds}
    if: ${reportIf}
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "24.22.3"
      - name: download evidence
        continue-on-error: true
        uses: actions/download-artifact@v4
        with:
          pattern: ci-evidence-*
          path: \${{ runner.temp }}/evidence
          merge-multiple: true
${reportStep ? `      - name: report
        shell: bash
        run: |
          mkdir -p "$RUNNER_TEMP/evidence"
          node tools/dev/ci-report.mjs --dir "$RUNNER_TEMP/evidence" --out "$RUNNER_TEMP/ci-report.md"
` : ""}${reportUpload ? `      - name: upload report
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: ci-matrix-report
          path: \${{ runner.temp }}/ci-report.md
` : ""}`;

try {
	// ① 真实仓库：所有工作流都必须过（本仓库常态；canary-dsh03.yml 已并入 test.yml 的 engine-smoke）
	check("真实工作流全部通过", 0, run([]));

	// ② 矩阵简写 `node: [22, 24]` 必须被判为"有 node 24 腿"（1.1.5 修复的回归点）。
	//    新断言下 shorthand fixture 也要满足三 OS / 三 Node 线覆盖（os × node 笛卡尔积）。
	const shorthand = fixture("shorthand", testWorkflow({ unitMatrix: SHORTHAND_UNIT_MATRIX }));
	check("矩阵简写 os/node 笛卡尔积（含 24.22.3）通过", 0, run(["--file", shorthand]));

	// ②b 新样板正控：完整分层矩阵模板本身通过（负控都以它为基线）。
	const goodFixture = fixture("good-full", testWorkflow());
	check("test.yml 分层矩阵样板 正控通过", 0, run(["--file", goodFixture]));

	// ③ 只有 node 22/26、没有 24 的腿 → 必须失败
	const noNode24 = fixture("no24", mutate(testWorkflow(), "24.22.3", "22.24.0"));
	check("缺 node 24 腿会失败", 1, run(["--file", noNode24]));

	// ④ permissions: write-all → 必须失败
	const writeAll = fixture("writeall", mutate(testWorkflow(), "contents: read", "write-all"));
	check("permissions: write-all 会失败", 1, run(["--file", writeAll]));

	// ⑤ 空 run 块 → 必须失败
	const emptyRun = fixture("emptyrun", testWorkflow() + "      - name: empty\n        run:\n");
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

	// ⑧ C-07 test.yml 运行时依赖门禁（正控由 ②b 样板覆盖；这里补负控）
	const noAuditGate = fixture("no-audit-gate", testWorkflow({ auditStep: false }));
	check("test：缺 npm audit --omit=dev 门禁会失败", 1, run(["--file", noAuditGate]));

	const fullAuditGate = fixture(
		"full-audit-gate",
		mutate(testWorkflow(), "npm audit --omit=dev --json", "npm audit --json")
	);
	check("test：npm audit 未 --omit=dev（会审 dev 依赖）会失败", 1, run(["--file", fullAuditGate]));

	const noNetworkFallback = fixture(
		"audit-no-fallback",
		mutate(testWorkflow(), "[audit-gate] UNAVAILABLE", "[audit-gate] FATAL")
	);
	check("test：audit 报告不可用时不放行（会误杀）会失败", 1, run(["--file", noNetworkFallback]));

	const auditInExperimental = fixture(
		"audit-experimental",
		mutate(
			testWorkflow(),
			"  unit:\n    runs-on: ${{ matrix.os }}",
			"  unit:\n    continue-on-error: true\n    runs-on: ${{ matrix.os }}"
		)
	);
	check("test：audit 门禁位于 continue-on-error 的 job 会失败", 1, run(["--file", auditInExperimental]));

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

	// ⑩ 2026-12-25 分层矩阵的回归（负控）
	const latestRunner = fixture("runner-latest", mutate(testWorkflow(), "windows-2025", "windows-latest"));
	check("test：runner 用 -latest 会失败", 1, run(["--file", latestRunner]));

	const noUbuntuUnit = fixture("unit-no-ubuntu", mutate(testWorkflow(), "ubuntu-24.04", "windows-2025"));
	check("test：unit 矩阵缺 Ubuntu 家族会失败", 1, run(["--file", noUbuntuUnit]));

	const noDsh02 = fixture("smoke-no-dsh02", mutate(testWorkflow(), "0.2.2-rc.5", "0.3.0-rc.5"));
	check("test：smoke 矩阵缺 DSH 0.2.2-rc.5 会失败", 1, run(["--file", noDsh02]));

	const noDshRc2 = fixture("smoke-no-rc2", mutate(testWorkflow(), "0.3.0-rc.2", "0.3.0-rc.5"));
	check("test：smoke 矩阵缺 DSH 0.3.0-rc.2 会失败", 1, run(["--file", noDshRc2]));

	const smokeNode22 = fixture(
		"smoke-node22",
		mutate(
			testWorkflow(),
			'id: win25-n26-035, os: windows-2025, node: "26.15.0"',
			'id: win25-n26-035, os: windows-2025, node: "22.24.0"'
		)
	);
	check("test：smoke 用 Node 22（不满足 DSH engines）会失败", 1, run(["--file", smokeNode22]));

	const noVerify = fixture("no-verify", mutate(testWorkflow(), "tools/dev/verify-isolated-engine.mjs", "tools/dev/verify-nothing.mjs"));
	check("test：没有 verify-isolated-engine 真引擎调用会失败", 1, run(["--file", noVerify]));

	const noEvidenceFlag = fixture(
		"no-evidence-flag",
		mutate(testWorkflow(), ' --evidence "$RUNNER_TEMP/evidence/${{ matrix.id }}.json"')
	);
	check("test：smoke 不传 --evidence 会失败", 1, run(["--file", noEvidenceFlag]));

	const fakeInstall = fixture(
		"fake-install",
		mutate(
			testWorkflow(),
			'npm install --prefix "$RUNNER_TEMP/dsh-runtime-${{ matrix.id }}" --no-audit --no-fund "@deepseek-ai/dsh@${{ matrix.dsh }}"',
			"echo 不装 DSH 的假 smoke"
		)
	);
	check("test：smoke 没有真装 @deepseek-ai/dsh 会失败", 1, run(["--file", fakeInstall]));

	const noSmokeUpload = fixture(
		"smoke-no-upload",
		mutate(testWorkflow(), "name: ci-evidence-${{ matrix.id }}", "name: evidence-${{ matrix.id }}")
	);
	check("test：smoke 不上传 ci-evidence artifact 会失败", 1, run(["--file", noSmokeUpload]));

	const reportNotAlways = fixture("report-not-always", testWorkflow({ reportIf: "success()" }));
	check("test：report job 不是 if: always() 会失败", 1, run(["--file", reportNotAlways]));

	const reportNoSmokeNeed = fixture("report-no-smoke-need", testWorkflow({ reportNeeds: "[unit]" }));
	check("test：report job 的 needs 不含 smoke 会失败", 1, run(["--file", reportNoSmokeNeed]));

	const noReport = fixture("no-report", testWorkflow({ reportStep: false }));
	check("test：没有 ci-report 报告步骤会失败", 1, run(["--file", noReport]));

	const noReportUpload = fixture("no-report-upload", testWorkflow({ reportUpload: false }));
	check("test：没有上传 ci-matrix-report 会失败", 1, run(["--file", noReportUpload]));

	const jobContinueOnError = fixture(
		"job-continue-on-error",
		mutate(
			testWorkflow(),
			"  unit:\n    runs-on: ${{ matrix.os }}",
			"  unit:\n    continue-on-error: true\n    runs-on: ${{ matrix.os }}"
		)
	);
	check("test：任何 job 级 continue-on-error: true 会失败", 1, run(["--file", jobContinueOnError]));

	const stepContinueOnError = fixture(
		"step-continue-on-error",
		mutate(
			testWorkflow(),
			"      - name: smoke\n        shell: bash",
			"      - name: smoke\n        continue-on-error: true\n        shell: bash"
		)
	);
	check("test：smoke step 的 continue-on-error: true 会失败", 1, run(["--file", stepContinueOnError]));

	const pnpmOn2212 = fixture("pnpm-on-2212", mutate(testWorkflow(), '"22.24.0"', '"22.12.0"'));
	check("test：pnpm 11 装进 Node 22.12.0 的 job 会失败", 1, run(["--file", pnpmOn2212]));

	// 2026-12-25 smoke-tools 实跑发现：`dsh plugin add` 会从 PATH spawn pnpm（DSH runtime 不自带），
	// engine-smoke job 缺 pnpm/action-setup 时在没预装 pnpm 的 runner 上会报 `dsh: pnpm was not found`。
	const smokeNoPnpm = fixture(
		"smoke-no-pnpm",
		mutate(
			testWorkflow(),
			"      - uses: pnpm/action-setup@v4\n        with:\n          version: 11\n      - name: deps\n        run: npm ci\n      - uses: actions/download-artifact@v4",
			"      - name: deps\n        run: npm ci\n      - uses: actions/download-artifact@v4"
		)
	);
	check("test：smoke job 缺 pnpm setup（dsh plugin add 找不到 pnpm）会失败", 1, run(["--file", smokeNoPnpm]));

	const noNodeFloor = fixture("no-node-floor", mutate(testWorkflow(), 'node-version: "22.12.0"', 'node-version: "24.22.3"'));
	check("test：缺 Node 22.12.0 最低声明线腿会失败", 1, run(["--file", noNodeFloor]));
} finally {
	rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${failed === 0 ? "PASS" : "FAIL"} ${passed} / ${passed + failed}`);
if (failed > 0) process.exit(1);
