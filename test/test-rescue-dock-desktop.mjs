#!/usr/bin/env node
/**
 * test-rescue-dock-desktop.mjs — 1.3.0 B2：桌面形态隐藏右侧栏「快速检查与修复」的 3081 mod 体检入口。
 * 纯源码静态断言（读取 src/client.jsx），不依赖 lib/client.js 构建产物；只读、离线、无 spawn。
 * 覆盖：
 *   1) RescuePanel 接收 hostForm，并按「页面协议 dsh-app: 或 hostForm==="desktop"」判定桌面形态（与 shouldTakeOverPluginPage 同口径）；
 *   2) 桌面形态不渲染「🩺 mod 体检」按钮及其说明，rescueHint 走 rescueHintDesktop 文案（web 文案键保留）；
 *   3) 其余救援动作（诊断/隔离/修复/重启/启动前自检/下载目录/卸载）仍在面板中；
 *   4) 传参链路：apply → installRescueDock → RescueDockPanel → RescuePanel；维护页/管理页两处也传 hostForm；
 *   5) i18n zh/en 同步（rescueHintDesktop 各一条、web 的 rescueHint/rescueModHealth/rescueModHealthHint 未移除）；
 *   6) web 形态的 3081 入口保留且 window.open 带 noopener,noreferrer。
 * 用法：node test/test-rescue-dock-desktop.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const source = readFileSync(join(ROOT, "src", "client.jsx"), "utf8");
let checks = 0;
function ok(condition, message) {
	checks += 1;
	if (!condition) throw new Error(message);
}
function sliceBetween(text, startMarker, endMarker, label) {
	const start = text.indexOf(startMarker);
	ok(start >= 0, `${label}：找不到起始标记 ${startMarker}`);
	const end = text.indexOf(endMarker, start + startMarker.length);
	ok(end > start, `${label}：找不到结束标记 ${endMarker}`);
	return text.slice(start, end);
}

// ---- 1) RescuePanel：hostForm 判定 + 桌面条件渲染 ----
const panel = sliceBetween(source, "function RescuePanel(", "/** P1-4 体检结论样式", "RescuePanel");
ok(/function RescuePanel\(\{[^}]*\bhostForm\b[^}]*\}\)/.test(panel), "RescuePanel 签名必须接收 hostForm");
ok(panel.includes("const desktopHost = hostForm === \"desktop\""), "RescuePanel 需按 hostForm==='desktop' 判桌面形态");
ok(panel.includes("=== \"dsh-app:\""), "RescuePanel 需按页面协议 dsh-app: 判桌面形态");
ok(/\{desktopHost\s*\?\s*null\s*:\s*<button type="button" onClick=\{openLauncherHealth\}/.test(panel), "桌面形态必须条件隐藏「🩺 mod 体检」按钮（openLauncherHealth）");
ok(/\{desktopHost\s*\?\s*null\s*:\s*<p[^\n]*\{t\("rescueModHealthHint"\)\}<\/p>\}/.test(panel), "桌面形态必须条件隐藏 rescueModHealthHint 说明");
ok(panel.includes('t(desktopHost ? "rescueHintDesktop" : "rescueHint")'), "桌面形态 rescueHint 必须改用 rescueHintDesktop 文案，web 保留 rescueHint");
ok(panel.includes('data-drydock-rescue-dock="1"') === false, "RescuePanel 自身不应包含右侧栏容器标记（容器在 RescueDockPanel）");

// ---- 2) 其余救援动作保留 ----
for (const handler of ["onClick={runDiagnose}", "onClick={runRepair}", "onClick={runRestart}", "onClick={runVerify}", "onClick={runFixProfile}", "onClick={runCheckDownloads}"]) {
	ok(panel.includes(handler), `RescuePanel 缺少既有动作：${handler}`);
}
ok(panel.includes("onClick={() => runQuarantine(issue.entryId)}"), "RescuePanel 缺少隔离动作");
ok(panel.includes("onClick={() => runUninstall(issue.moduleName)}"), "RescuePanel 缺少卸载动作");
ok(panel.includes("managed.map("), "RescuePanel 缺管理台（user 插件卸载清单）渲染");

// ---- 3) web 形态 3081 入口不变（按钮可达、noopener）----
ok(panel.includes("const openLauncherHealth = async () =>"), "openLauncherHealth 入口不应被删除（web 仍可达）");
ok(panel.includes("const url = await resolveLauncherHealthUrl();"), "openLauncherHealth 仍应动态解析启动器地址");
ok(panel.includes('window.open(url, "_blank", "noopener,noreferrer")'), "web 体检入口 window.open 必须带 noopener,noreferrer");
ok(source.includes('const LAUNCHER_HEALTH_FALLBACK = "http://127.0.0.1:3081/plugins#health";'), "3081 默认回退地址应保留");

// ---- 4) 传参链路 ----
ok(/function PluginManagerTab\(\{[^}]*\bhostForm\b[^}]*\}\)/.test(source), "PluginManagerTab 需接收并透传 hostForm");
ok(source.includes("hostForm={hostForm}"), "PluginManagerTab/RescueDockPanel 渲染 RescuePanel 时应传 hostForm={hostForm}");
ok((source.match(/hostForm=\{hostForm\}/g) ?? []).length >= 2, "至少右侧栏卡片与维护页两处 RescuePanel 调用要传 hostForm={hostForm}");
ok(source.includes("hostForm={props.hostForm}"), "管理页（PluginManagerProPage）的 RescuePanel 应传 hostForm={props.hostForm}");

const installDock = sliceBetween(source, "function installRescueDock(", "function RescueDockPanel(", "installRescueDock");
ok(installDock.includes("function installRescueDock(scope, api, t, hostForm)"), "installRescueDock 签名需增加 hostForm");
ok(installDock.includes("React.createElement(RescueDockPanel, { api, t, hostForm })"), "installRescueDock 需把 hostForm 传给 RescueDockPanel");

const dockPanel = sliceBetween(source, "function RescueDockPanel(", "/** 挂载远程面", "RescueDockPanel");
ok(dockPanel.includes("function RescueDockPanel({ api, t, hostForm })"), "RescueDockPanel 签名需接收 hostForm");
ok(dockPanel.includes("<RescuePanel"), "RescueDockPanel 应渲染 RescuePanel");
ok(dockPanel.includes("hostForm={hostForm}"), "RescueDockPanel 需把 hostForm 传给 RescuePanel");

const applyHostIdx = source.indexOf("api.hostForm = hostForm;");
const applyDockIdx = source.indexOf("rescueDock = installRescueDock(scope, api, t, hostForm);");
ok(applyHostIdx >= 0, "apply 需在判定 hostForm 后写入 api.hostForm（供 pagePropsInjected 下发）");
ok(applyDockIdx >= 0, "apply 调用 installRescueDock 时需传入 hostForm");
ok(applyHostIdx < applyDockIdx, "api.hostForm 必须在 installRescueDock 之前就绪");
ok(source.includes('function shouldTakeOverPluginPage(protocol, hostForm)') && source.includes('return protocol !== "dsh-app:" && hostForm !== "desktop";'), "桌面判定基准 shouldTakeOverPluginPage 语义不应改动");

// ---- 5) i18n：zh/en 同步，web 键保留 ----
ok((source.match(/\brescueHintDesktop:/g) ?? []).length >= 2, "zh/en 两套 i18n 都应新增 rescueHintDesktop");
ok((source.match(/\brescueHint:\s*"/g) ?? []).length >= 2, "web 的 rescueHint 文案键不得移除（zh/en 各一）");
ok((source.match(/\brescueModHealth:\s*"/g) ?? []).length >= 2, "web 的 rescueModHealth 文案键不得移除");
ok((source.match(/\brescueModHealthHint:\s*"/g) ?? []).length >= 2, "web 的 rescueModHealthHint 文案键不得移除");
const desktopHintLines = source.split("\n").filter((line) => line.includes("rescueHintDesktop:"));
ok(desktopHintLines.some((line) => line.includes("3081") && line.includes("启动前自检")), "zh 的 rescueHintDesktop 应说明不启动 3081 体检页并引导启动前自检");
ok(desktopHintLines.some((line) => line.includes("3081") && line.includes("Pre-boot check")), "en 的 rescueHintDesktop 应说明不启动 3081 体检页并引导 Pre-boot check");

console.log(`B2 RESCUE-DOCK-DESKTOP OK: ${checks} static checks`);
