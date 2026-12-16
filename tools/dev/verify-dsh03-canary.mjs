#!/usr/bin/env node
// tools/dev/verify-dsh03-canary.mjs — W7：0.3 canary CI 的隔离引擎驱动（非门禁）
//
// 做什么:
//   · 在 --work-dir 下建立隔离的 DSH_HOME / TEMP / logs / evidence（默认清空重来），
//     用 --runtime 里的 @deepseek-ai/dsh（--dsh-version 指定的精确版本）起隔离 0.3 引擎，
//     把候选 drydock tgz 装进隔离 profile，然后调用 tools/dev/verify-dsh03.mjs 取接触面证据。
//   · 两步:
//       1) 未豁免直接 `dsh plugin --profile web add <tgz>`：记录实际退出码（engines 上界尚未放宽时
//          0.3 会在 preflight 拒绝安装——这是当前候选的真实结果，只记录、不改引擎上界）；
//          若已可直接安装（上界已兼容），起引擎跑 verify --scenario exempt 作为通过/失败清单。
//       2) 若第 1 步 add 被拒，则精确版本豁免：
//          `allow-version <pkg>@<ver> --dsh-version <ver> --accept-risk` → `add <tgz>` →
//          起引擎 → verify-dsh03 --scenario exempt（drydock 加载、官方插件页被禁用），
//          这就是 0.3 列的通过/失败清单（verify 退出码 0 且动态断言 pass 才算 canary 通过；
//          接触面单项 fail 是 W2 的已知结论，不算 canary 失败）。
//   · 只碰 --work-dir 与隔离引擎的临时端口；不碰 ~/.dsh、3080/3081/33080；不写仓库文件；
//     不发布任何东西。
//
// 产物（都在 --work-dir 下）:
//   evidence/exempt.json    verify-dsh03 的 evidence（已由该脚本脱敏，含 checks 与 dynamic）
//   evidence/logs/*.log     原始日志副本，已把 `token=...` 脱敏为 `token=[redacted]`（可上传 artifact）
//   evidence/summary.json   各步退出码、0.3 检查清单、动态断言与结论
//   logs/*.log              未脱敏的原始日志（含一次性 token）——只留本地，不上传 artifact
//
// 退出码: 0=canary 跑完且 0.3 通过/失败清单已取得（verify 动态断言 pass）；1=引擎/安装/断言失败；
//         2=参数或环境错误。
//
// 用法:
//   node tools/dev/verify-dsh03-canary.mjs --runtime <dir> --tgz <file> [--dsh-version 0.3.0-rc.2]
//     [--work-dir <dir>] [--repo <dir>] [--engine-timeout <ms>]

import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";
import { tmpdir } from "node:os";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_DEFAULT = resolve(SCRIPT_DIR, "..", "..");
const WORK_DEFAULT = join(tmpdir(), "drydock-dsh03-canary");

const HELP = `用法: node tools/dev/verify-dsh03-canary.mjs --runtime <dir> --tgz <file> [options]

  --runtime <dir>       隔离 0.3 运行时目录（含 node_modules/@deepseek-ai/dsh），必填
  --work-dir <dir>      隔离工作目录（其下建 home/tmp/logs/evidence），默认 ${WORK_DEFAULT}
  --dsh-version <ver>   期望的 @deepseek-ai/dsh 精确版本，默认 0.3.0-rc.2
  --tgz <file>          候选 drydock 包（npm pack 产物），必填
  --repo <dir>          候选仓库根（默认脚本所在仓库）
  --engine-timeout <ms> 引擎启动等待毫秒数（默认 180000）
  --help                显示本帮助
`;

class ArgError extends Error {}

