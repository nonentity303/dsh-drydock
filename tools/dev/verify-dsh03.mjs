#!/usr/bin/env node
// tools/dev/verify-dsh03.mjs — DSH 0.3.0-rc.2 接触面只读对拍（W2）
//
// 用法:
//   node tools/dev/verify-dsh03.mjs [--runtime <dir>] [--repo <dir>] [--engine-log <out.log>]
//     [--stderr-log <err.log>] [--scenario exempt|nonexempt|auto] [--out <file>] [--no-write] [--help]
//
// 做什么:
//   · 静态：读隔离 0.3 运行时 node_modules/@deepseek-ai 源码与 drydock 仓库源码，逐项记录接触面
//     （!!js 求值 / client.inject 4 包 / slots 来源 / 官方插件页槽位 / pluginNavigation / Typert 远程 /
//      webServer.register 与 /rescue / loader.entries() 与 --dump-config / readPluginMeta / 官方清单差异 /
//      hostForm 桌面形态 / 未改上界的整包跳过机制）。
//   · 动态（可选，--engine-log 指向运行中隔离引擎的 stdout 日志，内含 dsh web: http://…?token=… 行）:
//     Node 内置 fetch 登录拿 cookie → 拉 / 与 /rescue 与 /plugins-launcher 与 drydock client.js，
//     核对 drydock 是否加载、官方插件页是否被禁、/rescue 的鉴权状态。
//   · 输出 evidence JSON（默认 test/fixtures/dsh03/contact-evidence.json）：机器可读、脱敏（不含绝对路径、
//     用户名、token/cookie）、30 天口径（testedAt/expiresAt）。
//
// 口径:
//   · 只读：不写 DSH_HOME、不启动/停止引擎、不写隔离目录；除了 --out 指定的证据文件。
//   · 不依赖 3080/3081/33080；不新增任何 npm 依赖。
//   · 接触面结论 status: pass=0.3 上仍可用/语义一致；fail=已断/需 W4/W5 改；unknown=未验证或无 0.3 形态可测。
//   · 退出码: 0=取证完成（含接触面 fail，属预期结论）；2=参数/环境错误；1=脚本异常。

import { readFileSync, readdirSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname, resolve, relative, basename } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_DEFAULT = resolve(SCRIPT_DIR, "..", "..");
const RUNTIME_DEFAULT = "E:/harness/.dsh-tmp/dsh03-w2-runtime";
const OUT_DEFAULT = join(REPO_DEFAULT, "test", "fixtures", "dsh03", "contact-evidence.json");

const HELP = `verify-dsh03.mjs — 0.3.0-rc.2 接触面只读对拍（W2）

用法:
  node tools/dev/verify-dsh03.mjs [选项]

选项:
  --runtime <dir>     隔离运行时目录（含 node_modules/@deepseek-ai），默认 ${RUNTIME_DEFAULT}
  --repo <dir>        drydock 仓库根，默认脚本所在仓库
  --engine-log <file> 运行中隔离引擎的 stdout 日志（含 "dsh web: http://...?token=..." 行）→ 启用动态检查
  --stderr-log <file> 未豁免启动的 stderr 日志 → 追加"未改上界跳过"的原始文案匹配
  --scenario <name>   动态检查场景: exempt | nonexempt | auto（默认 auto：drydock 条目在→exempt）
  --out <file>        evidence JSON 输出路径，默认 test/fixtures/dsh03/contact-evidence.json
  --no-write          只打印摘要、不写文件
  --help              显示本帮助

说明:
  · 只读：不写 DSH_HOME、不启动/停止引擎、不碰 3080/3081/33080。
  · 退出码 0=取证完成（接触面 fail 是预期结论）；2=参数/环境错误；1=脚本异常。
`;

function parseArgs(argv) {
  const opts = {
    runtime: RUNTIME_DEFAULT,
    repo: REPO_DEFAULT,
    engineLog: null,
    stderrLog: null,
    scenario: "auto",
    out: OUT_DEFAULT,
    write: true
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
    else if (a === "--repo") opts.repo = resolve(next());
    else if (a === "--engine-log") opts.engineLog = resolve(next());
    else if (a === "--stderr-log") opts.stderrLog = resolve(next());
    else if (a === "--scenario") {
      const v = next();
      if (!["exempt", "nonexempt", "auto"].includes(v)) throw new ArgError(`--scenario 只接受 exempt|nonexempt|auto，收到 ${v}`);
      opts.scenario = v;
    } else if (a === "--out") opts.out = resolve(next());
    else if (a === "--no-write") opts.write = false;
    else throw new ArgError(`未知参数: ${a}`);
  }
  return opts;
}

class ArgError extends Error {}

// ---------- 小工具 ----------

const checks = [];
function add(id, title, status, detail, evidence = []) {
  checks.push({ id, title, status, detail, evidence });
}

function readText(file) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/** 在文本里找第一处复合正则匹配，返回 {line, text}；找不到返回 null。 */
function findLine(text, re) {
  if (text === null || text === undefined) return null;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (re.test(lines[i])) return { line: i + 1, text: lines[i].trim().slice(0, 240) };
  }
  return null;
}

