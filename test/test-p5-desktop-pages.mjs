// P5 桌面页面层（1.3.0 B3）：
//   bootPageHtml / pluginsPageHtml 桌面形态不指向 3080（引擎端口），重启/停止按钮禁用，
//   「市场详情」按钮块不输出；web 形态保持原样（mainLink / 市场详情 / 可点按钮）。
// 静态 + 函数级（不启动服务）；路由接线用源码断言防漏传 desktop 入参。
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0;
let fail = 0;
function ok(name, cond, detail = "") {
	if (cond) { pass++; console.log(`PASS  ${name}`); }
	else { fail++; console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`); }
}

const openBoot = await import("../bin/open-boot.mjs");
const { bootPageHtml, pluginsPageHtml } = openBoot;
ok("open-boot 导出 bootPageHtml / pluginsPageHtml", typeof bootPageHtml === "function" && typeof pluginsPageHtml === "function");

const ENGINE = 3987;
const bootWeb = bootPageHtml({ token: "t0ken", enginePort: ENGINE });
const bootDesktop = bootPageHtml({ token: "t0ken", enginePort: ENGINE, desktop: true });
ok("web 启动页：保留「正在执行 自检 → 修复 → 启动」文案", bootWeb.includes("正在执行 自检 → 修复 → 启动"));
ok("web 启动页：保留跳转入口 entryUrl 逻辑", bootWeb.includes("location.href = r.entryUrl"));
ok("web 启动页：保留完整救援入口说明（检查 / 修复 / 启动 / 停止 / 状态）", bootWeb.includes("/rescue") && bootWeb.includes("检查 / 修复 / 启动 / 停止 / 状态"));
ok("桌面启动页：文案改为桌面应用内打开（不显示自动启动主界面）", bootDesktop.includes("桌面应用由官方管理") && bootDesktop.includes("请在桌面应用内打开主界面"));
ok("桌面启动页：不渲染「正在执行 自检 → 修复 → 启动」与引擎端口跳转", !bootDesktop.includes("正在执行 自检") && !bootDesktop.includes("location.href = r.entryUrl") && !bootDesktop.includes(`http://127.0.0.1:${ENGINE}/`));
ok("桌面启动页：导航保留 /rescue 与 /plugins（提示离线可管理）", bootDesktop.includes("/rescue") && bootDesktop.includes("/plugins") && bootDesktop.includes("桌面离线时可管理插件"));
ok("两形态启动页均注入一次性令牌 meta", bootWeb.includes('<meta name="dsh-pm-token" content="t0ken">') && bootDesktop.includes('<meta name="dsh-pm-token" content="t0ken">'));

const pluginsWeb = pluginsPageHtml({ token: "t0ken", enginePort: ENGINE, launcherPort: 3988 });
const pluginsDesktop = pluginsPageHtml({ token: "t0ken", enginePort: ENGINE, launcherPort: 3988, desktop: true });
ok("web 插件页：保留主界面 mainLink 与可点重启/停止按钮", pluginsWeb.includes('id="mainLink"') && pluginsWeb.includes('<button id="restartBtn" class="danger">') && pluginsWeb.includes('<button id="stopBtn" class="danger">'));
ok("web 插件页：保留「市场详情」按钮块与 noopener,noreferrer 打开", pluginsWeb.includes('"市场详情"') && pluginsWeb.includes('window.open(url, "_blank", "noopener,noreferrer")'));
ok("web 插件页：保留完整配置入口提示", pluginsWeb.includes("「市场详情」打开主界面市场页"));
ok("桌面插件页：不输出 mainLink、市场详情与 window.open（引擎端口入口全去掉）", !pluginsDesktop.includes('id="mainLink"') && !pluginsDesktop.includes('"市场详情"') && !pluginsDesktop.includes("window.open("));
ok("桌面插件页：重启/停止按钮禁用并给桌面托管提示", pluginsDesktop.includes('<button id="restartBtn" class="danger" disabled') && pluginsDesktop.includes('<button id="stopBtn" class="danger" disabled') && pluginsDesktop.includes('id="desktopManagedHint"'));
ok("桌面插件页：配置入口提示改为桌面口径（不跳转主界面）", pluginsDesktop.includes("在桌面应用内 → 插件管理 → 行内 ⚙") && pluginsDesktop.includes("桌面形态不提供跳转主界面的入口"));
ok("桌面插件页：保留只读/插件管理主体（搜索、启停、卸载、更新与令牌 API）", pluginsDesktop.includes('id="restartBtn"') && pluginsDesktop.includes("loadBundles") && pluginsDesktop.includes("<meta name=\"dsh-pm-token\" content=\"t0ken\">"));
ok("两形态插件页均不把主界面地址写死在非市场详情处", !pluginsDesktop.includes(`http://127.0.0.1:${ENGINE}/`));

const src = readFileSync(join(ROOT, "bin", "open-boot.mjs"), "utf8");
ok("路由接线：/ 启动页传 desktop: isDesktopProfile(args.profile)", /bootPageHtml\(\{\s*token,\s*enginePort:\s*ENGINE_PORT,\s*desktop:\s*isDesktopProfile\(args\.profile\)\s*\}\)/.test(src));
ok("路由接线：/plugins 插件页传 desktop: isDesktopProfile(args.profile)", /pluginsPageHtml\(\{[^}]*desktop:\s*isDesktopProfile\(args\.profile\)\s*\}\)/.test(src));
ok("市场详情按钮块只有一份模板（desktop 门控经 marketButtonScript 注入）", (src.match(/var mk = el\("button", null, "市场详情"\)/g) || []).length === 1 && src.includes("${marketButtonScript}"));

console.log(`\n${fail === 0 ? "全部通过" : "存在失败"}：${pass}/${pass + fail} 项通过`);
process.exit(fail === 0 ? 0 : 1);