function parseArgs(argv) {
  const opts = {
    runtime: null,
    workDir: WORK_DEFAULT,
    dshVersion: "0.3.0-rc.2",
    tgz: null,
    repo: REPO_DEFAULT,
    engineTimeoutMs: 180000
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) throw new ArgError(`${a} 缺少值`);
      i += 1;
      return v;
    };
    if (a === "--help" || a === "-h") return { help: true };
    else if (a === "--runtime") opts.runtime = resolve(next());
    else if (a === "--work-dir") opts.workDir = resolve(next());
    else if (a === "--dsh-version") opts.dshVersion = next();
    else if (a === "--tgz") opts.tgz = resolve(next());
    else if (a === "--repo") opts.repo = resolve(next());
    else if (a === "--engine-timeout") {
      const n = Number(next());
      if (!Number.isFinite(n) || n <= 0) throw new ArgError("--engine-timeout 需要正数毫秒");
      opts.engineTimeoutMs = n;
    } else throw new ArgError(`未知参数: ${a}`);
  }
  if (opts.runtime === null) throw new ArgError("缺少 --runtime");
  if (opts.tgz === null) throw new ArgError("缺少 --tgz");
  return opts;
}

function readText(file) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolvePort(port));
    });
  });
}

/** 把 logs/ 下的原始日志脱敏后复制到 evidence/logs/（token=... → token=[redacted]）。 */
function copySanitizedLogs(logsDir, destDir) {
  mkdirSync(destDir, { recursive: true });
  for (const name of readdirSync(logsDir)) {
    const src = join(logsDir, name);
    if (!statSync(src).isFile()) continue;
    const text = readFileSync(src, "utf8").replace(/([?&])token=[A-Za-z0-9_-]+/g, "$1token=[redacted]");
    writeFileSync(join(destDir, name), text, "utf8");
  }
}