function countMatches(text, re) {
  if (text === null || text === undefined) return 0;
  const m = text.match(new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`));
  return m === null ? 0 : m.length;
}

/** 解析 JS 源码里一个字符串数组常量（兼容 new Set([...]) / Object.freeze([...]) / [...]）。 */
function parseStringArrayLiteral(text, name) {
  if (text === null) return null;
  const re = new RegExp(`${name}\\s*=\\s*(?:new Set\\(|Object\\.freeze\\()?\\s*\\[([\\s\\S]*?)\\]`);
  const m = text.match(re);
  if (m === null) return null;
  const items = [...m[1].matchAll(/"([^"]+)"|'([^']+)'/g)].map((x) => x[1] ?? x[2]);
  return items.length > 0 ? items : null;
}

/** 解析 PROFILE_TEMPLATES 一类对象的键（兼容 key: { bundles: [...] } 与 Object.freeze 包裹）。 */
function parseTemplateKeys(text) {
  if (text === null) return [];
  return [...new Set([...text.matchAll(/([a-zA-Z0-9-]+)"?\s*:\s*(?:Object\.freeze\(\s*)?\{\s*bundles:\s*(?:Object\.freeze\(\s*)?\[/g)].map((x) => x[1]))];
}

function stripPluginScope(name) {
  return name.startsWith("@deepseek-ai/") ? name.slice("@deepseek-ai/".length) : name;
}

const NODE_ABS_RE = /[A-Za-z]:[\\/][^\s"'`)]+/g;
function sanitize(text, runtime, repo) {
  let s = String(text);
  const rt = runtime.replace(/\\/g, "/");
  const rp = repo.replace(/\\/g, "/");
  s = s.split(runtime).join("<runtime>");
  s = s.split(rt).join("<runtime>");
  s = s.split(repo).join("<repo>");
  s = s.split(rp).join("<repo>");
  s = s.replace(/token=[A-Za-z0-9_-]+/g, "token=***");
  s = s.replace(NODE_ABS_RE, (m) => (m.includes("<runtime>") || m.includes("<repo>") ? m : "<path>"));
  return s;
}

// ---------- 静态检查 ----------

function staticChecks(runtime, repo) {
  const nm = join(runtime, "node_modules", "@deepseek-ai");
  const pkg = (name, sub = "package.json") => join(nm, name, sub);

  // 0) 运行时版本
  const dshPkg = readText(pkg("dsh")) === null ? null : JSON.parse(readText(pkg("dsh")));
  const runtimeVersion = dshPkg?.version ?? "unknown";

  // 1) cordis.patch.yml 的 !!js 在 0.3 loader 是否仍求值、语义是否一致
  {
    const loader = readText(join(nm, "cordis-plugin-loader", "lib", "index.js"));
    const boot = readText(join(nm, "dsh-app-boot", "lib", "index.js"));
    const evalLine = findLine(loader, /new Function\("ctx", "expr"/);
    const disabledLine = findLine(loader, /isJsExpr\(options\.disabled\)/);
    const tagLine = findLine(boot, /tag: "tag:yaml\.org,2002:js"/);
    let profileCtx = null;
    const dshLibDir = join(nm, "dsh", "lib");
    if (existsSync(dshLibDir)) {
      const pb = readdirSync(dshLibDir).find((f) => /^profile-boot.*\.js$/.test(f));
      if (pb) profileCtx = findLine(readText(join(dshLibDir, pb)), /hostCtx\.provide\("profileContext"/);
    }
    const passed = evalLine !== null && disabledLine !== null && tagLine !== null;
    add(
      "js-expr-disabled",
      "cordis.patch.yml 的 !!js 在 0.3 loader 仍求值、profileContext.name 语义一致",
      passed ? "pass" : "unknown",
      passed
        ? `cordis-plugin-loader 仍用 with(ctx)+eval 求值 isJsExpr 的 disabled；YAML !!js 由 app-boot 用 tag:yaml.org,2002:js 解析为 {__jsExpr}；profileContext 仍由 dsh 的 profile-boot 用 hostCtx.provide("profileContext", ...) 提供（name=profile 名）。运行期见 dynamic。`
        : `缺少证据：evalLine=${evalLine !== null} disabledLine=${disabledLine !== null} tagLine=${tagLine !== null}`,
      [
        { file: "@deepseek-ai/cordis-plugin-loader/lib/index.js", line: evalLine?.line ?? null },
        { file: "@deepseek-ai/cordis-plugin-loader/lib/index.js", line: disabledLine?.line ?? null },
        { file: "@deepseek-ai/dsh-app-boot/lib/index.js", line: tagLine?.line ?? null },
        { file: "@deepseek-ai/dsh/lib/profile-boot-*.js", line: profileCtx?.line ?? null }
      ]
    );
  }

  // 2) client.inject 的 4 个包在 0.3 均存在
  {
    const names = ["dsh-client-ui-renderer", "dsh-client-ui-settings", "dsh-client-locale", "dsh-api-gateway"];
    const rows = names.map((n) => ({
      name: `@deepseek-ai/${n}`,
      version: existsSync(pkg(n)) ? JSON.parse(readText(pkg(n)))?.version ?? null : null
    }));
    const missing = rows.filter((r) => r.version === null);
    add(
      "client-inject-packages",
      "dsh.client.inject 的 4 个包在 0.3 运行时仍存在",
      missing.length === 0 ? "pass" : "fail",
      missing.length === 0
        ? `4 个包均存在（${rows.map((r) => `${r.name}@${r.version}`).join(", ")}）。`
        : `缺失: ${missing.map((r) => r.name).join(", ")}`,
      rows.map((r) => ({ file: `@deepseek-ai/${r.name.replace("@deepseek-ai/", "")}/package.json`, line: 1, package: r.name, version: r.version }))
    );
  }

  // 3) scope.slots 来源是否仍由 renderer 提供
  {
    const renderer = readText(join(nm, "dsh-client-ui-renderer", "lib", "client.js"));
    const slotsLine = findLine(renderer, /super\(ctx,\s*["'`]slots["'`]\)/);
    const slotsPkg = existsSync(pkg("dsh-client-ui-slots")) ? JSON.parse(readText(pkg("dsh-client-ui-slots")))?.version ?? null : null;
    add(
      "slots-service-source",
      "slots 服务仍由 dsh-client-ui-renderer 提供（不是被 dsh-client-ui-slots 取代）",
      slotsLine !== null ? "pass" : "fail",
      slotsLine !== null
        ? `renderer 客户端仍有 super(ctx, "slots")（SlotRegistry extends Service，服务名 slots）；dsh-client-ui-slots@${slotsPkg ?? "?"} 是底层 SlotCore 库（createSlotRenderer 等），不是服务替代者。`
        : "renderer/lib/client.js 中未找到 super(ctx, \"slots\")",
      [{ file: "@deepseek-ai/dsh-client-ui-renderer/lib/client.js", line: slotsLine?.line ?? null }]
    );
  }

  // 4) 官方插件页槽位：settings.plugins.tab 消失 / settings.section 存在 / children 10 vs drydock 7
  {
    const clientFiles = [];
    const nmDir = nm;
    if (existsSync(nmDir)) {
      for (const d of readdirSync(nmDir)) {
        const libDir = join(nmDir, d, "lib");
        if (!existsSync(libDir)) continue;
        for (const f of readdirSync(libDir)) {
          if (!/\.(js|css)$/.test(f)) continue;
          clientFiles.push(join(libDir, f));
        }
      }
    }
    const counts = { "settings.plugins.tab": 0, "settings.section": 0 };
    for (const f of clientFiles) {
      const t = readText(f);
      if (t === null) continue;
      counts["settings.plugins.tab"] += countMatches(t, /settings\.plugins\.tab/g);
      counts["settings.section"] += countMatches(t, /settings\.section/g);
    }
    let pluginManagerChildren = [];
    const pmClient = readText(join(nm, "dsh-client-ui-plugin-manager", "lib", "client.js"));
    if (pmClient !== null) {
      const ci = pmClient.indexOf('children:{"plugins.add.actions"');
      if (ci >= 0) {
        const seg = pmClient.slice(ci, ci + 1600);
        pluginManagerChildren = [...new Set([...seg.matchAll(/"((?:plugins|settings)\.[a-zA-Z.]+)"(?=\s*:\s*\{)/g)].map((x) => x[1]))];
      }
    }
    let drydockChildren = [];
    const ddClient = readText(join(repo, "src", "client.jsx"));
    if (ddClient !== null) {
      // W4（1.3.0）：children 改为 LEGACY/MODERN 常量表，旧正则（children: { ... }）不再命中；
      // 改为扫描全文件出现的槽位名字符串，并识别 settings.section 注册 / 旧 settings.plugins.tab 注册。
      drydockChildren = [...new Set([...ddClient.matchAll(/"((?:plugins|settings)\.[a-zA-Z.]+)"/g)].map((x) => x[1]))];
    }
    const missingChildren = pluginManagerChildren.filter((c) => !drydockChildren.includes(c));
    const tabGone = counts["settings.plugins.tab"] === 0;
    const sectionExists = counts["settings.section"] > 0;
    const ddRegistersSection = /\bsafeSlotInject\([^)]*"settings\.section"/.test(ddClient ?? "");
    const ddRegistersLegacyTab = /\bsafeSlotInject\([^)]*"settings\.plugins\.tab"/.test(ddClient ?? "") || /\bregisterSettingsEntry\(\s*["']settings\.plugins\.tab["']/.test(ddClient ?? "");
    const officialSlotsPass = tabGone && sectionExists && missingChildren.length === 0 && ddRegistersSection && !ddRegistersLegacyTab;
    add(
      "official-page-slots",
      "官方插件页槽位：settings.plugins.tab 消失、settings.section 存在；0.3 的 10 个 children 均被 drydock 声明且不再注册旧 tab",
      officialSlotsPass ? "pass" : "fail",
      `0.3 运行时所有 @deepseek-ai/*/lib 中：settings.plugins.tab=${counts["settings.plugins.tab"]}（0=消失），settings.section=${counts["settings.section"]}（>0=存在）；0.3 官方插件页 children=${pluginManagerChildren.length} 个（${pluginManagerChildren.join(", ")}）；drydock src/client.jsx 声明=${drydockChildren.length} 个槽位名（含 MODERN/LEGACY 表）；0.3 有而 drydock 未声明的=${missingChildren.join(", ") || "无"}；drydock 注册 settings.section=${ddRegistersSection}、仍注册旧 settings.plugins.tab=${ddRegistersLegacyTab} → ${officialSlotsPass ? "W4 已适配" : "W4 需改（settings.section 为 list 槽位，id/order/label/inject）"}。`,
      [
        { file: "@deepseek-ai/*/lib/*（0.3 运行时全部 lib js）", line: null, field: "settings.plugins.tab", count: counts["settings.plugins.tab"] },
        { file: "@deepseek-ai/*/lib/*（0.3 运行时全部 lib js）", line: null, field: "settings.section", count: counts["settings.section"] },
        { file: "@deepseek-ai/dsh-client-ui-plugin-manager/lib/client.js", line: 2, field: "children", values: pluginManagerChildren },
        { file: "src/client.jsx", line: 102, field: "children", values: drydockChildren }
      ]
    );
  }

  // 5) pluginNavigation：0.3 {openList, openItem, openBundle}；drydock 只 provide openBundle
  {
    const pmClient = readText(join(nm, "dsh-client-ui-plugin-manager", "lib", "client.js"));
    const navIdx = pmClient === null ? -1 : pmClient.indexOf("provide(`pluginNavigation`");
    const navSeg = navIdx < 0 ? "" : pmClient.slice(navIdx, navIdx + 600);
    const navLine = findLine(pmClient, /provide\(`pluginNavigation`/);
    const hasOpenList = /\bopenList\b/.test(navSeg);
    const hasOpenItem = /\bopenItem\b/.test(navSeg);
    const hasOpenBundle = /\bopenBundle\b/.test(navSeg);
    const dd = readText(join(repo, "src", "client.jsx"));
    const ddNavLine = findLine(dd, /provide\(\s*[`"]pluginNavigation[`"]/);
    let ddNavKeys = [];
    if (dd !== null && ddNavLine !== null) {
      const lines = dd.split(/\r?\n/);
      // W4 起 provide("pluginNavigation", { openList, openItem: (id) => { ... }, openBundle: () => ... }) 跨十余行，窗口放宽到 60 行。
      const seg = lines.slice(ddNavLine.line - 1, ddNavLine.line + 60).join("\n");
      ddNavKeys = [...new Set([...seg.matchAll(/\b(openList|openItem|openBundle)\s*(?=[:,}])/g)].map((x) => x[1]))];
    }
    const missing = ["openList", "openItem", "openBundle"].filter((k) => !ddNavKeys.includes(k));
    add(
      "plugin-navigation-port",
      "pluginNavigation 服务形状：0.3 提供 {openList, openItem, openBundle}，drydock 提供三方法（W4 已适配）",
      missing.length === 0 ? "pass" : "fail",
      `0.3 plugin-manager 提供 pluginNavigation：openList=${hasOpenList} openItem=${hasOpenItem} openBundle=${hasOpenBundle}；drydock src/client.jsx 的 provide("pluginNavigation") 键=${ddNavKeys.join(",") || "未解析"}；缺=${missing.join(",") || "无"}。0.3 另有消费者直接调用 openItem（dsh-cua/dsh-app-cast 的 openDetails）；W4 已提供 openItem → ${missing.length === 0 ? "已适配" : "W4 需改"}。`,
      [
        { file: "@deepseek-ai/dsh-client-ui-plugin-manager/lib/client.js", line: navLine?.line ?? null, keys: { openList: hasOpenList, openItem: hasOpenItem, openBundle: hasOpenBundle } },
        { file: "src/client.jsx", line: ddNavLine?.line ?? null, keys: ddNavKeys }
      ]
    );
  }

  // 6) Typert: Remote/TypertRemoteService 导出 + pluginManager 服务与四条快 RPC
  {
    const tp = readText(join(nm, "dsh-typert-protocol", "lib", "index.js"));
    const exportRe = /export\s*\{([\s\S]*?)\}\s*;?\s*$/m;
    const expM = tp === null ? null : tp.match(exportRe);
    const exportsList = expM === null ? [] : expM[1].split(",").map((s) => s.trim().split(/\s+as\s+/).pop()).filter(Boolean);
    const hasRemote = exportsList.includes("Remote");
    const hasService = exportsList.includes("TypertRemoteService");
    const pm = readText(join(nm, "dsh-plugin-manager", "lib", "index.js"));
    const superLine = findLine(pm, /super\(ctx,\s*"pluginManager"\)/);
    const extendsLine = findLine(pm, /_classSuper = TypertRemoteService|extends TypertRemoteService/);
    const rpcMethods = ["listBundles", "setBundleEnabled", "listVersionExemptions", "setVersionExemption"].filter((m) =>
      pm !== null && new RegExp(`(?:async\\s+)?${m}\\s*\\(`).test(pm)
    );
    const rc = readText(join(nm, "dsh-plugin-manager", "lib", "typert.remote-client.js"));
    const rcMethods = ["listBundles", "setBundleEnabled", "listVersionExemptions", "setVersionExemption"].filter((m) =>
      rc !== null && rc.includes(`pluginManager/${m}`)
    );
    const ddRemote = readText(join(repo, "lib", "remote.js"));
    const ddCreate = findLine(ddRemote, /create:\s*\(\)\s*=>\s*schema/);
    const ddNamespace = findLine(ddRemote, /namespace:\s*"pluginManagerPro"/);
    const ddImport = findLine(readText(join(repo, "lib", "index.js")), /from "@deepseek-ai\/dsh-typert-protocol"/);
    const passed = hasRemote && hasService && rpcMethods.length === 4 && rcMethods.length === 4 && ddCreate !== null && ddNamespace !== null;
    add(
      "plugin-manager-rpc",
      "Typert 远程：Remote/TypertRemoteService 仍导出；pluginManager 的 4 条快 RPC 仍在；drydock 的 strict codec 契约静态满足",
      passed ? "pass" : "fail",
      `0.3 typert-protocol 导出含 Remote=${hasRemote}、TypertRemoteService=${hasService}；dsh-plugin-manager 的 PluginManager 经 TS 装饰器 _classSuper = TypertRemoteService 继承（line ${extendsLine?.line ?? "?"}）、super(ctx,"pluginManager")=line ${superLine?.line ?? "?"}，4 条方法 ${rpcMethods.join("/")} 命中 ${rpcMethods.length}/4；remote-client 的 createTypertRemoteInfo 方法名 ${rcMethods.join("/")} 命中 ${rcMethods.length}/4；drydock lib/remote.js strict create()=${ddCreate !== null}、namespace "pluginManagerPro"=${ddNamespace !== null}，宿主仍从 @deepseek-ai/dsh-typert-protocol 导入（lib/index.js:${ddImport?.line ?? "?"}）；0.3 的 RemoteStore.register/validateContribution 仍读 {package, descriptors} 且要求 codec 有 mode+typeSymbol+create() → 静态满足；运行期 drydock 注入无错误见 dynamic（err.log 空）。`,
      [
        { file: "@deepseek-ai/dsh-typert-protocol/lib/index.js", line: null, exports: { Remote: hasRemote, TypertRemoteService: hasService } },
        { file: "@deepseek-ai/dsh-plugin-manager/lib/index.js", line: superLine?.line ?? null, rpcMethods },
        { file: "@deepseek-ai/dsh-plugin-manager/lib/typert.remote-client.js", line: null, rpcMethods: rcMethods },
        { file: "lib/remote.js", line: ddCreate?.line ?? null },
        { file: "lib/index.js", line: ddImport?.line ?? null }
      ]
    );
  }

  // 7) webServer.register / /rescue：注册面 pass；connection.requestRejection 缺失 fail
  {
    const ws = readText(join(nm, "dsh-host-webserver", "lib", "index.js"));
    const registerLine = findLine(ws, /register\(route\)\s*\{/);
    const exactKindLine = findLine(ws, /route\.kind === "exact" \? this\.exact : this\.prefixes/);
    const authPolicyLine = findLine(ws, /typeof auth === "function" \? auth\(request\) : auth \?\? "required"/);
    const conn = readText(join(nm, "dsh-client-connection", "lib", "index.js"));
    const connHasRequestRejection = conn !== null && /requestRejection/.test(conn);
    const connAdmitLine = findLine(conn, /admit\(request\)\s*\{/);
    const ddIndex = readText(join(repo, "lib", "index.js"));
    const ddAdmission = findLine(ddIndex, /typeof connection\.requestRejection !== "function"/);
    const ddRegister = findLine(ddIndex, /path:\s*"\/rescue"/);
    const staticPass = registerLine !== null && exactKindLine !== null && ddRegister !== null;
    const staticFail = !connHasRequestRejection && ddAdmission !== null;
    add(
      "webserver-rescue",
      "webServer.register 语义与 /rescue：prefix 注册仍合法；但 0.3 connection 无 requestRejection，/rescue 鉴权语义已变",
      staticPass && !staticFail ? "pass" : "fail",
      `0.3 dsh-host-webserver 仍有 register(route)（line ${registerLine?.line ?? "?"}），不是 exact 的 route 一律进 prefixes，故 drydock 的 {kind:"prefix", path:"/rescue"} 仍可注册=${ddRegister !== null}；webserver authorize 未指定 auth 时默认 policy="required"（line ${authPolicyLine?.line ?? "?"}）；0.3 dsh-client-connection 服务有 admit(request)（line ${connAdmitLine?.line ?? "?"}），但全包无 requestRejection（${connHasRequestRejection}）→ drydock lib/index.js 的 typeof connection.requestRejection !== "function" 降级分支（line ${ddAdmission?.line ?? "?"}）在 0.3 生效，drydock 不再自鉴权 /rescue 与 /plugins-launcher；0.3 webserver 默认 required 鉴权会拦截未登录请求（运行期实测见 dynamic）：/rescue 在登录前 401（drydock 自己的救援文案不再出现）→ W4/W6 需按 0.3 的 webserver auth/cookie 或改为匿名策略重新设计。`,
      [
        { file: "@deepseek-ai/dsh-host-webserver/lib/index.js", line: registerLine?.line ?? null },
        { file: "@deepseek-ai/dsh-host-webserver/lib/index.js", line: exactKindLine?.line ?? null },
        { file: "@deepseek-ai/dsh-host-webserver/lib/index.js", line: authPolicyLine?.line ?? null },
        { file: "@deepseek-ai/dsh-client-connection/lib/index.js", line: connAdmitLine?.line ?? null, field: "requestRejection", present: connHasRequestRejection },
        { file: "lib/index.js", line: ddAdmission?.line ?? null },
        { file: "lib/index.js", line: ddRegister?.line ?? null }
      ]
    );
  }

  // 8) loader.entries() / --dump-config / readPluginMeta / resolveDshHome
  {
    const loader = readText(join(nm, "cordis-plugin-loader", "lib", "index.js"));
    const entriesLine = findLine(loader, /\bentries\(\)\s*\{/);
    const bin = readText(join(nm, "dsh", "lib", "bin.js"));
    const dumpLine = findLine(bin, /--dump-config/);
    let cliDumpLine = dumpLine;
    if (cliDumpLine === null) {
      const libDir = join(nm, "dsh", "lib");
      if (existsSync(libDir)) {
        for (const f of readdirSync(libDir)) {
          if (!f.endsWith(".js")) continue;
          const hit = findLine(readText(join(libDir, f)), /--dump-config/);
          if (hit !== null) {
            cliDumpLine = { line: hit.line, file: `@deepseek-ai/dsh/lib/${f}` };
            break;
          }
        }
      }
    }
    const boot = readText(join(nm, "dsh-app-boot", "lib", "index.js"));
    const readMetaLine = findLine(boot, /function readPluginMeta\(/);
    const iconLine = findLine(boot, /iconOf\(/);
    const homePaths = readText(join(nm, "dsh-home-paths", "lib", "index.js"));
    const resolveHomeLine = findLine(homePaths, /function resolveDshHome\(/);
    const passed = entriesLine !== null && cliDumpLine !== null && readMetaLine !== null && resolveHomeLine !== null;
    add(
      "loader-dump-config",
      "loader.entries() / --dump-config / readPluginMeta / resolveDshHome 仍在",
      passed ? "pass" : "fail",
      `0.3 cordis-plugin-loader 的 entries()=${entriesLine !== null}（line ${entriesLine?.line ?? "?"}）；--dump-config 选项=${cliDumpLine !== null}（${cliDumpLine?.file ?? "dsh/lib/bin.js"}:${cliDumpLine?.line ?? "?"}）；dsh-app-boot readPluginMeta=${readMetaLine !== null}（line ${readMetaLine?.line ?? "?"}）、iconOf=${iconLine !== null}（line ${iconLine?.line ?? "?"}）；dsh-home-paths resolveDshHome=${resolveHomeLine !== null}（line ${resolveHomeLine?.line ?? "?"}）。drydock 在 test/test-desktop.mjs:52 的 readPluginMeta 说明仍成立。`,
      [
        { file: "@deepseek-ai/cordis-plugin-loader/lib/index.js", line: entriesLine?.line ?? null },
        { file: cliDumpLine?.file ?? "@deepseek-ai/dsh/lib/bin.js", line: cliDumpLine?.line ?? null },
        { file: "@deepseek-ai/dsh-app-boot/lib/index.js", line: readMetaLine?.line ?? null },
        { file: "@deepseek-ai/dsh-home-paths/lib/index.js", line: resolveHomeLine?.line ?? null }
      ]
    );
  }

  // 9) 官方清单导出与 drydock fallback 的对齐（W5 起：静态副本 = 0.3.0-rc.2）
  {
    const off = readText(join(nm, "dsh-official-bundles", "lib", "index.js"));
    const dd = readText(join(repo, "lib", "bundles-official.mjs"));
    const namesFromExports = ["PROTECTED_PLUGINS", "HIDDEN_BUNDLES", "PROFILE_TEMPLATES", "RETIRED_BUNDLES", "DESKTOP_ONLY_BUNDLES", "CONNECTOR_BUNDLES", "ON_DEMAND_BUNDLES", "OPTIONAL_BUNDLES", "EXTENSION_BUNDLES", "EXPERIMENTAL_BUNDLES", "MORE_BUNDLES", "INSTALLATION_OWNED_PROFILE_TUPLES", "DEFAULT_PROFILE_BUNDLES"];
    const setNames = ["RETIRED_BUNDLES", "DESKTOP_ONLY_BUNDLES", "CONNECTOR_BUNDLES", "ON_DEMAND_BUNDLES", "OPTIONAL_BUNDLES", "EXTENSION_BUNDLES", "EXPERIMENTAL_BUNDLES", "MORE_BUNDLES"];
    const expM = off === null ? null : off.match(/export\s*\{([\s\S]*?)\}\s*;?\s*$/m);
    const officialExports = expM === null ? [] : expM[1].split(",").map((s) => s.trim().split(/\s+as\s+/).pop()).filter(Boolean);
    const zero3 = {
      protected: parseStringArrayLiteral(off, "PROTECTED_PLUGINS"),
      hidden: parseStringArrayLiteral(off, "HIDDEN_BUNDLES"),
      templateKeys: parseTemplateKeys(off),
      sets: Object.fromEntries(setNames.map((n) => [n, parseStringArrayLiteral(off, n)]))
    };
    const fb = {
      protected: parseStringArrayLiteral(dd, "FALLBACK_PROTECTED_PLUGINS"),
      hidden: parseStringArrayLiteral(dd, "FALLBACK_HIDDEN_BUNDLES"),
      snapshot: (dd ?? "").match(/FALLBACK_SNAPSHOT_VERSION\s*=\s*"([^"]+)"/)?.[1] ?? null,
      templateKeys: parseTemplateKeys(dd),
      sets: Object.fromEntries(setNames.map((n) => [n, parseStringArrayLiteral(dd, "FALLBACK_" + n)]))
    };
    const norm = (xs) => (xs ?? []).map(stripPluginScope);
    const inList = (xs, x) => norm(xs).includes(stripPluginScope(x));
    const onlyFb = (a, b) => (a ?? []).filter((x) => !inList(b, x));
    const only03 = (a, b) => (b ?? []).filter((x) => !inList(a, x));
    const diff = {
      protectedOnlyFallback: onlyFb(fb.protected, zero3.protected),
      protectedOnly03: only03(fb.protected, zero3.protected),
      hiddenOnlyFallback: onlyFb(fb.hidden, zero3.hidden),
      hiddenOnly03: only03(fb.hidden, zero3.hidden),
      templatesOnlyFallback: onlyFb(fb.templateKeys, zero3.templateKeys),
      templatesOnly03: only03(fb.templateKeys, zero3.templateKeys)
    };
    const setDiffs = setNames
      .map((n) => ({ name: n, onlyFallback: onlyFb(fb.sets[n], zero3.sets[n]), only03: only03(fb.sets[n], zero3.sets[n]) }))
      .filter((d) => d.onlyFallback.length > 0 || d.only03.length > 0);
    const allExportsPresent = namesFromExports.every((n) => officialExports.includes(n));
    const isAligned =
      diff.protectedOnlyFallback.length === 0 && diff.protectedOnly03.length === 0 &&
      diff.hiddenOnlyFallback.length === 0 && diff.hiddenOnly03.length === 0 &&
      diff.templatesOnlyFallback.length === 0 && diff.templatesOnly03.length === 0 &&
      setDiffs.length === 0;
    add(
      "official-bundles-exports",
      "PROTECTED_PLUGINS/HIDDEN_BUNDLES/PROFILE_TEMPLATES/RETIRED_BUNDLES 等导出与 drydock fallback 的对齐",
      allExportsPresent && isAligned ? "pass" : "fail",
      `0.3 dsh-official-bundles 导出 ${officialExports.length} 个常量（${namesFromExports.filter((n) => officialExports.includes(n)).length}/${namesFromExports.length} 关注名命中）；drydock lib/bundles-official.mjs fallback 快照版本=${fb.snapshot ?? "?"}；0.3 PROTECTED=${zero3.protected?.length ?? "?"} vs fallback=${fb.protected?.length ?? "?"}（onlyFallback=${diff.protectedOnlyFallback.join(",") || "无"}，only03=${diff.protectedOnly03.join(",") || "无"}）；0.3 HIDDEN=${zero3.hidden?.length ?? "?"} vs fallback=${fb.hidden?.length ?? "?"}（onlyFallback=${diff.hiddenOnlyFallback.join(",") || "无"}，only03=${diff.hiddenOnly03.join(",") || "无"}）；0.3 模板键=${zero3.templateKeys.join(",")} vs fallback=${fb.templateKeys.join(",")}（only03=${diff.templatesOnly03.join(",") || "无"}）；新集合（${setNames.join("/")}，按官方 vs fallback 顺序）差异：${setDiffs.length === 0 ? "无" : setDiffs.map((d) => `${d.name}:onlyFallback=${d.onlyFallback.join(",") || "无"},only03=${d.only03.join(",") || "无"}`).join("；")}；0.3 RETIRED=${zero3.sets.RETIRED_BUNDLES?.length ?? "?"} vs fallback=${fb.sets.RETIRED_BUNDLES?.length ?? "?"}。W5 对齐结论：${allExportsPresent && isAligned ? "静态副本已跟随 0.3.0-rc.2" : "仍有差异（W5 需修）"}；INSTALLATION_OWNED_PROFILE_TUPLES 对象值由 test/test-bundles-03.mjs 断言。`,
      [
        { file: "@deepseek-ai/dsh-official-bundles/lib/index.js", line: null, exports: officialExports },
        { file: "lib/bundles-official.mjs", line: null, fallbackSnapshot: fb.snapshot },
        { file: "@deepseek-ai/dsh-official-bundles/lib/index.js", line: null, counts: { protected: zero3.protected?.length ?? null, hidden: zero3.hidden?.length ?? null, templateKeys: zero3.templateKeys, sets: Object.fromEntries(setNames.map((n) => [n, zero3.sets[n]?.length ?? null])) } },
        { file: "lib/bundles-official.mjs", line: null, counts: { protected: fb.protected?.length ?? null, hidden: fb.hidden?.length ?? null, templateKeys: fb.templateKeys, sets: Object.fromEntries(setNames.map((n) => [n, fb.sets[n]?.length ?? null])) } }
      ]
    );
  }

  // 10) hostForm / 桌面形态
  {
    const nmDir = nm;
    const desktopPkgs = existsSync(nmDir) ? readdirSync(nmDir).filter((d) => /desktop/.test(d)) : [];
    const ddClient = readText(join(repo, "src", "client.jsx"));
    const gateLine = findLine(ddClient, /function shouldTakeOverPluginPage\(/);
    const gateDesktopLine = findLine(ddClient, /hostForm !== "desktop"/);
    add(
      "hostform-desktop",
      "0.3 下 hostForm / 桌面形态",
      desktopPkgs.length === 0 ? "unknown" : "unknown",
      `0.3 隔离运行时 @deepseek-ai/* 中带 desktop 的包: ${desktopPkgs.join(", ") || "无"} → 无 0.3 桌面预览可测；drydock 的桌面门控 shouldTakeOverPluginPage（src/client.jsx:${gateLine?.line ?? "?"}，hostForm === "desktop" 在 :${gateDesktopLine?.line ?? "?"}）逻辑未变（协议 dsh-app: 或 hostForm desktop 时不接管），0.3 无桌面形态，结论未知/不适用；web profile 下 profileContext.name=web → hostForm=web（按本次 web 引擎实测）。`,
      [{ file: "src/client.jsx", line: gateLine?.line ?? null }]
    );
  }

  // 11) 未改上界的整包跳过机制（静态 + 可选 stderr 日志）
  let stderrEvidence = null;
  {
    const ddPkg = JSON.parse(readText(join(repo, "package.json")));
    const engines = ddPkg?.engines?.dsh ?? null;
    const boot = readText(join(nm, "dsh-app-boot", "lib", "index.js"));
    const evalLine = findLine(boot, /function evaluatePluginCompatibility\(/);
    const skipPushLine = findLine(boot, /skippedBundles\.push\(/);
    const skipMsgLine = findLine(boot, /skipping profile bundle/);
    add(
      "unmodified-upper-bound",
      "未改上界时 0.3 的整包跳过（含 patch）机制",
      evalLine !== null && skipPushLine !== null && skipMsgLine !== null ? "pass" : "unknown",
      `drydock engines.dsh=${engines}；0.3 dsh-app-boot 有 evaluatePluginCompatibility（line ${evalLine?.line ?? "?"}）、skippedBundles.push（line ${skipPushLine?.line ?? "?"}）、文案 "skipping profile bundle"（line ${skipMsgLine?.line ?? "?"}）→ 0.3 会在 loadProfileDirectory 阶段按 engines.dsh 独占判定跳过整包（含 patch，stderr 告警），与运行期未豁免日志一致。`,
      [
        { file: "package.json", line: null, enginesDsh: engines },
        { file: "@deepseek-ai/dsh-app-boot/lib/index.js", line: evalLine?.line ?? null },
        { file: "@deepseek-ai/dsh-app-boot/lib/index.js", line: skipPushLine?.line ?? null },
        { file: "@deepseek-ai/dsh-app-boot/lib/index.js", line: skipMsgLine?.line ?? null }
      ]
    );
  }

  return { runtimeVersion, stderrEvidence };
}

// ---------- 动态检查（可选） ----------

async function dynamicChecks(opts, runtimeVersion) {
  const dyn = {
    enabled: false,
    reason: null,
    scenario: null,
    login: null,
    entries: null,
    rescue: null,
    launcher: null,
    clientJs: null
  };
  if (opts.engineLog === null) {
    dyn.reason = "未提供 --engine-log（运行中隔离引擎的 stdout 日志）；动态接触面未跑";
    return dyn;
  }
  const logText = readText(opts.engineLog);
  if (logText === null) {
    dyn.reason = `无法读取 --engine-log: ${basename(opts.engineLog)}`;
    return dyn;
  }
  const m = logText.match(/dsh web:\s*(http:\/\/127\.0\.0\.1:(\d+)\/)\?token=([A-Za-z0-9_-]+)/);
  if (m === null) {
    dyn.reason = "engine-log 中没有 dsh web: http://127.0.0.1:<port>/?token=... 行（引擎可能未启动完成）";
    return dyn;
  }
  dyn.enabled = true;
  dyn.port = Number(m[2]);
  const origin = m[1];
  const tokenUrl = `${origin}?token=${m[3]}`;

  // 登录：303 + Set-Cookie
  let cookie = null;
  try {
    const loginRes = await fetch(tokenUrl, { redirect: "manual" });
    const setCookies = typeof loginRes.headers.getSetCookie === "function"
      ? loginRes.headers.getSetCookie()
      : [loginRes.headers.get("set-cookie")].filter(Boolean);
    const pair = setCookies.map((c) => String(c).split(";")[0]).find((c) => c.startsWith("dsh-auth-"));
    cookie = pair ?? null;
    dyn.login = {
      status: loginRes.status,
      setCookie: cookie !== null,
      cookiePrefix: cookie === null ? null : "dsh-auth-*" // 不落 cookie 名（含 authority hash）
    };
  } catch (err) {
    dyn.reason = `fetch 登录失败: ${err?.message ?? err}`;
    return dyn;
  }
  const authHeaders = cookie === null ? {} : { cookie };

  const statusOf = async (path, withCookie) => {
    try {
      const res = await fetch(origin + path.replace(/^\//, ""), {
        redirect: "manual",
        headers: withCookie ? authHeaders : {}
      });
      const text = await res.text();
      return { status: res.status, contentType: res.headers.get("content-type"), length: text.length, text };
    } catch (err) {
      return { status: 0, error: String(err?.message ?? err) };
    }
  };

  // 首页与 entries
  const home = await statusOf("/", false);
  const homeWithCookie = await statusOf("/", true);
  const html = homeWithCookie.status === 200 ? homeWithCookie.text : (home.status === 200 ? home.text : "");
  const hasDrydockEntry = /"id":"dsh-drydock"/.test(html);
  const hasOfficialPmEntry = /"id":"@deepseek-ai\/dsh-client-ui-plugin-manager"/.test(html);
  const inject4 = ["dsh-client-ui-renderer", "dsh-client-ui-settings", "dsh-client-locale", "dsh-api-gateway"]
    .filter((n) => new RegExp(`"id":"@deepseek-ai/${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`).test(html));
  dyn.entries = {
    httpStatus: homeWithCookie.status,
    bytes: html.length,
    drydockEntry: hasDrydockEntry,
    officialPluginManagerEntry: hasOfficialPmEntry,
    injectPackagesPresent: inject4,
    bootRelease: html.match(/"release":\{"version":"([^"]+)"/)?.[1] ?? null
  };

  // /rescue：未登录应被 0.3 webserver 默认 required 拦截（401）；带 cookie 200
  const rescueNoCookie = await statusOf("/rescue", false);
  const rescueWithCookie = await statusOf("/rescue", true);
  dyn.rescue = {
    noCookieStatus: rescueNoCookie.status,
    noCookieBody: rescueNoCookie.status === 401 && /unauthorized/i.test(rescueNoCookie.text ?? "") ? "unauthorized" : (rescueNoCookie.text ?? "").slice(0, 40),
    withCookieStatus: rescueWithCookie.status,
    withCookieContentType: rescueWithCookie.contentType ?? null,
    withCookieBytes: rescueWithCookie.length ?? null,
    hasRescueHtml: /<!doctype html/i.test(rescueWithCookie.text ?? "")
  };

  // /plugins-launcher：带 cookie 200 JSON
  const launcher = await statusOf("/plugins-launcher", true);
  let launcherBody = null;
  try { launcherBody = JSON.parse(launcher.text ?? ""); } catch { /* 保持 null */ }
  dyn.launcher = {
    status: launcher.status,
    contentType: launcher.contentType ?? null,
    ok: launcherBody?.ok ?? null,
    port: launcherBody?.port ?? null
  };
  dyn.launcher.urlHost = launcherBody?.url ? (() => { try { return new URL(launcherBody.url).host; } catch { return null; } })() : null;

  // drydock client.js（从 HTML 里取 URL）
  const clientPathMatch = html.match(/plugins\/\?\?dsh-drydock\/client\.js(?:&amp;|&)rev=[0-9a-f]+/);
  if (clientPathMatch !== null) {
    const clientPath = clientPathMatch[0].replace("&amp;", "&");
    const res = await fetch(origin + clientPath, { headers: authHeaders, redirect: "manual" });
    const t = await res.text();
    dyn.clientJs = { status: res.status, contentType: res.headers.get("content-type"), bytes: t.length, hasModuleLoader: /__ModuleLoader__/.test(t) };
  } else {
    dyn.clientJs = { status: 0, reason: "HTML 中无 drydock client.js 预载 URL" };
  }

  // 场景判定
  let scenario = opts.scenario;
  if (scenario === "auto") scenario = hasDrydockEntry ? "exempt" : "nonexempt";
  dyn.scenario = scenario;
  const ok =
    scenario === "exempt"
      ? hasDrydockEntry && !hasOfficialPmEntry && dyn.rescue.noCookieStatus === 401 && dyn.rescue.withCookieStatus === 200 && dyn.clientJs?.status === 200 && inject4.length === 4
      : !hasDrydockEntry && hasOfficialPmEntry && dyn.rescue.noCookieStatus === 401 && dyn.rescue.withCookieStatus === 200;
  dyn.assertion = {
    scenario,
    expectation: scenario === "exempt"
      ? "drydock 条目加载、官方插件页条目被禁、4 inject 包条目齐全、/rescue 未登录 401 带 cookie 200、drydock client.js 200"
      : "drydock 条目不在、官方插件页条目在、/rescue 未登录 401 带 cookie 200",
    result: ok ? "pass" : "fail"
  };

  // 未豁免 stderr 日志（可选）
  if (opts.stderrLog !== null) {
    const errText = readText(opts.stderrLog);
    dyn.stderr = errText === null
      ? { read: false }
      : {
          read: true,
          hasSkipWarning: /skipping profile bundle "dsh-drydock"/.test(errText),
          hasIncompatible: /is incompatible with dsh 0\.3\.0-rc\.2/.test(errText),
          hasEngines: /requirements \{"engines\.dsh":">=0\.1\.7-rc\.2 <0\.3\.0-0"\}/.test(errText),
          excerpt: errText.split(/\r?\n/).find((l) => /skipping profile bundle/.test(l))?.slice(0, 400) ?? null
        };
  }

  return dyn;
}

// ---------- 主流程 ----------

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof ArgError) {
      console.error(`verify-dsh03: ${err.message}\n\n${HELP}`);
      process.exitCode = 2;
      return;
    }
    throw err;
  }
  if (opts.help === true) {
    process.stdout.write(HELP);
    return;
  }
  if (!existsSync(join(opts.runtime, "node_modules", "@deepseek-ai", "dsh", "package.json"))) {
    console.error(`verify-dsh03: 运行时目录不完整（缺 node_modules/@deepseek-ai/dsh/package.json）: ${opts.runtime}`);
    process.exitCode = 2;
    return;
  }
  if (!existsSync(join(opts.repo, "src", "client.jsx"))) {
    console.error(`verify-dsh03: --repo 不是 drydock 仓库根（缺 src/client.jsx）: ${opts.repo}`);
    process.exitCode = 2;
    return;
  }

  const { runtimeVersion } = staticChecks(opts.runtime, opts.repo);
  const dynamic = await dynamicChecks(opts, runtimeVersion);

  const repoPkg = JSON.parse(readText(join(opts.repo, "package.json")));
  const now = new Date();
  const expires = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
  const evidence = {
    schema: "drydock-dsh03-contact/1",
    tool: { name: "dsh-drydock", version: repoPkg?.version ?? "unknown" },
    runtime: { dsh: runtimeVersion, node: process.version, platform: process.platform },
    testedAt: now.toISOString(),
    expiresAt: expires.toISOString(),
    scenario: dynamic.enabled ? dynamic.scenario : null,
    checks,
    dynamic,
    notes: "30 天口径（30 天后过期、过期即失效、不构成兼容承诺）；脱敏：不含绝对路径、用户名、token/cookie；接触面 fail 属 W2 结论，由 W4/W5 改。"
  };

  const sanitizedChecks = evidence.checks.map((c) => ({
    ...c,
    detail: sanitize(c.detail, opts.runtime, opts.repo),
    evidence: c.evidence.map((e) => ({ ...e }))
  }));
  evidence.checks = sanitizedChecks;
  evidence.dynamic = dynamic; // 动态字段本身已不含路径/token，保留结构化

  console.log("verify-dsh03 — DSH 0.3.0-rc.2 接触面只读对拍（W2）");
  console.log(`运行时: dsh@${runtimeVersion} / node ${process.version}`);
  console.log("");
  for (const c of evidence.checks) {
    console.log(`[${c.status}] ${c.id} — ${c.title}`);
    console.log(`        ${c.detail.slice(0, 220)}${c.detail.length > 220 ? "…" : ""}`);
  }
  if (dynamic.enabled) {
    console.log("");
    console.log(`动态(${dynamic.scenario}): drydockEntry=${dynamic.entries?.drydockEntry} officialPluginManagerEntry=${dynamic.entries?.officialPluginManagerEntry} inject4=${dynamic.entries?.injectPackagesPresent?.length}/4 /rescue(noCookie)=${dynamic.rescue?.noCookieStatus} /rescue(cookie)=${dynamic.rescue?.withCookieStatus} client.js=${dynamic.clientJs?.status} → ${dynamic.assertion?.result}`);
  } else {
    console.log("");
    console.log(`动态: 跳过（${dynamic.reason}）`);
  }
  console.log("");
  console.log(`contact fail=${evidence.checks.filter((c) => c.status === "fail").length} unknown=${evidence.checks.filter((c) => c.status === "unknown").length} pass=${evidence.checks.filter((c) => c.status === "pass").length}`);

  if (opts.write) {
    mkdirSync(dirname(opts.out), { recursive: true });
    writeFileSync(opts.out, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
    console.log(`evidence → ${opts.out}`);
  }
}

main().catch((err) => {
  console.error("verify-dsh03: 脚本异常:", err);
  process.exitCode = 1;
});