function countChecks(ev) {
  const counts = { pass: 0, fail: 0, unknown: 0 };
  for (const c of ev?.checks ?? []) if (counts[c.status] !== undefined) counts[c.status] += 1;
  return counts;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof ArgError) {
      console.error(`verify-dsh03-canary: ${err.message}\n\n${HELP}`);
      process.exitCode = 2;
      return;
    }
    throw err;
  }
  if (opts.help === true) {
    process.stdout.write(HELP);
    return;
  }

  // ---------- 环境检查 ----------
  const envError = (msg) => {
    console.error(`verify-dsh03-canary: ${msg}`);
    process.exitCode = 2;
  };
  const dshPkgPath = join(opts.runtime, "node_modules", "@deepseek-ai", "dsh", "package.json");
  if (!existsSync(dshPkgPath)) {
    envError(`--runtime 下没有 @deepseek-ai/dsh/package.json: ${opts.runtime}`);
    return;
  }
  if (!existsSync(opts.tgz)) {
    envError(`--tgz 不存在: ${opts.tgz}`);
    return;
  }
  if (!existsSync(join(opts.repo, "src", "client.jsx")) || !existsSync(join(opts.repo, "package.json"))) {
    envError(`--repo 不是 drydock 仓库根: ${opts.repo}`);
    return;
  }
  const verifyScript = join(opts.repo, "tools", "dev", "verify-dsh03.mjs");
  if (!existsSync(verifyScript)) {
    envError(`--repo 下缺 tools/dev/verify-dsh03.mjs: ${opts.repo}`);
    return;
  }
  const dshPkg = JSON.parse(readText(dshPkgPath));
  if (dshPkg.version !== opts.dshVersion) {
    envError(`runtime 里装的是 dsh@${dshPkg.version}，与 --dsh-version ${opts.dshVersion} 不一致`);
    return;
  }
  const binRel = typeof dshPkg.bin === "string" ? dshPkg.bin : (dshPkg.bin?.dsh ?? "lib/bin.js");
  const dshBin = join(opts.runtime, "node_modules", "@deepseek-ai", "dsh", binRel);
  if (!existsSync(dshBin)) {
    envError(`找不到 dsh 入口文件: ${dshBin}`);
    return;
  }
  const repoPkg = JSON.parse(readText(join(opts.repo, "package.json")));
  const candidate = { name: repoPkg.name ?? "dsh-drydock", version: repoPkg.version };
  if (typeof candidate.version !== "string" || candidate.version.length === 0) {
    envError("package.json 缺 version");
    return;
  }
  // 防误删：--work-dir 不能是仓库根、临时目录或文件系统根。
  const forbidden = new Set([resolve(opts.repo), resolve(tmpdir()), resolve("/")]);
  if (forbidden.has(opts.workDir)) {
    envError(`--work-dir 不安全（等于仓库根/临时目录/根目录）: ${opts.workDir}`);
    return;
  }

  // ---------- 隔离目录与日志 ----------
  const home = join(opts.workDir, "home");
  const tmp = join(opts.workDir, "tmp");
  const logsDir = join(opts.workDir, "logs");
  const evidenceDir = join(opts.workDir, "evidence");
  for (const dir of [home, tmp, logsDir, evidenceDir]) rmSync(dir, { recursive: true, force: true });
  for (const dir of [home, tmp, logsDir, evidenceDir]) mkdirSync(dir, { recursive: true });

  const env = { ...process.env, DSH_HOME: home, TEMP: tmp, TMP: tmp, TMPDIR: tmp };

  const summary = {
    schema: "drydock-dsh03-canary/1",
    testedAt: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    dsh: dshPkg.version,
    candidate,
    tgz: basename(opts.tgz),
    install: null, // { unexemptAdd, exemptUsed, allowVersion, exemptAdd }
    verification: null, // { label, exit, dynamic, contact, checks }
    failures: [],
    verdict: "fail"
  };
  const fail = (msg) => {
    summary.failures.push(msg);
    console.error(`[canary] 失败: ${msg}`);
  };

  function runPlugin(label, args, timeoutMs = 600000) {
    const started = Date.now();
    const r = spawnSync(process.execPath, [dshBin, "plugin", "--profile", "web", ...args], {
      cwd: opts.repo,
      env,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 32 * 1024 * 1024
    });
    const logText = [
      `# 命令: dsh plugin --profile web ${args.join(" ")}`,
      `# 退出码: ${r.status ?? "null"}${r.signal ? ` (signal ${r.signal})` : ""}${r.error ? ` (error ${r.error.message})` : ""}`,
      `# 耗时: ${Date.now() - started}ms`,
      "# stdout:",
      r.stdout ?? "",
      "# stderr:",
      r.stderr ?? ""
    ].join("\n");
    writeFileSync(join(logsDir, `${label}.log`), `${logText}\n`, "utf8");
    console.log(`[plugin] ${label}: exit=${r.status}${r.error ? ` error=${r.error.message}` : ""}`);
    return r;
  }

  async function stopEngine(engine) {
    const { child } = engine;
    if (child.exitCode !== null || child.signalCode !== null) return;
    try { child.kill("SIGTERM"); } catch { /* 已退出 */ }
    const deadline = Date.now() + 10000;
    while (child.exitCode === null && child.signalCode === null && Date.now() < deadline) await sleep(200);
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill("SIGKILL"); } catch { /* 已退出 */ }
      await sleep(500);
      if (process.platform === "win32") {
        spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
      }
    }
  }

  async function startEngine(label) {
    const port = await getFreePort();
    const outLog = join(logsDir, `engine-${label}.out.log`);
    const errLog = join(logsDir, `engine-${label}.err.log`);
    const outFd = openSync(outLog, "w");
    const errFd = openSync(errLog, "w");
    let child;
    try {
      child = spawn(process.execPath, [dshBin, "web", "--no-open", "--port", String(port), "--host", "127.0.0.1"], {
        cwd: opts.repo,
        env,
        stdio: ["ignore", outFd, errFd]
      });
    } finally {
      closeSync(outFd);
      closeSync(errFd);
    }
    let exited = null;
    child.on("exit", (code, signal) => { exited = { code, signal }; });
    child.on("error", (err) => { exited = { code: null, signal: null, error: err.message }; });
    const readyRe = /dsh web:\s*http:\/\/127\.0\.0\.1:(\d+)\/\?token=[A-Za-z0-9_-]+/;
    const deadline = Date.now() + opts.engineTimeoutMs;
    while (Date.now() < deadline) {
      await sleep(400);
      const text = readText(outLog) ?? "";
      if (readyRe.test(text)) {
        console.log(`[engine] ${label}: 就绪（127.0.0.1:${port}）`);
        return { child, port, outLog, errLog };
      }
      if (exited !== null) {
        const tail = `${readText(errLog) ?? ""}\n${text}`.split(/\r?\n/).filter(Boolean).slice(-8).join("\n");
        throw new Error(`隔离 0.3 引擎（${label}）启动后退出（code=${exited.code}, signal=${exited.signal}${exited.error ? `, error=${exited.error}` : ""}）:\n${tail}`);
      }
    }
    try { child.kill("SIGKILL"); } catch { /* 已退出 */ }
    throw new Error(`隔离 0.3 引擎（${label}）在 ${opts.engineTimeoutMs}ms 内未打印登录链接（port ${port}）`);
  }

  function runVerify(label, engine) {
    const out = join(evidenceDir, `${label}.json`);
    const args = [
      verifyScript,
      "--runtime", opts.runtime,
      "--repo", opts.repo,
      "--engine-log", engine.outLog,
      "--scenario", "exempt",
      "--out", out
    ];
    const started = Date.now();
    const r = spawnSync(process.execPath, args, {
      cwd: opts.repo,
      env: process.env,
      encoding: "utf8",
      timeout: 180000,
      maxBuffer: 16 * 1024 * 1024
    });
    writeFileSync(join(logsDir, `verify-${label}.log`), [
      `# 命令: node tools/dev/verify-dsh03.mjs --scenario exempt`,
      `# 退出码: ${r.status ?? "null"}${r.signal ? ` (signal ${r.signal})` : ""}${r.error ? ` (error ${r.error.message})` : ""}`,
      `# 耗时: ${Date.now() - started}ms`,
      "# stdout:",
      r.stdout ?? "",
      "# stderr:",
      r.stderr ?? ""
    ].join("\n") + "\n", "utf8");
    console.log(`[verify] ${label}: exit=${r.status}${r.error ? ` error=${r.error.message}` : ""}`);
    if (r.stdout) process.stdout.write(r.stdout);
    if (r.stderr) process.stderr.write(r.stderr);
    if (r.status !== 0) throw new Error(`verify-dsh03（${label}）退出码 ${r.status}`);
    const ev = JSON.parse(readText(out) ?? "null");
    if (ev === null || ev.dynamic?.assertion === undefined) {
      throw new Error(`verify-dsh03（${label}）没有生成动态断言（缺 ${out} 或 dynamic 字段）`);
    }
    return ev;
  }

  function recordVerification(label, ev) {
    const counts = countChecks(ev);
    const entry = {
      label,
      verifyScenario: "exempt",
      dynamic: {
        scenario: ev.dynamic?.scenario ?? null,
        assertion: ev.dynamic?.assertion?.result ?? null,
        entries: ev.dynamic?.entries ?? null,
        rescue: ev.dynamic?.rescue ?? null,
        clientJs: ev.dynamic?.clientJs ?? null
      },
      contact: counts,
      checks: (ev.checks ?? []).map((c) => ({ id: c.id, status: c.status, title: c.title }))
    };
    summary.verification = entry;
    console.log(`[canary] ${label}: 动态断言=${entry.dynamic.assertion}（verify 场景=${entry.dynamic.scenario}）· 接触面 pass=${counts.pass}/fail=${counts.fail}/unknown=${counts.unknown}`);
    console.log(`[canary] 0.3 检查清单: ${entry.checks.map((c) => `${c.status} ${c.id}`).join(" | ")}`);
    if (ev.dynamic.assertion.result !== "pass") fail(`verify-dsh03 动态断言未通过（${label}）`);
    return entry;
  }

  // ---------- 主流程 ----------
  try {
    // 隔离 profile 初始化：0.3 的 version-exemptions 在 profile 未初始化时会建默认 profile。
    const init = runPlugin("profile-init", ["version-exemptions"]);
    if (init.status !== 0) {
      fail(`隔离 profile 初始化失败（version-exemptions 退出码 ${init.status}）`);
    } else {
      const install = { unexemptAdd: null, exemptUsed: false, allowVersion: null, exemptAdd: null };
      summary.install = install;

      // 第 1 步：未豁免直接安装候选（engines 上界未放宽时预计被拒，只记录实际结果）
      const addA = runPlugin("unexempt-add", ["add", opts.tgz]);
      install.unexemptAdd = addA.status;

      let label = null;
      if (addA.status === 0) {
        label = "exempt";
        console.log("[canary] 未豁免 add 成功：候选 engines 已兼容 0.3，直接验证");
      } else {
        // 第 2 步：精确版本豁免后安装
        const allow = runPlugin("exempt-allow-version", [
          "allow-version", `${candidate.name}@${candidate.version}`,
          "--dsh-version", dshPkg.version, "--accept-risk"
        ]);
        install.exemptUsed = true;
        install.allowVersion = allow.status;
        if (allow.status !== 0) fail(`allow-version 失败（退出码 ${allow.status}）`);
        const addB = runPlugin("exempt-add", ["add", opts.tgz]);
        install.exemptAdd = addB.status;
        if (addB.status !== 0) {
          fail(`精确版本豁免后 add 仍失败（退出码 ${addB.status}）`);
        } else {
          label = "exempt";
        }
      }

      if (label !== null) {
        const engine = await startEngine(label);
        try {
          const ev = runVerify(label, engine);
          recordVerification(label === "exempt" && install.exemptUsed ? "精确版本豁免后加载" : "未豁免直接加载", ev);
        } finally {
          await stopEngine(engine);
        }
      } else {
        fail("候选包未能装入隔离 profile，无法起引擎验证（见 logs/exempt-add.log）");
      }
    }
  } catch (err) {
    fail(`异常: ${err?.message ?? String(err)}`);
  } finally {
    summary.verdict = summary.failures.length === 0 ? "pass" : "fail";
    try {
      copySanitizedLogs(logsDir, join(evidenceDir, "logs"));
    } catch (err) {
      console.error(`[canary] 脱敏复制日志失败: ${err?.message ?? err}`);
    }
    writeFileSync(join(evidenceDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf8");

    console.log("");
    console.log("=== 0.3 canary 汇总（非门禁） ===");
    console.log(`候选 ${candidate.name}@${candidate.version} · 引擎 dsh@${dshPkg.version} · node ${process.version} · ${process.platform}`);
    if (summary.install !== null) {
      const i = summary.install;
      console.log(`安装: 未豁免 add 退出码=${i.unexemptAdd} · 豁免=${i.exemptUsed ? "使用" : "未使用"}${i.exemptUsed ? `（allow-version=${i.allowVersion}, add=${i.exemptAdd}）` : ""}`);
      if (i.unexemptAdd !== 0) {
        console.log("说明: 未豁免安装被拒 = 当前候选 engines.dsh 上界未放宽到 0.3（1.3 整合由 W5 处理）；canary 通过精确版本豁免加载候选完成接触面对拍。");
      }
    }
    const v = summary.verification;
    if (v !== null) {
      console.log(`验证: 动态断言=${v.dynamic.assertion}（场景=${v.dynamic.scenario}）· 接触面 pass=${v.contact.pass}/fail=${v.contact.fail}/unknown=${v.contact.unknown}`);
    }
    for (const f of summary.failures) console.error(`- 失败: ${f}`);
    console.log(`结论: ${summary.verdict === "pass" ? "PASS" : "FAIL"}（evidence/summary.json）`);
    process.exitCode = summary.verdict === "pass" ? 0 : 1;
  }
}

main().catch((err) => {
  console.error(`verify-dsh03-canary: 未捕获异常: ${err?.stack ?? err}`);
  process.exitCode = 1;
});
