import {createRuntime, protectMethod, checkQueued} from "./dd13-runtime.mjs";
import {cancelItem, describeChange, describeThrown, failedChange, installItem, inspectError, inspectItem, isSafeExactVersion, normalizeOfficialUndoSteps, quarantineItem, setEnabledItem, uninstallItem, updateItem} from "./dd13-desktop.mjs";
import * as nodeModule from "node:module";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync, appendFileSync, copyFileSync, createReadStream } from "node:fs";
import { Remote, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { isMap, isSeq, parseDocument } from "yaml";
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";
import { z } from "zod";
import { RESCUE_HTML } from "./rescue.js";
import { createOfficialCache } from "./official-cache.mjs";
import { launcherUrlFrom } from "./ports.mjs";
import { readmeIntroInfo } from "./readme-intro.js";
import { npmGlobalRoots } from "./platform.js";
import { aggregateLatest } from "./aggregate.js";
import { bundleOwnerRowsFromDirectory, bundlePatchPaths, ownerBundleOfEntry, resolveBundlePatchFile } from "./bundle-owner-rows.mjs";
import { withSourceSlot, codeloadArchiveUrl, groupRegistryInstalls, readGitRefObject, readAnnotatedTagTarget, sourcesNeedingConfirm, sourcesConfirmDigest } from "./sources.mjs";
import { compareVersions } from "./compare-versions.js";
import { isResolvableBundleManifest, resolveBundleFromDesktop } from "./bundle-scan.mjs";
import { rankMarketResults, marketRelevance, marketSearchText, marketFieldRelevance, marketSynonymSet } from "./market-search.mjs";

// 活跃 Agent 的实时状态只在内存注册表里；文件探测会漏掉运行时维护任务，不能作为 UI 门禁。
const AGENT_GATE_CODES = new Set(["agent-sessions-active", "agent-sessions-unknown"]);
import { fetchDshmarketCatalog, searchDshmarket, mergeDshmarketExactHit, DSHMARKET_TIMEOUT_MS } from "./dshmarket-search.mjs";
import { downloadUrl as downloadPluginUrl, cleanupDownload } from "./downloader.js";
import {
	DRYDOCK_LOCKED_CORE_PACKAGES,
	classifyBundle,
	isEngineProvidedBundle,
	officialCatalog,
	wireOfficialCatalog
} from "./bundles-official.mjs";

/**
 * 本地插件管理器 —— 宿主端 v0.2。
 *
 * 列表投影：名称 / 功能简介 / 必要程度 / 启用状态（含运行期错误与版本更新检测）。
 * 更新：从「配置的更新源」（预填官方 npm 源）检测新版本，并用 pnpm 更新 profile 依赖。
 * 开关：把目标状态持久化到 profile 的 cordis.patch.yml（带归属标记的行），Loader 热重载生效。
 *
 * 补丁持久化机制借鉴 MIT 项目 hrhgit/deepseek-harness-plugin-manager 的实现思路。
 */

//#region 官方 bundle 目录（1.1.0 M3）：保护集/隐藏集跟随 @deepseek-ai/dsh-official-bundles
/**
 * 顶层 await：模块求值完成时目录已定稿。
 * 为什么必须定稿：`snapshot()` 会带出 `official.source`（official / fallback），如果它能在两次
 * 调用之间从 fallback 翻成 official，P-02 的"冷/热快照逐字段相同"就会偶发失败。
 * `officialCatalog()` 内部吞掉全部失败（最坏 = 静态回落副本 + 明确 reason），不会让本模块加载失败。
 */
const OFFICIAL_CATALOG = await officialCatalog();

/**
 * 条目所属分区（host 侧唯一判定点，判定本身委托给 lib/bundles-official.mjs 的纯函数）：
 *   core = 核心组件（锁定） / builtin = 引擎内置组件 / user = 用户插件。
 *
 * 传参说明（**web 侧零回归的关键**）：
 *  - `coreSet`：drydock 自用锁定项（dsh-base / dsh-web-app），等价于 1.0.x client 的
 *    `CORE_PACKAGE_NAMES` 白名单，**不属于官方保护集**；去掉它会把这两个包从"核心"挪到"内置"。
 *  - `protectedSet`：刻意传 null。官方 17 项保护集里约 15 项（api-gateway / ui-plugin-manager /
 *    host-webserver …）是 web profile 里**真实存在的行**，1.0.x 全在"引擎内置组件"区；
 *    把它们搬进"核心组件"会直接改变 web 现有分区（契约 §5.6 要求不变）。官方保护集通过
 *    `snapshot().official` 暴露给 client，由 lead 统一补丁决定何时接入分区。
 *  - `hiddenSet`：官方 HIDDEN_BUNDLES —— 1.1.0 的**真实修复点**：dsh-headless / dsh-sdk-app /
 *    dsh-acp-app / dsh-sdk-minimal / 两个 experimental 常驻件一旦出现在 profile 依赖里
 *    （origin=user），旧逻辑会误判成"用户插件"；现在被强制归入"引擎内置组件"。
 */
/**
 * 1.1.0：补出「已安装但未启用 / 已声明但未安装」的 bundle 行。
 *
 * 为什么需要：3080 的列表来自 loader entries —— 只有**已启用**的 bundle 才有条目；
 * 而 3081 兜底页读的是 profile 清单（`dependencies` ∪ `dsh.profile.bundles`）。
 * 两页成员集因此天然不同，用户看到的就是"同一个 profile、两个页面数量对不上"。
 * 这里把清单里**没有对应 loader 条目**的名字补成**只读行**（enabled=false + 明确理由 + 去哪儿改），
 * 让两页成员一致；顺带把"悬空声明"（声明了但没装）显式暴露出来 —— 那是引擎加载会报错的真实隐患。
 *
 * 纯函数（不读盘、不看 this），便于测试直接对拍 3081 侧的同名实现。
 */
function mergeProfileOnlyBundles(entries, manifest) {
	const loaded = new Set((entries ?? []).map((entry) => packageRoot(entry.packageName ?? entry.moduleName ?? "")));
	const declared = Array.isArray(manifest?.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : [];
	const deps = manifest?.dependencies ?? {};
	const installed = Object.keys(deps);
	const rows = [];
	for (const raw of [...new Set([...installed, ...declared])]) {
		const name = packageRoot(raw);
		if (name === "" || loaded.has(name)) continue;
		const inDeps = installed.includes(raw);
		const isDeclared = declared.includes(raw);
		// 引擎自带的 bundle（core / hidden）不在 dependencies 里，不能因此判成"悬空声明"。
		const provided = isEngineProvidedBundle(name, { hiddenSet: OFFICIAL_CATALOG?.hidden ?? null });
		const dangling = isDeclared && !inDeps && !provided;
		const origin = inDeps ? "user" : "builtin";
		rows.push({
			entryId: `${dangling ? "dangling" : "disabled"}:${name}`,
			configId: name,
			moduleName: name,
			packageName: name,
			description: dangling
				? "已在 dsh.profile.bundles 里声明，但 profile 并没有安装这个包：引擎加载它会报错。应先安装，或把它从 bundles 里摘掉。"
				: "已安装但未启用：它不在 dsh.profile.bundles 里，引擎这次没有加载它（3081 兜底页能看到这一行，本页此前看不到，所以两页数量会对不上）。",
			necessity: "optional",
			enabled: false,
			phase: null,
			error: null,
			protected: true,
			protectionReason: dangling
				? "本页不能修复悬空声明：请到 3081 兜底页 /plugins，或用命令行（dsh plugin --profile <名> add/remove）处理。"
				: "本页不能启用：启用要写 dsh.profile.bundles，请到 3081 兜底页 /plugins 打开开关，或禁用→用命令行。",
			archived: false,
			origin,
			section: sectionOfEntry(name, origin),
			source: origin === "user" ? deriveSourceOf(deps[raw], null) : "builtin",
			sourceOverride: null,
			installedVersion: null,
			latestVersion: null,
			updateSource: null,
			needsUpdate: null,
			managed: false
		});
	}
	return rows;
}

function sectionOfEntry(packageName, origin) {
	return classifyBundle(packageName, {
		coreSet: DRYDOCK_LOCKED_CORE_PACKAGES,
		protectedSet: null,
		hiddenSet: OFFICIAL_CATALOG.hidden,
		origin
	});
}
//#endregion

//#region 元数据目录：功能简介 + 必要程度（core=必须红 / recommended=推荐黄 / optional=可选绿）
const DESCRIPTIONS = {
	// —— 基础层 dsh-base ——
	"timer": "定时器基础设施，任务调度/超时依赖",
	"hmr": "开发期热重载（生产关闭）",
	"llm": "模型接入与请求编排（对话/标题/子代理共用）",
	"session": "会话核心：历史、事件日志、回放",
	"typert": "Typert 协议注册表（远程调用元数据）",
	"typert-loader": "Typert 协议加载器",
	"typert-gateway": "Typert API 网关（可信宿主调用面）",
	"session-title": "会话标题生成",
	"session-title-llm": "基于 LLM 的会话标题",
	"user-questions": "向用户提问的能力",
	"agent": "Agent 核心：工具调用与回合",
	"agent-default-model": "默认模型选择（deepseek-v4-flash）",
	"jobs": "后台任务（本地）",
	"llm-retry": "LLM 调用自动重试",
	"settings": "设置读写（settings.yaml）",
	"credentials": "凭据存储（API Key 等）",
	"llm-pi-ai": "Pi AI 模型通道",
	"session-persistence-jsonl": "会话 JSONL 持久化",
	"attachment-local": "附件（本地文件）",
	"session-query-sqlite": "会话 SQLite 查询",
	"session-projection": "会话投影（供 UI 增量渲染）",
	"session-telemetry-otel": "遥测（默认关闭）",
	"subprocess": "子进程执行基础设施",
	"sandbox": "沙箱后端（本地）",
	"sandbox-policy": "沙箱策略：read-only / workspace-write / danger-full-access",
	"bash-sandbox": "Bash 沙箱（Windows 关闭）",
	"pwsh-sandbox": "PowerShell 沙箱（Windows 启用）",
	"approval": "审批策略（danger-full-access 下为 never）",
	"permission": "权限预设（read-only / workspace-write / danger-full-access）",
	"shell-env": "Shell 环境变量投影",
	"tool-bash": "Bash 工具（服务端行；浏览器端提供）",
	"tool-pwsh": "PowerShell 工具（服务端行；浏览器端提供）",
	"tool-jobs": "后台任务工具（浏览器端提供）",
	"fs-observation-policy": "文件观察策略（读前必读等）",
	"tool-fs": "文件读写工具（浏览器端提供）",
	"tool-fs-search": "文件检索工具（grep/glob，浏览器端提供）",
	"agent-instructions": "Agent 指令注入",
	"skill": "技能（Skill）系统核心",
	"skill-filesystem": "技能文件系统（按技能加载）",
	"skill-badge": "技能徽标（当前技能标记）",
	"tool-skill": "技能工具",
	"commands": "命令系统（/命令）",
	"command-feedback": "反馈命令",
	"goal": "目标系统核心（长任务目标）",
	"goal-round-driver": "目标回合驱动",
	"command-goal": "目标命令",
	"plan-mode": "计划模式（exit_plan_mode 审批）",
	"token-meter": "Token 计量",
	"compaction-basic": "上下文压缩（基础）",
	"command-compact": "压缩命令",
	"subagent": "子代理系统核心",
	"subagent-spawn-in-process": "子代理（进程内 spawn）",
	"subagent-fork-in-process": "子代理（fork 继承上下文）",
	"tool-subagent-control": "子代理控制工具（list/interrupt）",
	"tool-subagent-list-agents": "子代理清单工具",
	"tool-subagent": "子代理工具（spawn）",
	"tool-subagent-fork": "子代理工具（fork）",
	"tool-subagent-report": "子代理结果上报",
	"workflow-worker-thread": "工作流工作线程",
	"tool-workflow": "工作流工具（多代理编排）",
	"timeout-policy": "工具调用超时策略",
	"spill-local": "大输出转储（本地临时文件）",
	"spill-policy": "转储策略（>50KB 转文件）",
	"session-checkpoint-policy": "会话检查点策略",
	"tool-result-pruner": "工具结果裁剪",
	"tool-todo": "任务清单工具（todo_write）",
	"tool-goal": "目标工具（create_goal 等）",
	"tool-ralph": "Ralph 循环工具",
	"tool-str-replace-editor": "字符串替换编辑器工具",
	"repeat-tool-reminder": "工具重试提醒",
	"web": "Web 表面：网页搜索提供方",
	"web-search-deepseek": "DeepSeek 网页搜索",
	"tool-web": "网页搜索工具（浏览器端提供）",
	"tools": "工具注册总装（按工具模式）",
	"system-prompt": "系统提示词",
	"agent-loop": "Agent 循环（工具派发）",
	"fs-sandbox": "文件沙箱（危险模式全放开）",
	"llm-deepseek": "DeepSeek 官方模型通道",
	// —— Web 应用层 dsh-web-app ——
	"code-runtime": "代码运行环境（worker 线程）",
	"storage": "存储核心",
	"storage-json": "JSON 存储后端",
	"storage-domain": "存储域（按域命名空间）",
	"message-feedback": "消息反馈（点赞/踩）",
	"session-log-download": "会话日志导出下载",
	"workspace": "工作区管理",
	"session-projection-cache": "会话投影缓存（增量持久化）",
	"session-stats": "会话统计",
	"directory-picker": "目录选择器（自动）",
	"plugin-inventory": "插件清单投影（只读，供设置页）",
	"api-gateway": "API 网关（宿主）",
	"cordis-host-runner": "宿主侧 Cordis 运行器",
	"web-startup": "Web 启动参数解析（端口等）",
	"webserver": "Web 服务器（dsh web 的 HTTP 入口）",
	"web-runtime": "Web 运行时粘合（前端分发、URL）",
	"client-hmr": "客户端热重载（开发）",
	"modules": "客户端模块系统（插件 bundle 路由）",
	"connection": "浏览器连接（可信宿主）",
	"api-remotes": "远程 API 面（客户端插件调用）",
	"client-runtime": "客户端运行时（浏览器插件宿主）",
	"cordis-client-runner": "浏览器端 Cordis 运行器",
	"ui-theme": "主题",
	"locale": "本地化（中/英）",
	"ui-layout": "界面布局",
	"ui-sidebar": "侧边栏",
	"ui-settings": "设置界面",
	"ui-settings-general": "通用设置页",
	"ui-settings-models": "模型设置页",
	"ui-settings-plugin-inventory": "只读插件清单页（已被本管理器替换）",
	"ui-conversation": "对话界面",
	"ui-tool": "工具调用卡片",
	"ui-cordis": "Cordis 状态界面",
	"ui-workflow-run": "工作流运行界面",
	"ui-deliverables": "交付物界面",
	"ui-workspace": "工作区界面",
	"ui-input-trigger": "输入触发（斜杠命令等）",
	"ui-commands": "命令面板",
	"ui-skill": "技能界面",
	"ui-subagent": "子代理界面",
	"ui-jobs": "后台任务界面",
	"ui-goal": "目标界面",
	"ui-message-feedback": "消息反馈界面",
	"ui-model-selection": "模型选择器",
	"ui-permission": "权限预设界面（ask/never 切换）",
	"ui-agent-preset": "Agent 预设界面",
	"ui-settings-plugins": "插件设置区（承载本管理器的 tab）",
	"ui-plan": "计划模式界面",
	"ui-user-questions": "用户提问界面",
	"ui-trajectory": "轨迹（运行历史）界面",
	"agent-presets": "Agent 预设（standard 等）",
	// —— 本插件 ——
	"drydock": "引擎船坞：插件列表/简介/必要程度/状态/开关/更新"
};

const NECESSITY = {
	// core=必须（红）：关掉就没法用的基础设施
	"timer": "core",
	"llm": "core",
	"session": "core",
	"typert": "core",
	"typert-loader": "core",
	"typert-gateway": "core",
	"agent": "core",
	"agent-default-model": "core",
	"settings": "core",
	"credentials": "core",
	"session-persistence-jsonl": "core",
	"subprocess": "core",
	"sandbox": "core",
	"sandbox-policy": "core",
	"approval": "core",
	"permission": "core",
	"shell-env": "core",
	"fs-observation-policy": "core",
	"tools": "core",
	"system-prompt": "core",
	"agent-loop": "core",
	"fs-sandbox": "core",
	"llm-deepseek": "core",
	"web": "core",
	"web-search-deepseek": "core",
	"code-runtime": "core",
	"storage": "core",
	"storage-json": "core",
	"storage-domain": "core",
	"api-gateway": "core",
	"cordis-host-runner": "core",
	"web-startup": "core",
	"webserver": "core",
	"web-runtime": "core",
	"modules": "core",
	"connection": "core",
	"api-remotes": "core",
	"client-runtime": "core",
	"cordis-client-runner": "core",
	"locale": "core",
	"ui-layout": "core",
	"ui-settings": "core",
	"ui-settings-general": "core",
	"ui-settings-plugins": "core",
	"ui-conversation": "core",
	"skill": "core",
	"commands": "core",
	"session-projection": "core",
	"jobs": "core",
	"drydock": "core",
	// optional=可选（绿）：锦上添花
	"hmr": "optional",
	"session-telemetry-otel": "optional",
	"bash-sandbox": "optional",
	"skill-badge": "optional",
	"command-feedback": "optional",
	"ui-workflow-run": "optional",
	"ui-deliverables": "optional",
	"ui-trajectory": "optional",
	"ui-message-feedback": "optional",
	"ui-model-selection": "optional",
	"client-hmr": "optional",
	"ui-agent-preset": "optional",
	"session-stats": "optional",
	"message-feedback": "optional",
	"session-log-download": "optional"
	// 其余默认 recommended=推荐（黄）
};
//#endregion

//#region profile 补丁持久化（借鉴 MIT 项目 dsh-plugin-manager 的实现）
const PATCH_FILENAME = "cordis.patch.yml";
const OWNER_MARKER = "Managed by dsh-drydock. Remove this row to return control to higher-level configuration.";
// 改名兼容（只读旧、写新）：存量 profile 里的托管行注释是旧包 marker，识别时旧+新都要认，
// 新写入一律用 OWNER_MARKER（新名），否则老用户的托管行会失去识别。
const LEGACY_OWNER_MARKERS = ["Managed by dsh-plugin-manager-pro"];
function isOwnedMarker(comment) {
	if (typeof comment !== "string") return false;
	return comment.includes("Managed by dsh-drydock") === true
		|| LEGACY_OWNER_MARKERS.some((marker) => comment.includes(marker) === true);
}

function profileLocation(baseUrl) {
	if (!baseUrl.startsWith("file:")) throw new Error("dsh-drydock requires a file-backed profile config");
	const root = fileURLToPath(baseUrl);
	const directory = baseUrl.endsWith("/") ? root : dirname(root);
	return {
		directory,
		filename: join(directory, PATCH_FILENAME),
		profileName: basename(directory)
	};
}

function emptyDocument() {
	return parseDocument("[]\n");
}

async function readDocument(filename) {
	let source;
	try {
		source = await readFile(filename, "utf8");
	} catch (error) {
		if (error.code === "ENOENT") return emptyDocument();
		throw error;
	}
	const document = parseDocument(source);
	if (document.errors.length > 0) throw new Error(`cannot parse ${filename}: ${document.errors[0]?.message}`);
	if (!isSeq(document.contents)) throw new Error(`${filename} must contain a YAML sequence of patches`);
	return document;
}

function scalarString(map, key) {
	const value = map.get(key);
	return typeof value === "string" ? value : void 0;
}

function ownedPatch(sequence, configId, moduleName) {
	return sequence.items.find((item) => {
		if (!isMap(item) || scalarString(item, "id") !== configId || scalarString(item, "name") !== moduleName) return false;
		return isOwnedMarker(item.commentBefore);
	});
}

/** 写入一条明确的期望开关状态，不改动用户自有的补丁行。 */
async function writeDesiredState(location, configId, moduleName, enabled) {
	const document = await readDocument(location.filename);
	const sequence = document.contents;
	if (!isSeq(sequence)) throw new Error(`${location.filename} must contain a YAML sequence of patches`);
	let patch = ownedPatch(sequence, configId, moduleName);
	if (patch === void 0) {
		sequence.add(document.createNode({
			id: configId,
			name: moduleName,
			disabled: !enabled
		}));
		const added = sequence.items.at(-1);
		if (!isMap(added)) throw new Error("failed to create a drydock YAML patch");
		patch = added;
		patch.commentBefore = OWNER_MARKER;
	} else {
		patch.set("disabled", !enabled);
	}
	await atomicWrite(location.filename, String(document));
}

/**
 * 从 cordis.patch.yml 回读某个条目的最终期望开关状态。
 * Cordis 的补丁按顺序叠加，同名同 id 的后行覆盖前行；所以取最后一条匹配行（不只看 drydock 托管行）。
 * 返回 found=false 表示没有可证明目标已落盘的补丁行。
 */
function desiredStateFromDocument(document, configId, moduleName) {
	const sequence = document?.contents;
	if (!isSeq(sequence)) return { found: false, enabled: null, owned: false };
	let result = { found: false, enabled: null, owned: false };
	for (const item of sequence.items) {
		if (!isMap(item) || scalarString(item, "id") !== configId || scalarString(item, "name") !== moduleName) continue;
		const disabled = item.get("disabled");
		result = {
			found: true,
			enabled: disabled !== true,
			owned: isOwnedMarker(item.commentBefore)
		};
	}
	return result;
}

async function atomicWrite(filename, content) {
	await mkdir(dirname(filename), { recursive: true });
	const temporary = join(dirname(filename), `.${basename(filename)}.${process.pid}.${randomUUID()}.tmp`);
	await writeFile(temporary, content.endsWith("\n") ? content : `${content}\n`, "utf8");
	await rename(temporary, filename);
}
//#endregion

//#region 侧车状态（<profileDir>/plugin-manager.json v2：源 + 救援 + 来源覆盖 + 操作历史 + 场景 + 待清理）
// 侧车文件名沿用旧名（历史数据文件，不是身份标识；改名会让老用户的操作历史/场景方案失联）
const SIDECAR_FILENAME = "plugin-manager.json";
const SIDECAR_VERSION = 2;
const HISTORY_MAX = 20;
/** 自动隔离阈值（H3）：同一 configId 连续失败达到该次数才写禁用行（跨启动累计）。 */
const AUTO_QUARANTINE_STREAK = 2;
/** 来源标签（手动覆盖的合法值）：npm / github / local / builtin。 */
const SOURCE_LABELS = new Set(["npm", "github", "local", "builtin"]);
/**
 * 1.1.7：更新前预演策略（用户可设，持久化在侧车 update.rehearsal）。
 * - `single`：每个待更新插件各自独立预演（隔离环境里只装它自己的目标版本），通过才更新它；
 * - `combined`：把本批待更新插件放进**同一个**隔离环境一起预演，通过才整批更新（默认）；
 * - `full`：把**整份 profile 依赖集**（含未更新插件）放进一个隔离环境预演，通过才整批更新。
 * 真正的开关在客户端：宿主只负责存策略 + 按模式跑隔离预演。
 */
const UPDATE_REHEARSAL_MODES = new Set(["single", "combined", "full"]);
const DEFAULT_UPDATE_REHEARSAL = "combined";
// 内置源只声明"名字/URL/类型"：official 与 authoritative 一律由 normalizeSourceRecord 按白名单判定
// （所以这里不再写 official —— 那正是 1.0.2 允许客户端/侧车自报 official 的同一个来源）。
const DEFAULT_SOURCES = [
	{ name: "官方源 (npm)", url: "https://registry.npmjs.org", enabled: true, type: "registry" },
	{ name: "GitHub 官方仓库", url: "https://github.com/deepseek-ai/deepseek-harness", enabled: false, type: "github" },
	{ name: "npmmirror 镜像", url: "https://registry.npmmirror.com", enabled: false, type: "registry" }
];

/**
 * 1.0.3 安全修复（A 报告 S1）——**权威源白名单**。
 *
 * 只有内置的 npm 官方与 npmmirror 镜像默认属于权威层；`official` 也**只**按这个白名单判定，
 * 客户端/侧车自报的 official 一律忽略。1.0.2 允许请求体带 `official:true`，再配合
 * `normalizeSourceType` 把任何非 github 源归一成 registry —— 于是"加一个 http 源"
 * 就接管了版本裁决（它返回的 dist-tags 直接决定 pnpm add 的版本与 tarball 来源）。
 * URL 按规范化后比较（忽略结尾 `/`），避免 `https://registry.npmjs.org/` 之类绕过。
 */
const AUTHORITATIVE_SOURCE_URLS = new Set(["https://registry.npmjs.org", "https://registry.npmmirror.com"]);
/** 下载目录 provenance：只保留最近 50 条、7 天内有效（过期记录自动清掉）。 */
const PENDING_DOWNLOAD_MAX = 50;
const PENDING_DOWNLOAD_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** 只有 @deepseek-ai/* 允许走 dist-tags.next 轨道（A 报告 S3）；其余包只认 latest。 */
const DEEPSEEK_SCOPE_RE = /^@deepseek-ai\//;

/** URL 规范化：去首尾空白与结尾 `/`（白名单比较与源去重都走它）。 */
function normalizeSourceUrl(url) {
	return String(url ?? "").trim().replace(/\/+$/, "");
}

/** 明文 http 源：传输可被中间人替换，默认只能当兜底。 */
function isInsecureSourceUrl(url) {
	return /^http:\/\//i.test(String(url ?? ""));
}

/** 是否内置权威源（npm 官方 / npmmirror）。 */
function isBuiltinAuthoritativeUrl(url) {
	return AUTHORITATIVE_SOURCE_URLS.has(normalizeSourceUrl(url));
}

/**
 * 归一化单个更新源 —— 服务端唯一可信入口。
 *
 * official / authoritative / insecure 全部由这里判定，**绝不采信调用方自报的 official**：
 *  · 内置白名单 URL → official:true、authoritative:true；
 *  · 其它源默认 authoritative:false（custom 层，只在权威源拿不到版本时兜底）；
 *  · 显式 `authoritative:true` 是"信任升级"；若源是明文 http，还必须 `allowInsecure:true`，
 *    否则降级为 false，并把原因写进 note 返回给调用方（不静默）。
 */
function normalizeSourceRecord(raw) {
	if (raw === null || typeof raw !== "object" || typeof raw.url !== "string") return null;
	const url = normalizeSourceUrl(raw.url);
	if (!/^https?:\/\//i.test(url)) return null;
	const insecure = isInsecureSourceUrl(url);
	const builtin = isBuiltinAuthoritativeUrl(url);
	let authoritative = builtin;
	let note = null;
	if (!builtin && raw.authoritative === true) {
		if (insecure && raw.allowInsecure !== true) {
			authoritative = false;
			note = "该源是明文 http://，升为权威需同时显式确认 allowInsecure:true；本次已降级为仅兜底（custom 层），不参与权威版本裁决。";
		} else {
			authoritative = true;
		}
	}
	const name = (typeof raw.name === "string" ? raw.name.trim() : "").slice(0, 64) || url;
	return {
		name,
		url,
		enabled: raw.enabled !== false,
		official: builtin,
		authoritative,
		insecure,
		// 明文源只有"内置白名单"或"显式升权威 + 显式 allowInsecure"才记录放行；
		// 侧车读回时据此重新判定，避免明文放行状态被静默继承。
		allowInsecure: insecure && (builtin || (raw.authoritative === true && raw.allowInsecure === true)),
		type: normalizeSourceType(raw.type),
		...(note === null ? {} : { note })
	};
}

/** 源变更审计摘要（写入操作历史）：前后 URL 集合、权威层、明文源。 */
function describeSourceChange(before, after) {
	const beforeUrls = (before ?? []).map((s) => s.url);
	const added = after.map((s) => s.url).filter((url) => !beforeUrls.includes(url));
	const removed = beforeUrls.filter((url) => !after.some((s) => s.url === url));
	const authoritative = after.filter((s) => s.authoritative === true).map((s) => s.name);
	const insecure = after.filter((s) => s.insecure === true).map((s) => s.name);
	return [
		`源 ${beforeUrls.length} → ${after.length}`,
		added.length > 0 ? `新增 ${added.join(", ")}` : "",
		removed.length > 0 ? `移除 ${removed.join(", ")}` : "",
		`权威层：${authoritative.length > 0 ? authoritative.join(", ") : "（无）"}`,
		insecure.length > 0 ? `含明文源：${insecure.join(", ")}` : ""
	].filter((part) => part !== "").join("；");
}

/** 本机回环地址判定（IPv4/IPv6/mapped）。用于无宿主准入服务时的兜底约束。 */
function isLoopbackAddress(remote) {
	const value = String(remote ?? "").trim().toLowerCase();
	return value === "127.0.0.1" || value === "::1" || value === "::ffff:127.0.0.1";
}

/** 下载期望归一化：摘要字段只要非空就保留（格式错的留给校验阶段 fail-closed 拒绝），size 可选。 */
function normalizeDownloadExpect(expect) {
	if (expect === null || typeof expect !== "object") return null;
	const normalized = {};
	if (typeof expect.integrity === "string" && expect.integrity.trim() !== "") {
		normalized.integrity = expect.integrity.trim().toLowerCase();
	} else if (typeof expect.shasum === "string" && expect.shasum.trim() !== "") {
		normalized.shasum = expect.shasum.trim().toLowerCase();
	}
	if (Number.isInteger(expect.size) && expect.size > 0) normalized.size = expect.size;
	return Object.keys(normalized).length > 0 ? normalized : null;
}

/** 读取侧车里的 pendingDownloads（外部可裁剪/损坏，读不到就丢弃）。 */
function normalizePendingDownloads(value) {
	if (!Array.isArray(value)) return [];
	return value
		.filter((item) => item !== null && typeof item === "object" && typeof item.url === "string" && typeof item.packageName === "string" && typeof item.version === "string")
		.map((item) => ({
			url: item.url,
			packageName: item.packageName,
			version: item.version,
			sourceName: typeof item.sourceName === "string" ? item.sourceName : null,
			expect: normalizeDownloadExpect(item.expect),
			unverified: item.unverified === true,
			at: typeof item.at === "string" && !Number.isNaN(Date.parse(item.at)) ? item.at : new Date(0).toISOString()
		}))
		.slice(-PENDING_DOWNLOAD_MAX);
}

/** 读 tar 头里的 NUL 结尾字符串。 */
function readTarString(buffer, offset, length) {
	const slice = buffer.subarray(offset, offset + length);
	const end = slice.indexOf(0);
	const text = (end === -1 ? slice : slice.subarray(0, end)).toString("utf8");
	return text;
}

/**
 * 读取 npm 包归档内 `package/package.json`，返回 {name, version}；读不到/不是 npm 归档返回 null。
 * 用 node:zlib 直接解 tar.gz（不新增依赖，也不调外部 tar）：downloads 目录的 provenance 判定
 * 必须先知道"这个文件声称自己是哪个包哪个版本"，才能去 pendingDownloads 里找来源记录。
 *
 * C-04（zip bomb 防护）：先限制压缩包体积（64 MB）与解压输出上限（64 MB，zlib 的
 * maxOutputLength），再限制 tar 条目数（10000）与条目大小（缓冲区内）；任一越界都按
 * 「不是合法的 npm 归档」返回 null（调用方会拒绝安装），避免小文件解压出 GB 级内存。
 */
const MAX_ARCHIVE_COMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_ARCHIVE_EXTRACTED_BYTES = 64 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 10000;

function readArchivePackageManifest(file) {
	let buffer;
	try {
		const stat = statSync(file);
		if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_ARCHIVE_COMPRESSED_BYTES) return null;
		buffer = gunzipSync(readFileSync(file), { maxOutputLength: MAX_ARCHIVE_EXTRACTED_BYTES });
	} catch {
		return null;
	}
	let offset = 0;
	let entries = 0;
	while (offset + 512 <= buffer.length) {
		entries += 1;
		if (entries > MAX_ARCHIVE_ENTRIES) return null;
		const header = buffer.subarray(offset, offset + 512);
		// 全零块 = 归档结束
		if (header.every((byte) => byte === 0)) break;
		const rawName = readTarString(header, 0, 100).trim();
		const sizeText = readTarString(header, 124, 12).trim();
		const size = sizeText === "" ? 0 : Number.parseInt(sizeText, 8);
		if (!Number.isFinite(size) || size < 0) return null;
		const type = String.fromCharCode(header[156] === 0 ? 48 : header[156]);
		const name = rawName.replace(/^\.\//, "");
		const dataStart = offset + 512;
		const dataEnd = dataStart + size;
		if (dataEnd > buffer.length) return null;
		// 只认普通文件；PAX/GNU 扩展头（x/g/L）跳过，继续找真正的条目
		if ((type === "0" || type === "\u0000" || type === "") && /(^|\/)package\/package\.json$/.test(name)) {
			try {
				const manifest = JSON.parse(buffer.subarray(dataStart, dataEnd).toString("utf8"));
				if (typeof manifest?.name === "string" && typeof manifest.version === "string" && manifest.name !== "" && manifest.version !== "") {
					// 1.1.1：额外带出 engines / peerDependencies，供宿主兼容门禁在 pnpm 之前判定（老调用方只读 name/version，不受影响）
					return { name: manifest.name, version: manifest.version, engines: manifest.engines ?? null, peerDependencies: manifest.peerDependencies ?? null };
				}
			} catch {
				return null;
			}
			return null;
		}
		offset = dataStart + Math.ceil(size / 512) * 512;
	}
	return null;
}

/**
 * 流式校验归档摘要（expect.integrity / expect.shasum）。
 * - 两者都没有（expect 为空或只有 size）→ 默认**拒绝安装**（C-01：来源记录不能自证内容，
 *   不可验证的下载不应绕过 provenance 门禁）；仅当调用方显式传入
 *   `{ allowUnverified: true }`（security.unverifiedDownloads === "allow" 且记录标记了
 *   unverified）才放行，此时返回 `{ok:true, verified:false}`，**不宣称已校验**。
 * - 有摘要 → 必须一致，不一致直接拒绝（内容可能被替换，没有任何理由放行）。
 */
async function verifyArchiveDigest(file, expect, options = {}) {
	const wanted = [];
	if (typeof expect?.integrity === "string") {
		const match = /^(sha1|sha256|sha512)-([0-9a-f]+)$/i.exec(expect.integrity.trim());
		if (match === null) return { ok: false, verified: false, message: "来源记录里的完整性摘要格式无法识别，已拒绝安装（请重新生成下载链接）。" };
		wanted.push({ algorithm: match[1].toLowerCase(), hex: match[2].toLowerCase() });
	} else if (typeof expect?.shasum === "string") {
		if (!/^[0-9a-f]{40}$/i.test(expect.shasum.trim())) return { ok: false, verified: false, message: "来源记录里的 shasum 格式无法识别，已拒绝安装（请重新生成下载链接）。" };
		wanted.push({ algorithm: "sha1", hex: expect.shasum.trim().toLowerCase() });
	}
	if (wanted.length === 0) {
		if (options.allowUnverified === true) return { ok: true, verified: false, message: null };
		return {
			ok: false,
			verified: false,
			message: "来源记录里没有可校验的完整性摘要（无 integrity/shasum），按默认安全策略已拒绝安装；如确实信任该来源，可把 security.unverifiedDownloads 设为 allow 后重新下载。"
		};
	}
	const hashes = new Map(wanted.map((item) => [item.algorithm, createHash(item.algorithm)]));
	await new Promise((resolve, reject) => {
		const stream = createReadStream(file);
		stream.on("data", (chunk) => {
			for (const hash of hashes.values()) hash.update(chunk);
		});
		stream.on("error", reject);
		stream.on("end", resolve);
	});
	for (const item of wanted) {
		const actual = hashes.get(item.algorithm).digest("hex");
		if (actual !== item.hex) {
			return {
				ok: false,
				verified: false,
				message: `归档摘要不匹配（${item.algorithm}：期望 ${item.hex.slice(0, 16)}…，实际 ${actual.slice(0, 16)}…），内容可能被篡改，已拒绝安装。`
			};
		}
	}
	return { ok: true, verified: true, message: null };
}

/**
 * 安全修复（CWE-494 供应链投毒）——dshfind（插件超市）源**整体移除**，不再提供：
 * 它把 `topic:dsh-plugin <包名>` 的 GitHub 搜索结果里**第一个同名仓库**当发布源
 * （不校验 owner/repo、不比对 npm 登记的 repository、不查 provenance），
 * 伪造一个同名仓库 + v999.0.0 release 就能在默认更新流程里赢过官方发布，
 * 宿主再从该仓库取 release 资产/ torrent / codeload 交给下载器安装。
 *
 * 为什么不是"留着但默认关"：它能带来的**唯一**增量是「包在 npm 上有、但只在 GitHub
 * 发新版本」这一小类；而这类发布恰恰没有 npm 登记可做信任锚点，provenance 校验必然
 * 拒掉 —— 也就是说加固后的 dshfind 对这类包等于不工作，对 registry 能管的包又纯属
 * 重复。留一个"看起来能用、实则要么不安全要么无效"的源，比移除更容易误导用户。
 * registry 源本身给权威版本；GitHub 源是用户显式配置的**固定仓库**，不是搜索出来的
 * 发布源 —— 二者都不需要 dshfind。相关更新流程、缓存与测试夹具已一并删除。
 */
/** 旧版内置 dshfind 源的残留识别（侧车文件里可能还存着 enabled:true 的条目）。 */
function isLegacyDshfindSource(source) {
	if (source?.type === "dshfind") return true;
	return /^https?:\/\/(?:www\.)?dshfind\.com(?:\/|$)/i.test(String(source?.url ?? ""));
}

/** 归一化源类型：只剩 registry / github 两类（旧 dshfind 值统一降级为 registry，侧车读取时会先剔除）。 */
function normalizeSourceType(type) {
	return type === "github" ? "github" : "registry";
}

function defaultSidecarState() {
	return {
		version: SIDECAR_VERSION,
		// 内置源也走服务端归一化：official/authoritative 一律由白名单判定，不沿用常量里的自报值
		sources: DEFAULT_SOURCES.map((source) => normalizeSourceRecord(source)).filter((source) => source !== null),
		rescue: { autoQuarantine: false },
		// 1.1.7：更新前预演策略（single=逐个独立 / combined=本批组合 / full=全环境）
		update: { rehearsal: DEFAULT_UPDATE_REHEARSAL },
		// 来源人工修正：packageName -> 标签（npm / github / local / builtin）
		overrides: { source: {} },
		// 操作历史（新→旧追加，最多 HISTORY_MAX 条）
		history: [],
		// 场景方案：{id, name, createdAt, updatedAt, states: {configId: bool}}
		scenarios: [],
		// 卸载残留（Windows 文件锁导致的删除失败，下次启动重试）
		pendingRemovals: [],
		// 下载目录 provenance：本管理器生成过下载链接的期望记录（checkDownloads 的唯一入口凭证）
		pendingDownloads: [],
		// 自动隔离的连续失败计数：configId -> 次数（跨启动累计，H3）
		failureStreak: {}
	};
}

/** 校验并归一化历史记录（外部可裁剪旧字段，保持只读使用安全）。 */
function normalizeUndo(undo) {
	if (undo === null || typeof undo !== "object") return null;
	// 1.3.2-rc.3：桌面官方委托的可逆步骤（白名单令牌，只由官方 pluginManager 执行；不落路径/命令）。
	if (undo.type === "official-steps") {
		const steps = normalizeOfficialUndoSteps(undo.steps);
		if (steps === null) return null;
		return { type: "official-steps", manifest: null, patch: null, packageName: null, spec: null, changes: [], steps };
	}
	// 1.1.6（item 5）：新增 restore-version —— 更新成功后记录旧精确版本，撤销 = pnpm add 回旧版。
	if (undo.type !== "restore-files" && undo.type !== "patch-state" && undo.type !== "restore-version") return null;
	return {
		type: undo.type,
		manifest: typeof undo.manifest === "string" ? undo.manifest : null,
		patch: typeof undo.patch === "string" ? undo.patch : null,
		packageName: typeof undo.packageName === "string" ? undo.packageName : null,
		spec: typeof undo.spec === "string" ? undo.spec : null,
		changes: Array.isArray(undo.changes)
			? undo.changes.filter((c) => c !== null && typeof c === "object" && typeof c.configId === "string" && typeof c.moduleName === "string" && typeof c.enabled === "boolean")
				.map((c) => ({ configId: c.configId, moduleName: c.moduleName, enabled: c.enabled }))
			: []
	};
}

function normalizeHistoryItem(item) {
	return {
		id: typeof item.id === "string" ? item.id : randomUUID(),
		at: typeof item.at === "string" ? item.at : new Date(0).toISOString(),
		action: typeof item.action === "string" ? item.action : "unknown",
		label: item.label,
		detail: typeof item.detail === "string" ? item.detail : "",
		result: item.result === "failed" ? "failed" : "ok",
		undone: item.undone === true,
		undo: normalizeUndo(item.undo)
	};
}

/** 读取并规范化侧车状态（兼容 v1：只有 sources + rescue）。 */
function readSidecarState(location) {
	const state = defaultSidecarState();
	try {
		const parsed = JSON.parse(readFileSync(join(location.directory, SIDECAR_FILENAME), "utf8"));
		if (Array.isArray(parsed?.sources)) {
			const seenUrls = new Set();
			const sources = [];
			for (const s of parsed.sources) {
				if (s === null || typeof s !== "object" || typeof s.name !== "string" || typeof s.url !== "string") continue;
				// 安全修复：旧侧车里的 dshfind 条目直接丢弃 —— 该源的实现已移除，
				// 留着它会被当成 registry 去请求 https://dshfind.com/...（永远 404 还污染版本缓存）。
				if (isLegacyDshfindSource(s)) continue;
				// official/authoritative/insecure 由服务端重新判定：侧车里的自报 official 不作数
				const record = normalizeSourceRecord(s);
				if (record === null || seenUrls.has(record.url)) continue;
				seenUrls.add(record.url);
				sources.push(record);
			}
			if (sources.length > 0) state.sources = sources;
		}
		state.rescue = { autoQuarantine: parsed?.rescue?.autoQuarantine === true };
		// 1.1.7：更新前预演策略（只认三个合法值；旧侧车/坏数据回落默认 combined）
		state.update = { rehearsal: UPDATE_REHEARSAL_MODES.has(parsed?.update?.rehearsal) ? parsed.update.rehearsal : DEFAULT_UPDATE_REHEARSAL };
		if (typeof parsed?.overrides === "object" && parsed.overrides !== null && typeof parsed.overrides.source === "object" && parsed.overrides.source !== null) {
			for (const [pkg, label] of Object.entries(parsed.overrides.source)) {
				if (typeof pkg === "string" && typeof label === "string" && SOURCE_LABELS.has(label)) state.overrides.source[pkg] = label;
			}
		}
		if (Array.isArray(parsed?.history)) {
			state.history = parsed.history
				.filter((h) => h !== null && typeof h === "object" && typeof h.id === "string" && typeof h.label === "string")
				.slice(-HISTORY_MAX)
				.map(normalizeHistoryItem);
		}
		if (Array.isArray(parsed?.scenarios)) {
			state.scenarios = parsed.scenarios
				.filter((s) => s !== null && typeof s === "object" && typeof s.id === "string" && typeof s.name === "string" && typeof s.states === "object" && s.states !== null)
				.map((s) => ({
					id: s.id,
					name: String(s.name).slice(0, 40),
					createdAt: typeof s.createdAt === "string" ? s.createdAt : new Date(0).toISOString(),
					updatedAt: typeof s.updatedAt === "string" ? s.updatedAt : typeof s.createdAt === "string" ? s.createdAt : new Date(0).toISOString(),
					states: Object.fromEntries(Object.entries(s.states).filter(([, v]) => typeof v === "boolean"))
				}));
		}
		if (Array.isArray(parsed?.pendingRemovals)) {
			state.pendingRemovals = parsed.pendingRemovals.filter((p) => typeof p === "string");
		}
		// 下载目录 provenance 记录（旧侧车没有该字段 → 默认空数组：不认任何历史下载）
		state.pendingDownloads = normalizePendingDownloads(parsed?.pendingDownloads);
		if (parsed?.failureStreak !== null && typeof parsed?.failureStreak === "object") {
			for (const [id, count] of Object.entries(parsed.failureStreak)) {
				if (typeof id === "string" && Number.isInteger(count) && count > 0) state.failureStreak[id] = Math.min(count, 16);
			}
		}
	} catch {
		// 侧车文件缺失或损坏 -> 默认状态
	}
	return state;
}

/** 全量写侧车（v2 JSON，无 BOM）。 */
async function writeSidecarState(location, state) {
	await atomicWrite(join(location.directory, SIDECAR_FILENAME), JSON.stringify(state, null, 2) + "\n");
}

/** 读取救援配置（侧车 rescue 字段）。 */
function readRescueConfig(location) {
	return readSidecarState(location).rescue;
}
//#endregion

//#region 版本检测（只缓存确定性结论；网络类失败有短合流窗口 + 指数退避，且可被显式重试穿透）
const VERSION_CACHE = new Map();
const VERSION_TTL_MS = 30 * 60 * 1000;
/**
 * C-02：网络类失败**不允许**写 VERSION_CACHE —— 那等于把网络问题记成「无更新」30 分钟，
 * 用户网络恢复后点多少次「重试」都不会联网。失败只进这个 30 秒合流窗口，作用仅是让
 * 同一波并发/连点不重复打网络；任何显式重试（options.force === true）都会绕过它并真正联网。
 * 负缓存（VERSION_CACHE 的 latest=null）只允许记确定性结论。
 */
const VERSION_FAILURE_CACHE = new Map();
const NEGATIVE_TTL_MS = 30 * 1000;
const LATEST_CACHE = new Map();
/** 源限流熔断：403/429 后冷却 10 分钟（github api 限流）。 */
const SOURCE_COOLDOWN = new Map();
const COOLDOWN_MS = 10 * 60 * 1000;
/**
 * C-09：错误三态 —— 版本查询的失败原因必须能透传到客户端文案，
 * 「源里没有这个包(404)」与「网络不可达」不能再收敛成同一个 null。
 */
const REASON = {
	OK: "ok",
	/** 确定性：源里确实没有这个包/没有可用 release（可安全当「无更新」）。 */
	NOT_FOUND: "not-found",
	/** 不确定、可重试：连接失败/DNS 失败/5xx。 */
	NETWORK: "network",
	/** 不确定、可重试：单请求超时或总预算耗尽。 */
	TIMEOUT: "timeout",
	/** 限流冷却或指数退避中（稍后自动重试）。 */
	BACKOFF: "backoff",
	/** 没有启用的源。 */
	NO_SOURCE: "no-source"
};
/** 网络类（不确定、可重试）原因：这类结果禁止进长期负缓存。 */
const NETWORK_REASONS = new Set([REASON.NETWORK, REASON.TIMEOUT]);
/**
 * C-03：网络类失败按源指数退避（15s 起、翻倍、最长 10 分钟）。显式重试（force）可穿透一次；
 * 同一次 refresh() 内同一源连续失败 RUN_FAIL_LIMIT 次即本批次熔断，不再反复吃满超时。
 */
const SOURCE_BACKOFF = new Map();
const BACKOFF_BASE_MS = 15 * 1000;
const BACKOFF_MAX_MS = 10 * 60 * 1000;
const RUN_FAIL_LIMIT = 5;
/**
 * C-03：检查更新的**总时长上限**（毫秒）—— 到点即中止（不再发起新请求，在飞请求按剩余预算 abort），
 * 必须显著小于客户端 withTimeout（src/client.jsx：120s，原 240s）。
 */
const REFRESH_BUDGET_DEFAULT_MS = 90 * 1000;
let refreshBudgetMs = REFRESH_BUDGET_DEFAULT_MS;

/** 限流冷却键：github 源共用 api.github.com 配额。 */
function cooldownKey(source) {
	return source?.type === "github" ? "https://api.github.com" : source?.url ?? "";
}

/** 该源是否处于限流冷却期。 */
function isCoolingDown(source) {
	const key = cooldownKey(source);
	if (key === "") return false;
	const until = SOURCE_COOLDOWN.get(key);
	return until !== void 0 && Date.now() < until;
}

/** 标记源限流冷却（403/429 时调用）。 */
function markCooldown(source, status) {
	const key = cooldownKey(source);
	if (key === "") return;
	SOURCE_COOLDOWN.set(key, Date.now() + COOLDOWN_MS);
}

/** 把 fetch 异常/状态归类成 REASON（网络类不确定错误一律不出长期结论）。 */
function classifyFetchError(error) {
	const name = error?.name ?? "";
	const code = error?.cause?.code ?? error?.code ?? "";
	if (name === "TimeoutError" || name === "AbortError" || code === "UND_ERR_CONNECT_TIMEOUT" || code === "ETIMEDOUT") return REASON.TIMEOUT;
	// DNS/连接失败/连接重置/5xx 都归 NETWORK：不确定，可重试
	return REASON.NETWORK;
}

/** 该源当前是否处于时间维度退避（显式重试 force 可穿透一次）。 */
function isBackingOff(source, options) {
	if (options?.force === true) return false;
	const key = cooldownKey(source);
	if (key === "") return false;
	const entry = SOURCE_BACKOFF.get(key);
	return entry !== void 0 && Date.now() < entry.until;
}

/** 本批次熔断：同一次 refresh() 内该源已连续失败太多次，本批次不再发起新请求。 */
function isRunSkipped(source, options) {
	const run = options?.runState;
	if (run === void 0 || run === null) return false;
	return run.skip.has(cooldownKey(source));
}

/** 该源本次是否应跳过（限流冷却 / 时间退避 / 本批次熔断）。 */
function isSourceSkipped(source, options) {
	return isCoolingDown(source) || isRunSkipped(source, options) || isBackingOff(source, options);
}

/** C-03：网络类失败 → 指数退避 + 本批次计数（达到 RUN_FAIL_LIMIT 即熔断）。 */
function markSourceFailure(source, options) {
	const key = cooldownKey(source);
	if (key === "") return;
	const streak = (SOURCE_BACKOFF.get(key)?.streak ?? 0) + 1;
	SOURCE_BACKOFF.set(key, { streak, until: Date.now() + Math.min(BACKOFF_BASE_MS * 2 ** (streak - 1), BACKOFF_MAX_MS) });
	const run = options?.runState;
	if (run !== void 0 && run !== null) {
		const count = (run.failures.get(key) ?? 0) + 1;
		run.failures.set(key, count);
		if (count >= RUN_FAIL_LIMIT) run.skip.add(key);
	}
}

/** 成功即清零退避/本批次失败计数（网络恢复后立刻恢复正常节奏）。 */
function markSourceSuccess(source, options) {
	const key = cooldownKey(source);
	SOURCE_BACKOFF.delete(key);
	options?.runState?.failures?.delete(key);
}

/**
 * C-03：把总预算折算进单请求超时 —— 预算耗尽返回 null（调用方不再发起请求），
 * 未耗尽则单请求超时取 min(自身超时, 剩余预算)，保证在飞请求到点就被 abort。
 */
function budgetSignal(timeoutMs, options) {
	const deadline = options?.deadline;
	if (deadline === void 0 || deadline === null) return AbortSignal.timeout(timeoutMs);
	const remaining = deadline - Date.now();
	if (remaining <= 0) return null;
	return AbortSignal.timeout(Math.max(1, Math.min(timeoutMs, remaining)));
}

/** 总预算是否已耗尽（refresh 的批次循环据此中止）。 */
function budgetExpired(options) {
	const deadline = options?.deadline;
	return deadline !== void 0 && deadline !== null && Date.now() >= deadline;
}

/**
 * C-09：把 reason 翻成「可行动」的状态与文案 ——
 * 网络类（network/timeout/backoff）必须说「网络不可达，可重试」，
 * 确定性 404 才说「没有此插件/无更新」。两者不能再共用一句话。
 */
function versionFailureText(reason) {
	if (NETWORK_REASONS.has(reason)) {
		return { status: "network-error", message: "网络不可达，可重试：检查网络后再次点击更新（本次失败不写缓存，重试会真正联网）。" };
	}
	if (reason === REASON.NOT_FOUND) {
		return { status: "not-found", message: "更新源里没有此插件（404），视为无更新：请核对包名或更新源配置。" };
	}
	if (reason === REASON.BACKOFF) {
		return { status: "network-error", message: "更新源处于限流冷却/退避中，稍后自动重试（点「检查更新」可强制重试一次）。" };
	}
	return { status: "not-managed", message: "没有可用的更新源（或该源未提供发布资产）。" };
}

/**
 * 统一返回 {version, repo, reason}：repo 仅供 github 源下载时使用，
 * reason 见 REASON（C-09：404 与网络异常在下游必须可区分）。
 *
 * 1.1.0：外面套一层**源级 semaphore**（GitHub 源 2 并发、其它源 8）——
 * 1.0.2 审查实测 165 包 × 每包并行打所有源会把未认证 GitHub API（60 次/小时）打爆。
 */
async function fetchLatestVersion(packageName, source, options) {
	return await withSourceSlot(source, () => fetchLatestVersionInner(packageName, source, options));
}

async function fetchLatestVersionInner(packageName, source, options) {
	// 同一包最近一次失败的具体原因（timeout/network/not-found）优先于「源级退避」返回：
	// 两者都不联网，但具体原因更可行动（「网络不可达」比「退避中」更清楚）。失败窗口只有 30 秒。
	if (options?.force !== true) {
		const recentKey = `${source.url}\0${packageName}`;
		const recent = VERSION_FAILURE_CACHE.get(recentKey);
		if (recent !== void 0 && Date.now() - recent.at < NEGATIVE_TTL_MS) return { version: null, repo: null, reason: recent.reason };
	}
	if (isSourceSkipped(source, options)) return { version: null, repo: null, reason: REASON.BACKOFF };
	if (source.type === "github") {
		const inner = await fetchLatestGithubVersion(packageName, source.url, source, options);
		return { version: inner.version, repo: githubRepoOf(source.url), reason: inner.reason };
	}
	// 只剩 registry 与 github 两类源（dshfind 已随 CWE-494 修复移除，见 DEFAULT_SOURCES 注释）
	const key = `${source.url}\0${packageName}`;
	if (options?.force !== true) {
		const cached = VERSION_CACHE.get(key);
		if (cached !== void 0 && Date.now() - cached.at < VERSION_TTL_MS) return { version: cached.latest, repo: null, reason: cached.latest === null ? REASON.NOT_FOUND : REASON.OK };
		// （失败合流窗口已在函数入口查过，这里只剩确定性结论缓存）
	} else {
		// 显式重试：清掉失败合流窗口，确保真的再联网一次
		VERSION_FAILURE_CACHE.delete(key);
	}
	let latest = null;
	let reason = REASON.OK;
	try {
		const encoded = packageName.replaceAll("/", "%2F");
		const signal = budgetSignal(8000, options);
		if (signal === null) return { version: null, repo: null, reason: REASON.TIMEOUT };
		const response = await fetch(`${source.url.replace(/\/+$/, "")}/${encoded}`, {
			signal,
			headers: { accept: "application/vnd.npm.install-v1+json" }
		});
		if (response.ok) {
			const meta = await response.json();
			const tags = meta["dist-tags"] ?? {};
			// A 报告 S3：next 轨道只给「@deepseek-ai/* + 内置权威源」。
			// 1.0.2 对所有包一律 `next ?? latest`，于是 RC（例如 drydock 自己的 1.1.0-rc）
			// 会被 compareVersions 当成可升级版本推给用户并 pnpm add；自定义源还能改 next，
			// 等于多一个可操纵字段。其余包只认 latest，且 prerelease（含 `-`）视为无可用版本。
			const trustedNext = DEEPSEEK_SCOPE_RE.test(packageName) && (source.authoritative === true || isBuiltinAuthoritativeUrl(source.url));
			if (trustedNext) {
				latest = tags.next ?? tags.latest ?? null;
			} else {
				const candidate = typeof tags.latest === "string" ? tags.latest : null;
				latest = candidate !== null && !candidate.includes("-") ? candidate : null;
			}
			// 源明确答复但没有任何可用 tag：确定性「无更新」
			if (latest === null) reason = REASON.NOT_FOUND;
		} else if (response.status === 404) {
			// C-09：包不存在是确定性结论（可当「无更新」），与网络异常分开
			reason = REASON.NOT_FOUND;
		} else if (response.status === 403 || response.status === 429) {
			markCooldown(source, response.status);
			reason = REASON.BACKOFF;
		} else {
			// 5xx 等：不确定（不得写负缓存）
			reason = REASON.NETWORK;
		}
	} catch (error) {
		reason = classifyFetchError(error);
		latest = null;
	}
	if (reason === REASON.OK || reason === REASON.NOT_FOUND) {
		VERSION_CACHE.set(key, { at: Date.now(), latest });
		VERSION_FAILURE_CACHE.delete(key);
		if (reason === REASON.OK) markSourceSuccess(source, options);
	} else {
		VERSION_FAILURE_CACHE.set(key, { at: Date.now(), reason });
		if (NETWORK_REASONS.has(reason)) markSourceFailure(source, options);
	}
	return { version: latest, repo: null, reason };
}

/** 从 GitHub 仓库 URL 解析 owner/repo。 */
function githubRepoOf(repoUrl) {
	const match = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)/.exec(repoUrl ?? "");
	return match === null ? null : `${match[1]}/${match[2]}`;
}

/** 拉取仓库最新 release（失败返回 null）。 */
async function fetchGitHubRelease(repo) {
	try {
		const response = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
			signal: AbortSignal.timeout(8000),
			headers: { "user-agent": "dsh-drydock", accept: "application/vnd.github+json" }
		});
		if (!response.ok) return null;
		return await response.json();
	} catch {
		return null;
	}
}

/**
 * 从 GitHub release 资产推导下载校验期望（CWE-494 接线）。
 *
 * GitHub 的 releases API 会为每个资产给出 `digest`（形如 `sha256:<64 hex>`）与 `size`。
 * 有 digest 就转成下载器认的 SRI 形态 `sha256-<64 hex>` 并强制校验；没有 digest 的旧资产
 * 只能返回 null，由调用方决定「显式接受未校验」还是拒绝。
 * @returns {{integrity: string, size?: number}|null}
 */
function assetExpectOf(asset) {
	const digest = typeof asset?.digest === "string" ? asset.digest : "";
	const match = /^sha256:([0-9a-f]{64})$/i.exec(digest);
	if (match === null) return null;
	const expected = { integrity: `sha256-${match[1].toLowerCase()}` };
	if (Number.isInteger(asset?.size) && asset.size > 0) expected.size = asset.size;
	return expected;
}

/** GitHub tag → commit SHA 缓存（10 分钟）。只缓存成功结果：API 抖动/限流不写负缓存，下次还能重试。 */
const TAG_SHA_CACHE = new Map();
const TAG_SHA_TTL_MS = 10 * 60 * 1000;

/**
 * 把 `v<version>` tag 解析成 commit SHA（annotated tag 会再解引用一层）。
 * 失败返回 null —— 调用方负责决定降级文案（codeload 兜底本来就是「无法校验」档）。
 * 审查建议（1.0.2 S4）：codeload 不能再直接用可移动的 `refs/tags/...`。
 */
async function resolveGithubTagSha(repo, version) {
	const key = `${repo}\0v${version}`;
	const cached = TAG_SHA_CACHE.get(key);
	if (cached !== void 0 && Date.now() - cached.at < TAG_SHA_TTL_MS) return cached.sha;
	const headers = { "user-agent": "dsh-drydock", accept: "application/vnd.github+json" };
	let sha = null;
	for (const ref of [`tags/v${version}`, `tags/${version}`]) {
		try {
			const response = await fetch(`https://api.github.com/repos/${repo}/git/ref/${ref}`, {
				signal: AbortSignal.timeout(6000), headers
			});
			if (!response.ok) continue;
			const object = readGitRefObject(await response.json());
			if (object === null) continue;
			sha = object.sha;
			if (object.annotated) {
				const tagResponse = await fetch(`https://api.github.com/repos/${repo}/git/tags/${object.sha}`, {
					signal: AbortSignal.timeout(6000), headers
				});
				if (tagResponse.ok) {
					const target = readAnnotatedTagTarget(await tagResponse.json());
					if (target !== null) sha = target.sha;
				}
			}
			break;
		} catch {
			// 网络异常/限流：换下一个 ref 形态再试一次；都失败就 null（由调用方写清降级原因）
		}
	}
	if (sha !== null) TAG_SHA_CACHE.set(key, { at: Date.now(), sha });
	return sha;
}

/**
 * 解析 github 源的下载目标：release 资产 .tgz -> .torrent -> release 说明里的 magnet -> codeload 兜底。
 * magnet / .torrent 交给通用下载器走 P2P（webtorrent 或本机 aria2c）。
 * 只有 registry 源不是走这里（registry 直接用 pnpm add <pkg>@<version> --registry <url>）。
 *
 * 1.1.0 起返回 `{url, expect, allowUnverified, note}` 而不是裸字符串 —— 下载器
 * （lib/downloader.js）默认对「明文 http / 无从校验 / 摘要不符」一律拒绝（fail-closed），
 * 这里负责把**能校验的就校验**：
 *   · release 资产带 digest → 强制校验（expect 非空）
 *   · 资产无 digest / .torrent / magnet / codeload 兜底 → 无法校验，显式 allowUnverified
 *     并在 note 里写清原因（UI 展示，用户能看到这次下载没做完整性校验）
 *
 * 已知残余风险（评估见交付说明）：codeload 兜底用的是 movable tag
 * `refs/tags/v<version>`，tag 可被重打/移动；更稳的做法是先经 GitHub API 把
 * release.tag_name 解析成 commit SHA，再取 `codeload.../tar.gz/<sha>`。
 * @param source - 更新源（目前只有 github 会走这里）。
 * @param best - 聚合出的最新版本（带 repo / version）。
 * @param options.allowUnverifiedFallback - 配置 `security.unverifiedDownloads === "allow"` 时为 true。
 *   仅在**拿不到摘要**时起作用：false（默认）→ 下载器会 fail-closed 拒绝，并提示怎么开；
 *   true → 放行但 note 明确标注未校验。**摘要存在时永远强制校验，这个参数无效。**
 * @returns {Promise<{url: string, expect?: object, allowUnverified?: boolean, note?: string}|null>}
 */
async function resolveSourceDownloadUrl(source, best, { allowUnverifiedFallback = false } = {}) {
	if (source.type !== "github") return null;
	const repo = githubRepoOf(source.url) ?? best.repo;
	if (repo === null) return null;
	/**
	 * 拿不到摘要时的统一出口（C-01）：默认 deny 时**不返回可下载 URL**（url: null），
	 * 调用方据此不入 pendingDownloads、不给前端下载链接；只有配置显式 allow 才带 URL。
	 */
	const unverifiable = (url, why) => ({
		url: allowUnverifiedFallback ? url : null,
		blocked: !allowUnverifiedFallback,
		allowUnverified: allowUnverifiedFallback,
		note: allowUnverifiedFallback
			? `${why}，本次下载未做完整性校验（安全策略已设为 allow）。`
			: `${why}，按默认安全策略已拒绝下载。如确需继续，请在 profile 的 cordis.patch.yml 里为 dsh-drydock 设置 security.unverifiedDownloads: allow。`
	});
	const release = await fetchGitHubRelease(repo);
	if (release !== null) {
		const tgz = (release.assets ?? []).find((a) => /\.(tgz|tar\.gz)$/i.test(a.name ?? ""));
		if (tgz?.browser_download_url) {
			const expect = assetExpectOf(tgz);
			return expect !== null ? { url: tgz.browser_download_url, expect } : unverifiable(tgz.browser_download_url, "该 release 资产没有摘要（digest）");
		}
		const torrent = (release.assets ?? []).find((a) => /\.torrent$/i.test(a.name ?? ""));
		if (torrent?.browser_download_url) return unverifiable(torrent.browser_download_url, "该源只提供 .torrent，P2P 内容无法校验完整性");
		const magnet = /(magnet:\?[^\s"'<>]+)/.exec(release.body ?? "");
		if (magnet) return unverifiable(magnet[1], "该源只提供磁力链接，P2P 内容无法校验完整性");
	}
	const [owner, repoName] = repo.split("/");
	// 审查建议（S4）：先经 GitHub API 把 tag 解析成 commit SHA，再取 codeload；拿不到 SHA 时
	// 才退回可移动 tag，并在 note 里明确说"这次归档用的是可移动引用"。
	const sha = await resolveGithubTagSha(repo, best.version);
	const archiveUrl = codeloadArchiveUrl(owner, repoName, { sha, version: best.version });
	if (archiveUrl === null) return null;
	return unverifiable(
		archiveUrl,
		sha === null
			? "该仓库没有可校验的 release 资产，且 GitHub API 暂时解析不到 commit SHA，回退到可移动 tag 的源码归档（tag 可被重打）"
			: "该仓库没有可校验的 release 资产，回退到源码归档（已固定 commit SHA）"
	);
}

/**
 * GitHub Releases 源：仓库根 package.json 的 name 必须等于被检查的包名；
 * 最新版本取 releases/latest 的 tag_name（去 v 前缀）。未认证 API 限流 60 次/小时，
 * 失败返回 null（不影响其它源）。
 */
async function fetchLatestGithubVersion(packageName, repoUrl, source, options) {
	const match = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)/.exec(repoUrl);
	if (match === null) return { version: null, reason: REASON.NOT_FOUND };
	const owner = match[1];
	const repo = match[2];
	const key = `${repoUrl}\0${packageName}`;
	if (options?.force !== true) {
		const cached = VERSION_CACHE.get(key);
		if (cached !== void 0 && Date.now() - cached.at < VERSION_TTL_MS) return { version: cached.latest, reason: cached.latest === null ? REASON.NOT_FOUND : REASON.OK };
		const failure = VERSION_FAILURE_CACHE.get(key);
		if (failure !== void 0 && Date.now() - failure.at < NEGATIVE_TTL_MS) return { version: null, reason: failure.reason };
	} else {
		VERSION_FAILURE_CACHE.delete(key);
	}
	// C-02/C-09：默认按「确定没有这个包」处理，只有非 2xx 的 5xx 与异常才升级为不确定的网络类原因。
	let latest = null;
	let reason = REASON.NOT_FOUND;
	try {
		const manifestSignal = budgetSignal(8000, options);
		if (manifestSignal === null) return { version: null, reason: REASON.TIMEOUT };
		const manifestResponse = await fetch(`https://raw.githubusercontent.com/${owner}/${repo}/HEAD/package.json`, {
			signal: manifestSignal,
			headers: { "user-agent": "dsh-drydock" }
		});
		if (manifestResponse.status >= 500) {
			reason = REASON.NETWORK;
		} else if (manifestResponse.ok) {
			const manifest = await manifestResponse.json();
			if (manifest?.name === packageName) {
				const releaseSignal = budgetSignal(8000, options);
				if (releaseSignal === null) return { version: null, reason: REASON.TIMEOUT };
				const releaseResponse = await fetch(`https://api.github.com/repos/${owner}/${repo}/releases/latest`, {
					signal: releaseSignal,
					headers: { "user-agent": "dsh-drydock", accept: "application/vnd.github+json" }
				});
				if (releaseResponse.ok) {
					const release = await releaseResponse.json();
					if (typeof release?.tag_name === "string") {
						latest = release.tag_name.replace(/^v/, "");
						reason = REASON.OK;
					}
				} else if (releaseResponse.status === 403 || releaseResponse.status === 429) {
					markCooldown(source, releaseResponse.status);
					reason = REASON.BACKOFF;
				} else if (releaseResponse.status >= 500) {
					reason = REASON.NETWORK;
				}
				// 404：该仓库没有 release —— 确定性「无更新」，保持 NOT_FOUND
			}
			// manifest.name 不匹配：确定性「不是这个包」
		}
		// 其它 4xx（含 raw 404）：确定性「该仓库没有此包」
	} catch (error) {
		reason = classifyFetchError(error);
	}
	if (reason === REASON.OK || reason === REASON.NOT_FOUND) {
		VERSION_CACHE.set(key, { at: Date.now(), latest });
		VERSION_FAILURE_CACHE.delete(key);
		if (reason === REASON.OK) markSourceSuccess(source, options);
	} else {
		VERSION_FAILURE_CACHE.set(key, { at: Date.now(), reason });
		if (NETWORK_REASONS.has(reason)) markSourceFailure(source, options);
	}
	return { version: latest, reason };
}

/**
 * 在所有启用的源中取**可信**的最高版本及其来源（并行查询；并列时随机，源权重一致）。
 *
 * 安全修复（CWE-494）——**权威层由服务端判定**：1.0.2 按 `type==="registry"` 分级，
 * 但 `normalizeSourceType` 把任何非 github 源都归一成 registry，等于"加一个源就进权威层"。
 * 1.0.3 起由 lib/index.js 的服务端白名单/显式 authoritative 决定 `authoritative`，
 * 这里只负责把它传给 aggregateLatest：
 *  · 有权威源给出确定版本 → 其它源（哪怕版本号更高）一律不参与，sourceTrust="authoritative"；
 *  · 权威源都没给出版本 → 才允许兜底，并标 degraded=true 供 UI 提示「版本来自非权威源」。
 */
async function fetchLatestAcross(packageName, sources, options) {
	const enabled = (sources ?? []).filter((source) => source?.enabled === true);
	if (enabled.length === 0) return { version: null, sourceName: null, repo: null, sourceTrust: null, degraded: false, reason: REASON.NO_SOURCE };
	const results = await Promise.allSettled(
		enabled.map((source) => fetchLatestVersion(packageName, source, options))
	);
	const entries = results.map((result, index) => {
		const value = result.status === "fulfilled" ? result.value : null;
		return {
			version: value?.version ?? null,
			sourceName: enabled[index].name,
			sourceUrl: enabled[index].url ?? null,
			repo: value?.repo ?? null,
			official: enabled[index].official === true,
			// 信任分级依据（1.0.3）：只认服务端判定的 authoritative。旧夹具/旧调用没带该字段时
			// 保留 undefined，让 aggregateLatest 退化为 type==="registry" 的兼容语义。
			...(typeof enabled[index].authoritative === "boolean" ? { authoritative: enabled[index].authoritative } : {}),
			// type 仍随结果带出：调用方按它决定安装路径（registry→pnpm / github→下载器）
			type: normalizeSourceType(enabled[index].type),
			// rejected（理论上不会发生）也归为不确定的网络类：绝不冒充「无更新」
			reason: value?.reason ?? REASON.NETWORK
		};
	});
	const best = aggregateLatest(entries);
	if (best.version !== null) return { ...best, reason: REASON.OK };
	// C-09：没有任何源给出确定版本时，把「最可行动」的原因聚合出去（网络类优先于 404）
	const reasons = entries.map((entry) => entry.reason);
	const reason = reasons.includes(REASON.TIMEOUT) ? REASON.TIMEOUT
		: reasons.includes(REASON.NETWORK) ? REASON.NETWORK
			: reasons.includes(REASON.NOT_FOUND) ? REASON.NOT_FOUND
				: reasons.includes(REASON.BACKOFF) ? REASON.BACKOFF
					: REASON.NO_SOURCE;
	return { ...best, reason };
}

/** 刷新一个包的最新版本聚合缓存。 */
async function refreshLatest(packageName, sources, options) {
	const best = await fetchLatestAcross(packageName, sources, options);
	LATEST_CACHE.set(packageName, { ...best, at: Date.now() });
	return best;
}
//#endregion

//#region 包的 package.json 解析（G1 兼容层：Node 18/20 也能加载）
/**
 * G1（0.9.1 已发布缺陷）修复说明 —— 为什么这里不是一行命名导入：
 *
 * `findPackageJSON` 是 **Node 22.14+** 才有的 `node:module` 导出。在更旧的 Node 上，
 * 「命名导入一个不存在的导出」会在**链接期**直接抛
 * `SyntaxError: The requested module 'node:module' does not provide an export named 'findPackageJSON'`，
 * 模块体一行都不会执行 —— 结果是 Node 18/20 用户的插件**整体加载失败**（而 package.json 当时
 * 已声明 engines.node >=18）。因此本文件：
 *   1) 顶层只用**命名空间导入**（`import * as nodeModule from "node:module"`）——旧版本上安全，
 *      缺导出只会让属性为 undefined，不会崩；
 *   2) 运行时特性检测：新版本优先用官方 `findPackageJSON`（Node ≥22.14 行为完全不变）；
 *   3) 旧版本走本文件的回退实现（见 `findPackageJSONFallback`）。
 *
 * 最低 Node 版本依据（engines.node = ">=18.0.0"，见 package.json）：
 * 本文件与回退路径只使用 Node ≤18 就存在的 API —— `createRequire`（12.2+）、`node:path`/`node:fs`、
 * 可选链与 `??`（14+）、`Array.prototype.at`（16.6+）、`crypto.randomUUID`（14.17+）、
 * `AbortSignal.timeout`（17.3+）、全局 `fetch`（18.0+，本文件仅用于联网更新源）。全包扫描未发现
 * `import.meta.dirname` / `toSorted` / `Object.groupBy` 等更高版本 API。
 */
/** 把 file: URL（或普通路径）统一成文件系统路径，用于 createRequire 的 base。 */
function basePathOf(baseUrl) {
	const text = typeof baseUrl === "string" ? baseUrl : baseUrl instanceof URL ? baseUrl.href : "";
	if (text === "") return process.cwd();
	if (text.startsWith("file:")) {
		try {
			return fileURLToPath(text);
		} catch {
			return process.cwd();
		}
	}
	return text;
}

/** 从某个目录出发逐级向上找 `name === spec` 的 package.json（最多 8 级，找不到返回 undefined）。 */
function packageJsonUpFrom(startPath, spec) {
	let current = startPath;
	for (let depth = 0; depth < 8; depth += 1) {
		const candidate = join(current, "package.json");
		if (existsSync(candidate)) {
			try {
				if (JSON.parse(readFileSync(candidate, "utf8"))?.name === spec) return candidate;
			} catch { /* 读不动/不是 JSON → 继续向上 */ }
		}
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return void 0;
}

/**
 * Node <22.14 的回退实现：语义对齐 `findPackageJSON(spec, base)` —— 返回 package.json 的绝对路径。
 * 差异（按验收要求）：解析失败**返回 undefined 而不抛异常**（官方实现在找不到时抛 ERR_MODULE_NOT_FOUND，
 * 调用点 `packageInfoOf` 对两种情况都容错）。
 *
 * 覆盖三种真实布局/边界：
 *   ① 常见情况：`require.resolve("<spec>/package.json")` 直接命中（包在 exports 里放出了 ./package.json）；
 *   ② `exports` **没有**导出 `./package.json`（现代包很常见）：先 `resolve("<spec>")` 拿到入口，
 *      再从入口（文件取 dirname / 目录取自身）**逐级向上**找 `name` 匹配的 package.json；
 *   ③ pnpm 隔离布局 / 解析不到时：手工沿 node_modules 链向上找
 *      `<dir>/node_modules/<spec>/package.json`，并兜底扫描
 *      `<dir>/node_modules/.pnpm/<任何>/node_modules/<spec>/package.json`（符号链接断了也能命中）。
 * 作用域包名（`@scope/name`）在 ①②③ 里都按路径段处理，无需特殊分支；Windows 路径分隔符由 path 处理。
 */
function findPackageJSONFallback(spec, baseUrl) {
	if (typeof spec !== "string" || spec === "") return void 0;
	const basePath = basePathOf(baseUrl);
	let resolver = null;
	try {
		resolver = nodeModule.createRequire(join(basePath, "noop.js"));
	} catch {
		resolver = null;
	}
	if (resolver !== null) {
		// ① <spec>/package.json
		try {
			const resolved = resolver.resolve(`${spec}/package.json`);
			if (typeof resolved === "string" && existsSync(resolved)) return resolved;
		} catch { /* exports 未导出 ./package.json → ② */ }
		// ② 解析包入口 → 向上找 package.json
		try {
			const entry = resolver.resolve(spec);
			if (typeof entry === "string") {
				// 入口既可能是文件（dist/index.cjs），也可能是目录（main: "lib"）
				const start = existsSync(join(entry, "package.json")) ? entry : dirname(entry);
				const found = packageJsonUpFrom(start, spec);
				if (found !== void 0) return found;
			}
		} catch { /* 从该 base 解析不到（pnpm 严格布局/未安装）→ ③ */ }
	}
	// ③ 手工沿 node_modules 链向上找（含 pnpm 隔离布局）
	let dir = basePath;
	for (let depth = 0; depth < 12; depth += 1) {
		const direct = join(dir, "node_modules", spec, "package.json");
		if (existsSync(direct)) return direct;
		const pnpmRoot = join(dir, "node_modules", ".pnpm");
		if (existsSync(pnpmRoot)) {
			try {
				for (const entryName of readdirSync(pnpmRoot)) {
					const candidate = join(pnpmRoot, entryName, "node_modules", spec, "package.json");
					if (existsSync(candidate)) return candidate;
				}
			} catch { /* 读不了就跳过 */ }
		}
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return void 0;
}

/**
 * 组装解析器（可注入：测试用它喂「没有 findPackageJSON 的模块命名空间」以证伪回退路径）。
 * 返回 `{ mode, stats, resolve }`：mode = "findPackageJSON"（Node ≥22.14）/ "fallback"（旧版本）。
 */
function makePackageJsonResolver(moduleNamespace) {
	const official = moduleNamespace === null || moduleNamespace === void 0 ? void 0 : moduleNamespace.findPackageJSON;
	const useOfficial = typeof official === "function";
	const stats = { official: 0, fallback: 0 };
	return {
		mode: useOfficial ? "findPackageJSON" : "fallback",
		stats,
		resolve(spec, baseUrl) {
			if (useOfficial) {
				stats.official += 1;
				return official(spec, baseUrl);
			}
			stats.fallback += 1;
			return findPackageJSONFallback(spec, baseUrl);
		}
	};
}

/** 生产解析器：按当前 Node 的能力自动选择官方实现或回退（Node 24 上仍走官方路径）。 */
const PACKAGE_JSON_RESOLVER = makePackageJsonResolver(nodeModule);

/** 解析 <spec> 的 package.json 绝对路径（找不到返回 undefined）。 */
function findPackageJsonPath(spec, baseUrl) {
	return PACKAGE_JSON_RESOLVER.resolve(spec, baseUrl);
}
//#endregion

//#region 包信息解析（缓存）与 profile 依赖
const PACKAGE_CACHE = new Map();

function packageInfoOf(moduleName, baseUrl) {
	const key = `${baseUrl}\0${moduleName}`;
	const cached = PACKAGE_CACHE.get(key);
	if (cached !== void 0) return cached;
	let info = { installedVersion: null, isNpmPackage: false, repository: null };
	try {
		const manifestPath = findPackageJsonPath(moduleName, baseUrl);
		if (manifestPath !== void 0) {
			try {
				const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
				if (manifest.name === moduleName) {
					info = {
						installedVersion: typeof manifest.version === "string" ? manifest.version : null,
						isNpmPackage: true,
						repository: typeof manifest.repository?.url === "string" ? manifest.repository.url : null
					};
				}
			} catch {}
		}
	} catch {
		info = { installedVersion: null, isNpmPackage: false, repository: null };
	}
	PACKAGE_CACHE.set(key, info);
	return info;
}

function readProfileDeps(location) {
	try {
		const manifest = JSON.parse(readFileSync(join(location.directory, "package.json"), "utf8"));
		return manifest?.dependencies ?? {};
	} catch {
		return {};
	}
}

/**
 * P-02：简介探测的**结果级**缓存（含 null 负结果）。
 *
 * 为什么需要它：`lib/readme-intro.js` 的缓存键是 `文件@mtime`，只省掉「读文件 + 解析」，
 * 每次调用仍然照做全部 existsSync/statSync —— 实测 199 条目的一次 hot `snapshot()`
 * 仍有 **812 existsSync + 204 statSync = 1,016 次探测**（裸重放 12.95 ms ≈ hot 的 60.8%）。
 * 这里按「包名 + roots 指纹」缓存最终简介文本：
 *   - 命中即零探测（hot snapshot 探测次数 → 0）；
 *   - 同一份快照内也有收益：201 条目只对应 117 个不同包（省掉 ~42% 重复探测）；
 *   - TTL 5 分钟 + 任何会改变包集合/内容的操作（安装/更新/卸载/体检清缓存）都显式 clear()，
 *     所以输出语义与修复前一致（新装的包/改过的 README 最迟 5 分钟后、或操作后立即被重新探测）。
 */
const README_INTRO_CACHE = new Map();
const README_INTRO_TTL_MS = 5 * 60 * 1000;
const README_INTRO_STATS = { calls: 0, hits: 0 };

function readmeIntroInfoCached(packageName, roots) {
	const rootsKey = (roots ?? []).join("\u0000");
	const cached = README_INTRO_CACHE.get(packageName);
	const now = Date.now();
	if (cached !== void 0 && cached.rootsKey === rootsKey && now - cached.at < README_INTRO_TTL_MS) {
		README_INTRO_STATS.hits += 1;
		return cached.info;
	}
	README_INTRO_STATS.calls += 1;
	const info = readmeIntroInfo(packageName, roots);
	README_INTRO_CACHE.set(packageName, { at: now, rootsKey, info });
	return info;
}

/** 清空简介缓存（包集合/内容变化后调用，语义与 PACKAGE_CACHE 一致）。 */
function clearReadmeIntroCache() {
	README_INTRO_CACHE.clear();
}

/**
 * 检查一个 bundle 是否可解析且声明 dsh.bundle（boot 的 loadProfile 会因
 * 不可解析的 bundle 直接失败 —— 启动前自检与自动救援依赖此判定）。
 */
function resolveBundleExportsPatch(bundle, baseUrl, profileDir) {
	const rel = bundle.startsWith("@") ? bundle.split("/").slice(0, 2).join("/") : bundle.split("/")[0];
	const candidates = [];
	if (profileDir) candidates.push(join(profileDir, "node_modules", rel));
	try {
		const home = resolveDshHome();
		candidates.push(join(home, "profiles", "node_modules", rel));
	} catch { /* ignore */ }
	// npm 全局根（跨平台：Windows APPDATA\npm / Linux·macOS npm root -g + 常见路径）
	for (const npmRoot of npmGlobalRoots()) {
		candidates.push(join(npmRoot, rel));
		candidates.push(join(npmRoot, "@deepseek-ai", "dsh", "node_modules", rel));
	}
	for (const dir of candidates) {
		try {
			const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
			if (isResolvableBundleManifest(manifest, bundle)) return true;
		} catch { /* continue */ }
	}
	// 桌面宿主 resources（loose / app.asar）追加在原有候选之后；无 resources 时行为原样。
	// 与 lib/preflight.mjs 共用同一扫描实现（readArchiveEntry / defaultResourcesDirs），避免两份判定漂移。
	return resolveBundleFromDesktop(bundle);
}
//#endregion

//#region 用户安装 bundle 的行归属（1.3.2 mod 卡片：按 bundle 聚合，而不是按 packageName 猜）
/**
 * 缓存键 = profile 目录；signature 含用户 bundle 列表、依赖 spec、各 bundle package.json 的 mtime+size，
 * 以及它声明的每个 patch 文件的 mtime+size（缺失也记入）。
 * 安装/更新/卸载会改依赖清单或包清单；原地改 patch 也会改 patch 的 stat → 自动失效，无需手工 clear。
 */
const BUNDLE_OWNER_CACHE = new Map();

/** 定位已安装 bundle 的目录（profile 本地 → profiles 共享 → npm 全局 → 全局 dsh 的嵌套 node_modules）。 */
function findUserBundleDirectory(bundle, profileDir) {
	const candidates = [];
	if (profileDir) candidates.push(join(profileDir, "node_modules", bundle));
	try {
		const home = resolveDshHome();
		candidates.push(join(home, "profiles", "node_modules", bundle));
	} catch { /* ignore */ }
	for (const npmRoot of npmGlobalRoots()) {
		candidates.push(join(npmRoot, bundle));
		candidates.push(join(npmRoot, "@deepseek-ai", "dsh", "node_modules", bundle));
	}
	for (const dir of candidates) {
		try {
			const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
			if (manifest?.name === bundle) return dir;
		} catch { /* continue */ }
	}
	return null;
}

/**
 * 只扫描用户安装（在 profile dependencies 里）且已声明的 bundle；core / builtin 不参与。
 * 读到的行是 { id, name, bundleName }；任何一步失败只让该 bundle 退回无归属，不影响快照。
 */
function readUserBundleOwnerRows(manifest, profileDir) {
	const deps = manifest?.dependencies ?? {};
	const declared = Array.isArray(manifest?.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : [];
	const userBundles = [...new Set(declared)].filter((bundle) =>
		typeof bundle === "string" && bundle.trim() !== "" && Object.prototype.hasOwnProperty.call(deps, bundle));
	const located = [];
	const signatureParts = [];
	for (const bundle of userBundles) {
		const dir = findUserBundleDirectory(bundle, profileDir);
		if (dir === null) {
			signatureParts.push(`${bundle}|missing`);
			continue;
		}
		let stamp = "";
		let bundleManifest = null;
		try {
			const stat = statSync(join(dir, "package.json"));
			stamp = `${stat.mtimeMs}:${stat.size}`;
			bundleManifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
		} catch { /* ignore */ }
		// patch 文件本身的 stat 也要进签名：只改 cordis.patch.yml（package.json 不变）时旧缓存会给出过期归属。
		const patchStamp = bundlePatchPaths(bundleManifest ?? {}).map((rel) => {
			const file = resolveBundlePatchFile(dir, rel);
			if (file === null) return `${rel}:invalid`;
			try {
				const stat = statSync(file);
				return `${rel}:${stat.mtimeMs}:${stat.size}`;
			} catch {
				return `${rel}:missing`;
			}
		}).join(",");
		located.push({ bundle, dir });
		signatureParts.push(`${bundle}|${String(deps[bundle])}|${dir}|${stamp}|${patchStamp}`);
	}
	const signature = signatureParts.join("\n");
	const cached = BUNDLE_OWNER_CACHE.get(profileDir);
	if (cached !== undefined && cached.signature === signature) return cached.rows;
	const rows = [];
	for (const { bundle, dir } of located) rows.push(...bundleOwnerRowsFromDirectory(bundle, dir));
	BUNDLE_OWNER_CACHE.set(profileDir, { signature, rows });
	return rows;
}
//#endregion
//#region 依赖关系感知（卸载影响预览：谁依赖目标包；反向依赖图缓存 30s）
const DEPENDENCY_CACHE = { at: 0, data: null };
const DEPENDENCY_TTL_MS = 30 * 1000;

/**
 * 读取 profile node_modules 中某包声明的依赖。
 * `recommendedDeps` = 包自有的可选推荐依赖（写在 `dsh.recommendedDeps` 里，P1-4 体检用）。
 */
function declaredDepsOf(packageName, profileDir) {
	const manifestPath = join(profileDir, "node_modules", packageName, "package.json");
	try {
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
		const table = (field) => (typeof manifest?.[field] === "object" && manifest[field] !== null ? manifest[field] : {});
		const recommended = typeof manifest?.dsh?.recommendedDeps === "object" && manifest.dsh.recommendedDeps !== null ? manifest.dsh.recommendedDeps : {};
		return {
			dependencies: table("dependencies"),
			peerDependencies: table("peerDependencies"),
			optionalDependencies: table("optionalDependencies"),
			recommendedDeps: recommended
		};
	} catch {
		return { dependencies: {}, peerDependencies: {}, optionalDependencies: {}, recommendedDeps: {} };
	}
}

/** 反向依赖图：依赖名 -> 安装包中声明依赖它的包（含声明来源与版本范围）。缓存 30s。 */
function reverseDependencyMap(location) {
	const now = Date.now();
	if (DEPENDENCY_CACHE.data !== null && now - DEPENDENCY_CACHE.at < DEPENDENCY_TTL_MS) return DEPENDENCY_CACHE.data;
	const map = new Map();
	const root = join(location.directory, "node_modules");
	let names = [];
	try {
		names = readdirSync(root, { withFileTypes: true })
			.filter((d) => !d.name.startsWith(".") && (d.isDirectory() || d.isSymbolicLink()))
			.map((d) => d.name.startsWith("@")
				? readdirSync(join(root, d.name), { withFileTypes: true }).filter((x) => x.isDirectory() || x.isSymbolicLink()).map((x) => `${d.name}/${x.name}`)
				: d.name)
			.flat();
	} catch { /* node_modules 缺失 -> 空图 */ }
	for (const name of names) {
		const deps = declaredDepsOf(name, location.directory);
		// dsh.recommendedDeps 也进图（P1-4 体检要看得见），但调用方按 type 过滤 ——
		// 现有的 `dependents` 输出仍只含 dependencies/peerDependencies/optionalDependencies。
		for (const [type, table] of [["dependencies", deps.dependencies], ["peerDependencies", deps.peerDependencies], ["optionalDependencies", deps.optionalDependencies], ["dsh.recommendedDeps", deps.recommendedDeps]]) {
			for (const dep of Object.keys(table)) {
				let list = map.get(dep);
				if (list === void 0) { list = []; map.set(dep, list); }
				list.push({ packageName: name, type, spec: table[dep] });
			}
		}
	}
	DEPENDENCY_CACHE.at = now;
	DEPENDENCY_CACHE.data = map;
	return map;
}

//#region P1-4 体检：service / 端口声明归一化（只读）
/** 声明字段名：`dsh.services` / `dsh.service` / `dsh.provides` / `dsh.provide`（以及 loader 配置里的同名键）。 */
const DECLARATION_SERVICE_KEYS = ["services", "service", "provides", "provide"];
/** 端口字段名：`dsh.ports` / `dsh.port`。 */
const DECLARATION_PORT_KEYS = ["ports", "port"];

/** 归一化 service 名：字符串 / 字符串数组 / `{name|service|provide|id}` 对象数组 → 去重字符串数组。 */
function stringValues(value) {
	const out = [];
	const visit = (item) => {
		if (typeof item === "string") {
			if (item.trim() !== "") out.push(item.trim());
		} else if (Array.isArray(item)) {
			for (const nested of item) visit(nested);
		} else if (item !== null && typeof item === "object") {
			for (const key of ["name", "service", "provide", "id"]) visit(item[key]);
		}
	};
	visit(value);
	return out;
}

/** 归一化端口：数字 / 纯数字字符串 / 数组 / `{port}` 对象 → 去重数字数组（1–65535）。 */
function numberValues(value) {
	const out = [];
	const visit = (item) => {
		if (typeof item === "number") {
			if (Number.isInteger(item) && item > 0 && item < 65536) out.push(item);
		} else if (typeof item === "string") {
			const text = item.trim();
			if (/^\d+$/.test(text)) {
				const port = Number(text);
				if (port > 0 && port < 65536) out.push(port);
			}
		} else if (Array.isArray(item)) {
			for (const nested of item) visit(nested);
		} else if (item !== null && typeof item === "object") {
			for (const key of ["port", "ports"]) visit(item[key]);
		}
	};
	visit(value);
	return out;
}

/** 从一份元数据对象（`package.json.dsh` / `.cordis` / loader 条目配置）收集 service 与端口声明。 */
function collectDeclarations(source, services, ports) {
	if (source === null || typeof source !== "object") return;
	for (const key of DECLARATION_SERVICE_KEYS) {
		for (const name of stringValues(source[key])) services.add(name);
		// 结构化写法 `services: [{ name: "x", port: 3081 }]`：端口也一并收集
		for (const port of numberValues(source[key])) ports.add(port);
	}
	for (const key of DECLARATION_PORT_KEYS) {
		for (const port of numberValues(source[key])) ports.add(port);
	}
}

/** 汇总一个包的 service / 端口声明（package.json 元数据 + 其 loader 条目配置）。 */
function pluginDeclarations(manifest, configs) {
	const services = new Set();
	const ports = new Set();
	collectDeclarations(manifest?.dsh, services, ports);
	collectDeclarations(manifest?.cordis, services, ports);
	for (const config of configs ?? []) collectDeclarations(config, services, ports);
	return { services: [...services], ports: [...ports] };
}
//#endregion

/** 由模块名推导包级根名（用于分组/去重）。 */
function packageRoot(moduleName) {
	if (moduleName.startsWith("cordis:")) return moduleName;
	const parts = moduleName.split("/");
	if (moduleName.startsWith("@")) return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : moduleName;
	return parts[0] ?? moduleName;
}

/** 推导未覆盖时的来源标签：builtin=随 dsh 提供 / local=本地包 / github=仓库声明 GitHub / npm=默认 registry。 */
function deriveSourceOf(spec, repository) {
	if (spec === void 0) return "builtin";
	if (/^(file:|link:|workspace:)/.test(spec)) return "local";
	if (typeof repository === "string" && /github\.com/.test(repository)) return "github";
	return "npm";
}
//#endregion

//#region pnpm 更新执行（异步 spawn，串行调用，5 分钟超时）
/**
 * cmd.exe 单参数引用（H5 修复）。
 * Windows 上 pnpm 是 `pnpm.cmd`，而 Node 24 下 `spawn("pnpm.cmd", …, {shell:false})` 直接 EINVAL，
 * 因此走 `cmd.exe /d /s /c` 并自己引用每个参数：不再把参数裸拼接给 shell，
 * 文件名/路径里的空格不会再被拆成多个参数（历史行为会退化成从 registry 解析同名包）。
 * `%` 在 cmd 中即使位于引号内也会被变量展开、`"` 无法安全表达 —— 一律拒绝而不是静默改写。
 */
function quoteCmdArg(value) {
	const text = String(value);
	if (text === "") return '""';
	if (/[\r\n]/.test(text)) throw new Error(`pnpm 参数包含换行，拒绝传给 cmd.exe: ${JSON.stringify(text)}`);
	if (text.includes("%")) throw new Error(`pnpm 参数包含 cmd.exe 会展开的 "%"，拒绝执行（请先把文件复制到不含 % 的路径）: ${text}`);
	if (text.includes('"')) throw new Error(`pnpm 参数包含双引号，拒绝传给 cmd.exe: ${JSON.stringify(text)}`);
	return /[\s&|<>^()]/.test(text) ? `"${text}"` : text;
}

/** pnpm 调用形态（H5）：win32 = cmd.exe /d /s /c + 显式引用参数；其它平台直接按 execFile 语义。 */
function pnpmSpawnSpec(args) {
	const list = (args ?? []).map((arg) => String(arg));
	if (process.platform !== "win32") return { command: "pnpm", args: list, shell: false, printable: ["pnpm", ...list].join(" ") };
	const comspec = process.env.ComSpec ?? process.env.COMSPEC ?? "cmd.exe";
	const line = ["pnpm", ...list.map(quoteCmdArg)].join(" ");
	return { command: comspec, args: ["/d", "/s", "/c", line], shell: false, printable: `cmd.exe /d /s /c ${line}` };
}

/**
 * 执行一次 pnpm。`capture=true` 时用管道捕获 stdout/stderr（错误摘要可读）；
 * `capture=false` 时用 `stdio: "ignore"`（受限环境/沙箱禁止管道时使用，只能看退出码）。
 * 返回 `{ status, error, spawnFailed }`，`spawnFailed=true` 表示进程**从未启动**（重试无副作用）。
 *
 * 关于 `spawnFailed` 判定（见 spawnPnpm 的降级说明）：
 * 只有「spawn 阶段就失败」才算 spawnFailed —— 同步抛出，或 `error` 事件在 `spawn` 事件之前到达
 * （用 `started` 标记判定）。进程一旦真的起来过，`spawnFailed` 恒为 false，绝不会走重试路径。
 */
function spawnPnpmOnce(args, cwd, capture) {
	return new Promise((resolve) => {
		let stdout = "";
		let stderr = "";
		let settled = false;
		let started = false;
		const done = (result) => {
			if (settled) return;
			settled = true;
			resolve(result);
		};
		let child;
		let printable = "pnpm";
		try {
			const spec = pnpmSpawnSpec(args);
			printable = spec.printable;
			child = spawn(spec.command, spec.args, {
				cwd,
				shell: spec.shell,
				windowsHide: true,
				stdio: capture ? ["ignore", "pipe", "pipe"] : "ignore",
				env: { ...process.env, NO_COLOR: "1" }
			});
		} catch (error) {
			done({ status: -1, error: error instanceof Error ? error.message : String(error), spawnFailed: true, printable });
			return;
		}
		const timer = setTimeout(() => {
			try { child.kill(); } catch { /* ignore */ }
			done({ status: -1, error: `pnpm 超时（5 分钟）: ${printable}`, spawnFailed: false, printable });
		}, 5 * 60 * 1000);
		child.on("spawn", () => {
			started = true;
		});
		child.stdout?.on("data", (d) => {
			stdout = (stdout + String(d)).slice(-4000);
		});
		child.stderr?.on("data", (d) => {
			stderr = (stderr + String(d)).slice(-4000);
		});
		child.on("error", (error) => {
			clearTimeout(timer);
			done({ status: -1, error: `${error instanceof Error ? error.message : String(error)}（${printable}）`, spawnFailed: !started, printable });
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			const tail = (stdout + "\n" + stderr).trim().split("\n").slice(-8).join("\n");
			done({ status: code ?? -1, error: code === 0 ? null : tail || `pnpm 退出码 ${code}`, spawnFailed: false, printable });
		});
	});
}

/**
 * pnpm 调用（异步 spawn，串行调用，5 分钟超时）。
 *
 * 受限环境下的退化执行（2026-09-30 实测）：
 *  · 背景：DSH 文件沙箱禁止子进程使用管道 stdio，`spawn` 直接 EPERM，导致**所有** pnpm 操作
 *    （安装/更新/卸载/撤销）在受限环境里无法执行。
 *  · ① 正常路径：优先走 `spawnPnpmOnce(…, capture=true)`（管道捕获，错误摘要可读），
 *    只有它返回 `spawnFailed=true` 才会退化重试；正常 shell / CI 不会触发。
 *  · ② 无重复副作用：`spawnFailed=true` 只可能是「进程从未启动」（同步 EPERM 或 `spawn` 之前的
 *    error 事件，见 spawnPnpmOnce 的 `started` 判定），因此重试不会重复执行 pnpm 动作。
 *  · ③ 可诊断性：退化路径不吞错——退出码照报，错误摘要统一追加
 *    「（受限环境无法捕获 pnpm 输出，仅按退出码判定）」，两条路径都失败时给出 pnpmSpawnSpec 的命令形态。
 *  · ④ 测试覆盖：test-integration.mjs（事务化卸载/撤销 + P1-4/L9 全流程真 pnpm）与
 *    tools/test-host-fixes.mjs 段 B（真 pnpm 安装/重装/拒绝回滚）在沙箱里走这条降级路径。
 *  · ⑤ 不设显式开关：该分支只在 spawn 阶段 EPERM 触发，正常环境不会走到；若设开关，
 *    受限环境下默认不可用、需额外配置才能用 pnpm。可扩展为「默认开启降级 + config/env 可关闭」。
 */
async function spawnPnpm(args, cwd) {
	const first = await spawnPnpmOnce(args, cwd, true);
	if (first.spawnFailed !== true) return { status: first.status, error: first.error };
	const second = await spawnPnpmOnce(args, cwd, false);
	if (second.spawnFailed === true) {
		return { status: -1, error: `pnpm 无法启动（受限环境禁止管道 stdio，退化重试仍失败）: ${first.error}` };
	}
	return {
		status: second.status,
		error: second.error === null ? null : `${second.error}（受限环境无法捕获 pnpm 输出，仅按退出码判定）`
	};
}
//#endregion

const FIBER_PHASE = {
	0: "pending",
	1: "loading",
	2: "active",
	3: "failed",
	4: null,
	5: "unloading"
};

/**
 * 运行期错误文本（H2 修复）。
 * cordis 4.0.4 的 Fiber 只有私有字段 `_error`（lib/index.js:1031 声明、:1290 参与 state 判定、:1361 赋值），
 * 没有 `error` —— 旧代码读 `fiber.error` 恒为 undefined，于是诊断/投影里的错误文本永远是 null。
 * 这里按「_error -> 兼容字段 error -> entry.options.error」取值并做 String() 兜底。
 */
function fiberErrorText(fiber, entry) {
	const raw = fiber?._error ?? fiber?.error ?? entry?._error ?? entry?.options?.error;
	if (raw === void 0 || raw === null) return null;
	if (raw instanceof Error) {
		const text = raw.message !== "" ? `${raw.name}: ${raw.message}` : raw.name;
		return text.trim() === "" ? null : text;
	}
	const text = typeof raw === "string" ? raw : String(raw);
	return text.trim() === "" ? null : text;
}

/**
 * 1.1.6（重构）：市场改成「搜索即用」，不再预加载 awesome-dsh-plugin 的精选目录。
 * 理由：目录只覆盖子集（管理器自身都不在里头）、还要一次拉全量；而 DSH 插件基本都在 npm 上
 * 并统一打 `dsh-plugin` 关键词 —— 直接查 registry 搜索更全、更快、更实时。
 */
const MARKET_SEARCH_BASE = "https://registry.npmjs.org/-/v1/search";
const MARKET_KEYWORD = "dsh-plugin";
const MARKET_GITHUB_TOPIC = "topic:dsh-plugin";

const SELF_MODULE = "dsh-drydock";

/** 救援保护：即使救援流程也不能禁用的条目（禁了管理/服务入口就全没了）。 */
const RESCUE_NEVER = new Set([
	"drydock",
	"timer",
	"include",
	"hmr",
	"loader",
	"webserver",
	"web-runtime",
	"web-startup",
	"connection",
	"client-runtime",
	"client-modules",
	"modules",
	"locale",
	"api-gateway",
	"typert",
	"typert-loader",
	"typert-gateway",
	"session",
	"agent",
	"agent-loop",
	"llm"
]);

/**
 * 架构保留条目：web-app 层刻意禁用、由其它层/浏览器端提供的行。
 * 启用它们会改变架构语义（重复注册、行为冲突）并触发树重载导致界面崩坏，
 * 因此一律禁止开关，并在 UI 标注「架构保留」。
 */
const ARCHIVED_IDS = new Set([
	"tool-bash",
	"tool-pwsh",
	"tool-jobs",
	"tool-fs",
	"tool-fs-search",
	"agent-instructions",
	"skill-filesystem",
	"skill-badge",
	"tool-skill",
	"plan-mode",
	"compaction-basic",
	"command-compact",
	"tool-subagent-control",
	"tool-subagent-list-agents",
	"tool-subagent",
	"tool-subagent-fork",
	"workflow-worker-thread",
	"tool-workflow",
	"tool-result-pruner",
	"tool-todo",
	"tool-goal",
	"tool-ralph",
	"tool-str-replace-editor",
	"tool-web",
	"bash-sandbox",
	"client-hmr",
	"hmr",
	"session-telemetry-otel",
	"ui-settings-plugin-inventory"
]);

/**
 * 受保护条目：关闭后会导致管理入口/Web 表面/会话无法恢复。
 * UI_CRITICAL：浏览器界面骨架/必需交互插件 —— 停用会直接导致界面崩坏（布局塌陷、
 * 对话页/侧栏/设置消失），因此一律禁止开关。
 */
const UI_CRITICAL_IDS = new Set([
	"client-connection",
	"ui-layout",
	"ui-sidebar",
	"ui-conversation",
	"ui-theme",
	"ui-cordis",
	"ui-tool",
	"ui-input-trigger",
	"ui-workspace",
	"ui-commands",
	"ui-settings-models",
	"ui-permission"
]);

const DEFAULT_PROTECTED_IDS = new Set([
	"api-gateway",
	"api-remotes",
	"connection",
	"client-hmr",
	"client-locale",
	"client-modules",
	"client-runtime",
	"cordis-host-runner",
	"hmr",
	"include",
	"locale",
	"modules",
	"runtime",
	"timer",
	"ui-settings",
	"ui-settings-general",
	"ui-settings-plugins",
	"web-runtime",
	"web-startup",
	"webserver",
	"drydock"
]);

/**
 * 救援路由统一安全响应头（1.0.4 攻击测试残留收口）。
 *
 * 适用范围：/rescue 200、/rescue 401/403、/plugins-launcher 200。
 *  - CSP：`default-src 'none'` 全禁；救援页脚本/样式都是内联的，所以保留
 *    `script-src 'unsafe-inline'` / `style-src 'unsafe-inline'`；图片只允许 self/data；
 *    `connect-src 'self'` 放行同源 RPC（页面用 fetch 调同源救援 API）；
 *    `frame-ancestors 'none'` / `base-uri 'none'` 防嵌套与 base 劫持。
 *  - X-Frame-Options: DENY（老浏览器兼容 CSP frame-ancestors）。
 *  - X-Content-Type-Options: nosniff（禁止 MIME 嗅探）。
 *  - Referrer-Policy: no-referrer（页面 URL 不外泄给第三方）。
 *
 * 注意：bin/rescue-daemon.mjs 里定义了一份**相同的副本**（3082 独立入口不经本插件导入；
 * 该入口被 open-boot 复用时也不应依赖插件模块），两处必须保持一致，
 * test-daemon-security.mjs 会校验 3082 侧。
 */
export const RESCUE_SECURITY_HEADERS = Object.freeze({
	"content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
	"x-frame-options": "DENY",
	"x-content-type-options": "nosniff",
	"referrer-policy": "no-referrer"
});

/** 本地插件管理器宿主服务。 */
//#region 宿主兼容门禁（T2，1.1.1）：真跑 pnpm 之前先过 reviewed-hosts 复核表
/**
 * 门禁模块按需动态加载：`./compat.mjs` 不在 test-isolation 的 host 静态依赖白名单里，
 * `./preflight.mjs` 的 `preflightHostGate` 负责组装宿主事实（形态/内核版本）——两者都只在
 * 真要安装/更新时才进内存，列表/快照这类热路径一行都不多跑。
 */
let COMPAT_PROMISE = null;
let HOST_GATE_PREFLIGHT = null;
function loadCompatModule() {
	if (COMPAT_PROMISE === null) COMPAT_PROMISE = import("./compat.mjs");
	return COMPAT_PROMISE;
}
//#endregion
//#region 自更新状态（A1，1.1.4）：进程内读取
/**
 * `lib/self-update.mjs` 按需**动态**加载：它带 `node:https` / 下载器依赖，只在真的要读状态时才进内存。
 * 这样 host 入口的静态依赖白名单（test-isolation ①）不变，而状态读取不再 spawn 子进程
 * ——上一版每次打开「全部插件」页都要起一个 node CLI（实测 113–243ms/次）。
 * 写盘 / 联网 / detached worker 依旧只发生在 `bin/drydock-update.mjs` 里。
 */
let SELF_UPDATE_PROMISE = null;
function loadSelfUpdateModule() {
	if (SELF_UPDATE_PROMISE === null) SELF_UPDATE_PROMISE = import("./self-update.mjs");
	return SELF_UPDATE_PROMISE;
}
/**
 * `lib/shadow-boot.mjs`（1.1.5 自更新预演）同样按需动态加载：它要 spawn 引擎、开临时端口、写临时目录，
 * 只在用户点「测试」时才进内存；首页/列表这些热路径不背它。
 */
let SHADOW_BOOT_PROMISE = null;
function loadShadowBootModule() {
	if (SHADOW_BOOT_PROMISE === null) SHADOW_BOOT_PROMISE = import("./shadow-boot.mjs");
	return SHADOW_BOOT_PROMISE;
}
/**
 * 1.1.6 更新校验（item 6）：`lib/update-gate.mjs` 负责在 registry 源更新前拉目标版本的完整清单
 * （engines.dsh / peerDependencies）并做版本范围裁决。同样按需动态加载 + fail-open：模块缺席/加载失败
 * 一律放行并记日志，绝不因为校验器本身不可用而挡住用户更新。
 */
let UPDATE_GATE_PROMISE = null;
function loadUpdateGateModule() {
	if (UPDATE_GATE_PROMISE === null) UPDATE_GATE_PROMISE = import("./update-gate.mjs");
	return UPDATE_GATE_PROMISE;
}
/**
 * 1.1.6 更新进度（item 2）：`lib/update-progress.mjs` 是纯状态机（begin→advance*→finish|fail），
 * 供 `updateProgress()` RPC 让客户端在长更新期间 1.5s 轮询，替代「点了更新就没动静」。
 */
let UPDATE_PROGRESS_PROMISE = null;
function loadUpdateProgressModule() {
	if (UPDATE_PROGRESS_PROMISE === null) UPDATE_PROGRESS_PROMISE = import("./update-progress.mjs");
	return UPDATE_PROGRESS_PROMISE;
}
//#endregion

let PluginManagerPro = (() => {
	let _classSuper = TypertRemoteService;
	let _instanceExtraInitializers = [];
	let _list_decorators;
	let _refresh_decorators;
	let _getSources_decorators;
	let _setSources_decorators;
	let _setEnabled_decorators;
	let _resetToggles_decorators;
	let _update_decorators;
	let _diagnose_decorators;
	let _quarantine_decorators;
	let _repairHarness_decorators;
	let _restartHarness_decorators;
	let _uninstallPackages_decorators;
	let _uninstallPreview_decorators;
	let _operationHistory_decorators;
	let _undoOperation_decorators;
	let _setSourceOverride_decorators;
	let _scenarioList_decorators;
	let _scenarioSave_decorators;
	let _scenarioUpdate_decorators;
	let _scenarioApply_decorators;
	let _scenarioDelete_decorators;
	let _getRescueConfig_decorators;
	let _setRescueConfig_decorators;
	let _getUpdateConfig_decorators;
	let _setUpdateConfig_decorators;
	let _getDownloadConfig_decorators;
	let _checkDownloads_decorators;
	let _resolveDownloadUrl_decorators;
	let _verifyProfile_decorators;
	let _fixProfile_decorators;
	let _updateBrowser_decorators;
	let _marketSearch_decorators;
	let _marketInstall_decorators;
	let _marketRehearse_decorators;
	let _marketRehearseStatus_decorators;
	let _marketCommitInstall_decorators;
	let _agentSessionStatus_decorators;
	let _interruptAgentSessions_decorators;
	let _modUninstallRehearse_decorators;
	return class PluginManagerPro extends _classSuper {
		static {
			const _metadata = typeof Symbol === "function" && Symbol.metadata ? Object.create(_classSuper[Symbol.metadata] ?? null) : void 0;
			_list_decorators = [Remote("list")];
			_refresh_decorators = [Remote("refresh")];
			_getSources_decorators = [Remote("getSources")];
			_setSources_decorators = [Remote("setSources")];
			_setEnabled_decorators = [Remote("setEnabled")];
			_resetToggles_decorators = [Remote("resetToggles")];
			_update_decorators = [Remote("update")];
			_diagnose_decorators = [Remote("diagnose")];
			_quarantine_decorators = [Remote("quarantine")];
			_repairHarness_decorators = [Remote("repairHarness")];
			_restartHarness_decorators = [Remote("restartHarness")];
			_uninstallPackages_decorators = [Remote("uninstallPackages")];
			_uninstallPreview_decorators = [Remote("uninstallPreview")];
			_operationHistory_decorators = [Remote("operationHistory")];
			_undoOperation_decorators = [Remote("undoOperation")];
			_setSourceOverride_decorators = [Remote("setSourceOverride")];
			_scenarioList_decorators = [Remote("scenarioList")];
			_scenarioSave_decorators = [Remote("scenarioSave")];
			_scenarioUpdate_decorators = [Remote("scenarioUpdate")];
			_scenarioApply_decorators = [Remote("scenarioApply")];
			_scenarioDelete_decorators = [Remote("scenarioDelete")];
			_getRescueConfig_decorators = [Remote("getRescueConfig")];
			_setRescueConfig_decorators = [Remote("setRescueConfig")];
			_getUpdateConfig_decorators = [Remote("getUpdateConfig")];
			_setUpdateConfig_decorators = [Remote("setUpdateConfig")];
			_getDownloadConfig_decorators = [Remote("getDownloadConfig")];
			_checkDownloads_decorators = [Remote("checkDownloads")];
			_resolveDownloadUrl_decorators = [Remote("resolveDownloadUrl")];
			_verifyProfile_decorators = [Remote("verifyProfile")];
			_fixProfile_decorators = [Remote("fixProfile")];
			_updateBrowser_decorators = [Remote("updateBrowser")];
			_marketSearch_decorators = [Remote("marketSearch")];
			_marketInstall_decorators = [Remote("marketInstall")];
			_marketRehearse_decorators = [Remote("marketRehearse")];
			_marketRehearseStatus_decorators = [Remote("marketRehearseStatus")];
			_marketCommitInstall_decorators = [Remote("marketCommitInstall")];
			_agentSessionStatus_decorators = [Remote("agentSessionStatus")];
			_interruptAgentSessions_decorators = [Remote("interruptAgentSessions")];
			_modUninstallRehearse_decorators = [Remote("modUninstallRehearse")];
			for (const [decorators, name] of [
				// 1.3.1：把 1.3.0 漏在装饰器循环外的 12 个 Remote 方法补进循环，并与其余
				// RPC 一样经 protectMethod 过能力总闸（否则这些方法不受 assertCapability 约束）。
				[[Remote("modShadowTest")], "modShadowTest"],
				[[Remote("modShadowTestStatus")], "modShadowTestStatus"],
				// 1.3.2：卸载预演
				[[Remote("modUninstallRehearse")], "modUninstallRehearse"],
				[[Remote("modUninstallRehearseStatus")], "modUninstallRehearseStatus"],
				[[Remote("officialBundles")], "officialBundles"],
				[[Remote("officialBundlesRefresh")], "officialBundlesRefresh"],
				[[Remote("officialSetBundleEnabled")], "officialSetBundleEnabled"],
				[[Remote("officialSetVersionExemption")], "officialSetVersionExemption"],
				[[Remote("selfUpdateDecide")], "selfUpdateDecide"],
				[[Remote("selfUpdatePrepare")], "selfUpdatePrepare"],
				[[Remote("selfUpdateStatus")], "selfUpdateStatus"],
				[[Remote("selfUpdateTest")], "selfUpdateTest"],
				[[Remote("selfUpdateTestStatus")], "selfUpdateTestStatus"],
				[[Remote("updateProgress")], "updateProgress"],
				[[Remote("policyStatus")], "policyStatus"],
				// 1.3.2-rc.2（A）：桌面包安装委托（inspectInstall 只读；installBundle / cancelInstall 写入口）
				[[Remote("inspectInstall")], "inspectInstall"],
				[[Remote("installBundle")], "installBundle"],
				[[Remote("cancelInstall")], "cancelInstall"],
				[_list_decorators, "list"],
				[_refresh_decorators, "refresh"],
				[_getSources_decorators, "getSources"],
				[_setSources_decorators, "setSources"],
				[_setEnabled_decorators, "setEnabled"],
				[_resetToggles_decorators, "resetToggles"],
				[_update_decorators, "update"],
				[_diagnose_decorators, "diagnose"],
				[_quarantine_decorators, "quarantine"],
				[_repairHarness_decorators, "repairHarness"],
				[_restartHarness_decorators, "restartHarness"],
				[_uninstallPackages_decorators, "uninstallPackages"],
				[_uninstallPreview_decorators, "uninstallPreview"],
				[_operationHistory_decorators, "operationHistory"],
				[_undoOperation_decorators, "undoOperation"],
				[_setSourceOverride_decorators, "setSourceOverride"],
				[_scenarioList_decorators, "scenarioList"],
				[_scenarioSave_decorators, "scenarioSave"],
				[_scenarioUpdate_decorators, "scenarioUpdate"],
				[_scenarioApply_decorators, "scenarioApply"],
				[_scenarioDelete_decorators, "scenarioDelete"],
				[_getRescueConfig_decorators, "getRescueConfig"],
				[_setRescueConfig_decorators, "setRescueConfig"],
				[_getUpdateConfig_decorators, "getUpdateConfig"],
				[_setUpdateConfig_decorators, "setUpdateConfig"],
				[_getDownloadConfig_decorators, "getDownloadConfig"],
				[_checkDownloads_decorators, "checkDownloads"],
				[_resolveDownloadUrl_decorators, "resolveDownloadUrl"],
				[_verifyProfile_decorators, "verifyProfile"],
				[_fixProfile_decorators, "fixProfile"],
				[_updateBrowser_decorators, "updateBrowser"],
				[_marketSearch_decorators, "marketSearch"],
				[_marketInstall_decorators, "marketInstall"],
				[_marketRehearse_decorators, "marketRehearse"],
				[_marketRehearseStatus_decorators, "marketRehearseStatus"],
				[_marketCommitInstall_decorators, "marketCommitInstall"],
				[_agentSessionStatus_decorators, "agentSessionStatus"],
				[_interruptAgentSessions_decorators, "interruptAgentSessions"]
			]) {
				// 1.3.1：Typert、宿主直调和重入共用这一处能力检查（on the method）。
				this.prototype[name] = protectMethod(name, this.prototype[name]);
				__esDecorate(this, null, decorators, {
					kind: "method",
					name,
					static: false,
					private: false,
					access: {
						has: (obj) => name in obj,
						get: (obj) => obj[name]
					},
					metadata: _metadata
				}, null, _instanceExtraInitializers);
			}
			if (_metadata) Object.defineProperty(this, Symbol.metadata, {
				enumerable: true,
				configurable: true,
				writable: true,
				value: _metadata
			});
		}
		static inject = ["loader"];
		protectedIds;
		location;
		baseUrl;
		settleTimeoutMs;
		sources;
		profileDeps;
		/** 1.1.7：更新前预演策略（{ rehearsal: "single"|"combined"|"full" }）。 */
		updateConfig;
		/** L9：管理器自身包目录（默认按 `lib/index.js` 反推；测试可注入桩目录）。 */
		selfPackageDir;
		/** L9：调用包内 `bin/open-boot.mjs --uninstall` 的超时（毫秒，默认 20s）。 */
		autostartTimeoutMs;
		mutationTail = Promise.resolve();
		/** C-04：按 key 去重的在飞请求表（同一 key 的并发调用共享同一个 Promise）。 */
		inflight = new Map();
		/** C-03：最近一次 refresh() 的预算执行结果（{at, durationMs, budgetMs, aborted, checked, total}）。 */
		lastRefresh = null;
		/** 1.2.4（W14）：市场安装预演状态表（与 modShadowTestStates 分开，避免同包撞槽）。 */
		marketRehearsalStates = new Map();
		marketRehearsalSeq = 0;
		/**
		 * 1.2.5（P1-4）：跨入口预演单飞占位（selfUpdateTest / modShadowTest / marketRehearse 共用）。
		 * 同一时刻只允许一场隔离预演：隔离端口、隔离 profile 名、临时商店都是共享资源，
		 * 两场并发会互抢端口/互相删目录。值为 `{ entry, key, spec, startedAt }` 或 null。
		 */
		shadowFlight = null;
		/** assessUpdateTargets 的单版清单裁决缓存（P2-8：同一目标 2 分钟内不重复打 registry）。 */
		updateGateCache = new Map();
		/** 预演通过后 prepared 的保留时长（默认 10 分钟）与单场预演超时（默认 180s）。 */
		marketRehearsalTtlMs = 600000;
		marketRehearsalTimeoutMs = 180000;
		/**
		 * 1.3.2-rc.2（delegated 预演）：桌面 delegated 更新的「预演通过」记录（包名 → { version, at }）。
		 * 只由 modShadowTest 的 pass 结果写入；host 侧 update 必须找到「同包 + 同目标版本」且未过期的记录，
		 * 才会调用官方 updateBundle（见 desktopUpdateRehearsalGate）。内存态即可 —— 应用重启后须重新预演（fail-closed）。
		 */
		modShadowPasses = new Map();
		modShadowPassTtlMs = 600000;
		/** 1.3.2：卸载预演状态表（独立于更新预演状态）与「通过」登记（包名 → { plan, at }）。 */
		uninstallRehearsalStates = new Map();
		uninstallRehearsalPasses = new Map();
		uninstallRehearsalPassTtlMs = 600000;
		constructor(ctx, config = {}) {
			super(ctx, "pluginManagerPro");
			this.protectedIds = new Set([...DEFAULT_PROTECTED_IDS, ...UI_CRITICAL_IDS, ...(config.protectedEntries ?? [])]);
			// H1：收敛判据修正后，等待只用于「真的会收敛」的情况；0.1.7 引擎只在启动时套用
			// cordis.patch.yml（无文件监听），因此默认值从 8s 收紧到 2.5s，避免白等。
			this.settleTimeoutMs = config.settleTimeoutMs ?? 2500;
			// CWE-494：下载完整性策略。默认 deny（fail-closed），显式 allow 才放行「无摘要」下载；
			// 摘要不匹配与明文 http 是硬红线，不受此开关影响。
			this.security = {
				unverifiedDownloads: config.security?.unverifiedDownloads === "allow" ? "allow" : "deny"
			};
			// L9：卸载自身前的自启清理（默认 20s 超时，测试可注入更短的值）
			this.selfPackageDir = typeof config.selfPackageDir === "string" && config.selfPackageDir !== "" ? config.selfPackageDir : null;
			this.autostartTimeoutMs = Number.isFinite(config.autostartTimeoutMs) ? Number(config.autostartTimeoutMs) : 20000;
			// 1.1.4（A3）：首启预热 —— 引擎启动后延迟一次 snapshot()，把冷路径（实测 ~271ms：240 份 package.json +
			// README 简介）挪到用户看不见的启动窗口里；之后用户第一次打开插件页就命中 P-02 的结果级缓存。
			// 定时器 unref()：不拖住进程；失败只记日志（绝不影响引擎启动）。
			this.preheatEnabled = config.preheat !== false;
			this.preheatDelayMs = Number.isFinite(config.preheatDelayMs) ? Number(config.preheatDelayMs) : 3000;
			// 1.1.5：官方内置清单缓存（引擎的 listBundles() 每次同步重建 100+ 包清单，实测 ~650ms 且无缓存；
			// UI 原来每切一次 tab 都付一次。现在清单搬到宿主侧缓存，UI 只读本 RPC，真实调用只在预取/刷新时做）。
			this.officialCacheTtlMs = Number.isFinite(config.officialCacheTtlMs) ? Number(config.officialCacheTtlMs) : 60000;
			/** @type {null | ReturnType<typeof createOfficialCache>} */
			this.officialCache = null;
			// 1.1.5：自更新预演（隔离 DSH_HOME + 临时端口完整装一次、起一次；不动正在运行的引擎）。
			// 进程内状态机：idle → running(phase) → pass/fail；单飞，同一时刻只跑一个预演。
			this.selfUpdateTestState = {
				state: "idle",
				ok: null,
				phase: null,
				ms: null,
				port: null,
				profile: null,
				spec: null,
				reason: null,
				logTail: null,
				startedAt: null,
				finishedAt: null,
				steps: []
			};
			const baseUrl = ctx.loader.ctx.baseUrl;
			if (baseUrl === void 0) throw new Error("dsh-drydock requires a file-backed Loader root");
			this.baseUrl = baseUrl;
			this.location = profileLocation(baseUrl);
			// 1.3.1（P2/P3）：按当前 profile + 宿主事实做策略/能力判定。
			// 快探测同步完成；慢探测后台跑，ready 是「当前这一轮」的 Promise。
			this.dd = createRuntime(ctx, this.location.directory);
			this.sidecar = readSidecarState(this.location);
			this.sources = this.sidecar.sources;
			this.profileDeps = readProfileDeps(this.location);
			// 1.3.1：机器级首启画像（host-profile.json）不再是策略/形态依据，由当前实例探测替代。
			this.rescueConfig = this.sidecar.rescue;
			// 1.1.7：更新前预演策略（旧侧车没有 update 字段 → 默认 combined）
			this.updateConfig = this.sidecar.update ?? { rehearsal: DEFAULT_UPDATE_REHEARSAL };
			// 卸载残留清理：上次（Windows 文件锁）删除失败的包目录，启动后异步重试
			if ((this.sidecar.pendingRemovals ?? []).length > 0) {
				setTimeout(() => {
					if (this.dd.current().capabilities.local.allow) void this.retryPendingRemovals().catch((error) => this.log("pending", `retry failed: ${error instanceof Error ? error.message : String(error)}`));
				}, 4000);
			}
			// 自动隔离：监听 fiber 状态变化，失败条目连续失败 >= AUTO_QUARANTINE_STREAK 次才自动禁用
			// （默认关闭，setRescueConfig 开启）。写行前必须过保护集判定（H3 修复）。
			ctx.on("internal/plugin", (fiber) => {
				if (!this.rescueConfig?.autoQuarantine || this.dd.current().form !== "web" ||
				    !this.dd.current().capabilities.quarantine.allow) return;
				const entry = fiber?.entry;
				if (entry === void 0 || entry.options.group === true) return;
				const configId = entry.options.id;
				if (typeof configId !== "string" || configId === "") return;
				// 条目重新激活成功 -> 清零失败计数（避免历史失败把后续偶发失败凑够次数）
				if (fiber.state === 2) {
					if ((this.sidecar.failureStreak ?? {})[configId] !== void 0) {
						void this.serialize(async () => {
							delete this.sidecar.failureStreak[configId];
							await writeSidecarState(this.location, this.sidecar);
						}).catch(() => { /* 计数清零失败不影响主流程 */ });
					}
					return;
				}
				if (fiber.state !== 3 && fiberErrorText(fiber, entry) === null) return;
				if (!this.canAutoQuarantine(entry, configId)) return;
				void this.serialize(async () => {
					try {
						const p = this.project(entry);
						if (!p.enabled) return;
						if (!this.canAutoQuarantine(entry, configId)) return;
						const streak = (this.sidecar.failureStreak[configId] ?? 0) + 1;
						this.sidecar.failureStreak[configId] = streak;
						if (streak < AUTO_QUARANTINE_STREAK) {
							await writeSidecarState(this.location, this.sidecar);
							this.log("autoQuarantine", `${configId} failed once (${streak}/${AUTO_QUARANTINE_STREAK}) — 未隔离`);
							return;
						}
						// 写禁用行前先备份 patch（与 fixProfile / 隔离路径同款可逆策略）
						const patchBackup = `${this.location.filename}.rescue-bak-${Date.now()}`;
						if (existsSync(this.location.filename)) writeFileSync(patchBackup, readFileSync(this.location.filename, "utf8"), "utf8");
						await writeDesiredState(this.location, configId, entry.options.name, false);
						await writeSidecarState(this.location, this.sidecar);
						this.log("autoQuarantine", `disabled ${configId} after ${streak} failures (backup ${patchBackup})`);
					} catch (error) {
						this.log("autoQuarantine", `${configId} failed: ${error instanceof Error ? error.message : String(error)}`);
					}
				});
			});
			// 注册 /rescue 独立救援页（不依赖任何客户端插件/设置页）
			// 用 ctx.inject 等待 webServer 服务就绪（激活是并发的，constructor 时可能还没注册）；
			// headless 环境没有 webServer，失败回调静默跳过。
			ctx.inject(["webServer"], (webCtx) => {
				webCtx.effect(() => webCtx.webServer.register({
					kind: "prefix",
					path: "/rescue",
					handler: (req, res) => this.serveRescue(req, res)
				}), "drydock: rescue page");
				// 端口补完：把"当前启动器入口"告诉前端（客户端「mod 体检」跳转用）。
				// 启动器可能用 --port / DSH_LAUNCHER_PORT 改到任意端口，引擎侧不写死 3081。
				webCtx.effect(() => webCtx.webServer.register({
					kind: "prefix",
					path: "/plugins-launcher",
					handler: (req, res) => this.serveLauncherInfo(req, res)
				}), "drydock: launcher info");
			}, () => {
				this.log("rescue", "webServer unavailable - rescue page not registered");
			});
			// 1.1.5：注入引擎自带的官方插件管理服务（Cordis 服务键 `pluginManager`），
			// 把它的慢读（listBundles ~650ms/次）+ 两个写操作代理成本管理器的快 RPC。
			// 为什么直接调服务而不是让浏览器走 official remote：同一份数据，但宿主只付一次，
			// 且缓存能在写操作后精确失效；浏览器侧每次切 tab 都不再付 0.7s。
			// 拿不到服务（旧宿主 / plugin-manager 被禁用）时一切照旧：客户端自动回落到 official remote。
			ctx.inject(["pluginManager"], (officialCtx) => {
				try {
					const service = officialCtx.pluginManager;
					if (service === null || service === void 0) return;
					const report = (detail) => this.log("officialCache", detail);
					this.officialCache = createOfficialCache({
						service: this.wrapOfficialService(service),
						profileName: this.location?.profileName ?? null,
						ttlMs: this.officialCacheTtlMs,
						log: (action, detail) => this.log(action, detail)
					});
					report("pluginManager service injected");
				} catch (error) {
					this.log("officialCache", `inject failed: ${error instanceof Error ? error.message : String(error)}`);
				}
			});

			// 1.1.4（A3）：首启预热（可关：config.preheat=false / 测试注入更短 preheatDelayMs）
			if (this.preheatEnabled) {
				const timer = setTimeout(() => {
					const started = Date.now();
					try {
						this.snapshot();
						this.log("preheat", `snapshot warmed in ${Date.now() - started}ms`);
					} catch (error) {
						this.log("preheat", `warm failed: ${error instanceof Error ? error.message : String(error)}`);
					}
				}, Math.max(0, this.preheatDelayMs));
				if (typeof timer?.unref === "function") timer.unref();
				// 1.1.5：官方清单预热要再晚一点（每次 ~650ms 且是**同步**重建，会阻塞事件循环；
				// 放在 drydock 自己的 snapshot 预热之后，避免同一 tick 叠加两次冷路径）。
				const officialTimer = setTimeout(() => {
					if (this.officialCache === null) return;
					void this.officialCache.prefetch();
				}, Math.max(0, this.preheatDelayMs + 2000));
				if (typeof officialTimer?.unref === "function") officialTimer.unref();
			}
		}
		/** 1.3.1：当前策略、生效值/来源、三类 issue、九项能力与 probe 事实（只读）。 */
		async policyStatus() {
			await this.dd.ready;
			return this.dd.snapshot();
		}
		/** 直接读 Loader，不维护第二份生命周期缓存。 */
		list() {
			return this.snapshot();
		}
		/** 返回当前快照（含更新源列表）。 */
		getSources() {
			return this.snapshot();
		}
		/**
		 * 校验并保存更新源列表，随后立即重新检测所有包的最新版本。
		 *
		 * 1.0.3（A 报告 S1）：所有信任字段由服务端 `normalizeSourceRecord` 判定 ——
		 * 客户端提交的 `official` 被忽略；新增源默认非权威；升权威要显式 `authoritative:true`
		 * （明文 http 还要 `allowInsecure:true`，否则降级并在 note 说明）。
		 * 每次保存都写一条操作历史（前后 URL 集合 / 权威层变化 / 是否含明文源）。
		 */
		async setSources(sources, options = null) {
			return await this.serialize(async () => {
				const before = this.sources.map((source) => ({ ...source }));
				const seen = new Set();
				const normalized = [];
				for (const s of sources ?? []) {
					if (s === null || typeof s !== "object" || typeof s.name !== "string" || typeof s.url !== "string") continue;
					// 安全修复：旧客户端仍可能提交 dshfind 类型的源 —— 直接丢弃（实现已移除，
					// 留着只会被当 registry 去请求 https://dshfind.com/...，永远 404）
					if (isLegacyDshfindSource(s)) continue;
					// 服务端归一化：official / authoritative / insecure 不采信客户端自报值
					const record = normalizeSourceRecord(s);
					if (record === null || seen.has(record.url)) continue;
					seen.add(record.url);
					normalized.push(record);
				}
				// 2026-11-28（1.0.2 审查 S3「3080 RPC 二次确认」）：
				// 非内置源被升为**权威层**时，版本裁决与 `pnpm add --registry` 都以它为准 ——
				// 这是"不同入口、同一后果"的高影响动作，必须由调用方（UI 已弹确认框）显式带上 confirm。
				// 纯增删/禁用普通源不受影响（保持原有使用手感）。
				const riskyAuthoritative = sourcesNeedingConfirm(normalized, isBuiltinAuthoritativeUrl);
				if (riskyAuthoritative.length > 0 && (options === null || typeof options !== "object" || options.confirm !== true)) {
					const digest = createHash("sha256").update(sourcesConfirmDigest(riskyAuthoritative)).digest("hex").slice(0, 12);
					throw new Error(
						`更新源配置包含非内置权威源（${riskyAuthoritative.map((s) => s.name).join("、")}），需要二次确认：` +
						`请在界面确认后以 { confirm: true } 重新提交（摘要 ${digest}）。` +
						`权威源会决定版本裁决与安装来源；只应对可信的内网/离线镜像开启。`
					);
				}
				this.sources = normalized;
				this.sidecar.sources = normalized;
				// 源配置变了 → 版本缓存、失败合流窗口、网络退避全部作废（否则新源会被旧源的失败状态挡住）
				VERSION_CACHE.clear();
				VERSION_FAILURE_CACHE.clear();
				LATEST_CACHE.clear();
				SOURCE_BACKOFF.clear();
				await writeSidecarState(this.location, this.sidecar);
				// 变更审计：来源配置属于高影响写操作，前后差异必须留痕（进操作历史）
				await this.recordHistory("setSources", "更新源配置", describeSourceChange(before, normalized), null, "ok");
				// 全量重检放后台执行：不阻塞保存操作（并行化后约等于最慢源的一次往返）
				void this.refresh().catch((error) => this.log("refresh", `background refresh failed: ${error instanceof Error ? error.message : String(error)}`));
				return this.snapshot();
			});
		}
		/** 强制重新检测所有 npm 包（所有启用源）后返回快照。 */
		async refresh() {
			// C-03/C-04：同一时刻只跑一轮 —— 重复点击复用同一轮结果，不再叠加后台任务（原来未串行化）。
			return await this.dedupe("refresh", async () => {
				const started = Date.now();
				const budgetMs = refreshBudgetMs;
				const deadline = started + budgetMs;
				// 本批次熔断状态：同一源连续失败 RUN_FAIL_LIMIT 次后，本轮不再向它发请求
				const options = { force: true, deadline, runState: { failures: new Map(), skip: new Set() } };
				const targets = new Set();
				for (const entry of this.ctx.loader.entries()) {
					if (entry.options.group) continue;
					const info = packageInfoOf(entry.options.name, this.baseUrl);
					if (info.isNpmPackage) targets.add(entry.options.name);
				}
				const names = [...targets];
				// 8 并发：全量 165 包 × 每包并行查所有源，网络正常时约 20-30s 完成
				let checked = 0;
				let aborted = false;
				for (let i = 0; i < names.length; i += 8) {
					// C-03：总预算到点即中止（不再发起新批次；在飞请求的 signal 也只剩剩余预算）
					if (budgetExpired(options)) {
						aborted = true;
						break;
					}
					const batch = names.slice(i, i + 8);
					await Promise.all(batch.map((name) => refreshLatest(name, this.sources, options)));
					checked += batch.length;
				}
				if (!aborted) aborted = budgetExpired(options);
				const durationMs = Date.now() - started;
				this.lastRefresh = { at: started, durationMs, budgetMs, aborted, checked, total: names.length };
				this.log("refresh", `checked=${checked}/${names.length} durationMs=${durationMs} budgetMs=${budgetMs} aborted=${aborted}`);
				return this.snapshot();
			});
		}
		/** 持久化并应用单个条目的期望开关状态。 */
		/**
		 * 1.1.0（DESIGN_1.0.5 方案 C）：共用一个 profile 的引擎不止一个时（3080 宿主 + 3081 启动器兜底页），
		 * 开关/卸载只写文件，而引擎**只在启动时读**配置 —— 所以提示必须说清"所有用这个 profile 的引擎都要重启"，
		 * 否则就会出现实测里的困惑："在 3081 禁用后 3080 找不到，启用后还得重启才回来"。
		 */
		sharedProfileRestartHint() {
			try {
				// 只读一次 sidecar 的 engines 键数（**不 import** `lib/boot-snapshot.mjs`：那个模块带 fs I/O，
				// 而 host 侧的 import 白名单只收纯函数模块 —— 见 test-isolation.mjs。这里用 host 自己的 readFileSync。）
				let engines = 0;
				const snapshotFile = join(this.location.directory, ".plugin-manager", "boot-snapshot.json");
				if (existsSync(snapshotFile)) {
					const parsed = JSON.parse(readFileSync(snapshotFile, "utf8"));
					engines = parsed !== null && typeof parsed === "object" && parsed.engines !== null && typeof parsed.engines === "object" ? Object.keys(parsed.engines).length : 0;
				}
				const launcherAlive = existsSync(join(this.location.directory, ".open-boot.pid"));
				if (engines > 1 || launcherAlive) {
					return "（注意：3080 与 3081 兜底页共用同一个 profile，这个改动对所有使用它的引擎都生效 —— 都要重启才会收敛。）";
				}
			} catch {
				// 快照读不到就不加提示：提示是锦上添花，不能因为读不到 sidecar 让开关失败
			}
			return "";
		}

		/**
		 * 1.3.2（P7）桌面官方委托
		 */
		// 桌面形态不 spawn pnpm、不直接写 profile 清单 / patch：写动作一律交给官方 pluginManager，
		// 再把它的 ChangeResult / PluginUpdateResult 翻译回本管理器客户端已经认识的返回形状。
		// 这些入口只会在 protectMethod 已放行 capability 'delegate' 后才会被调到（见 dd13-runtime.mjs）。

		/** 取经 dd13-runtime 校验过的官方 pluginManager（facts / owner / profile / installAnchor 全对上）。 */
		desktopManager() {
			const manager = typeof this.dd.official === "function" ? this.dd.official() : null;
			if (manager === null || manager === undefined) {
				throw Object.assign(new Error("官方插件管理器不可用（缺失或契约不符），桌面形态无法执行该操作。"), { code: "manager" });
			}
			return manager;
		}

		/** 官方调用抛异常（锁超时 / disposed / 同步 throw）→ 记日志并翻成 failed ChangeResult。 */
		desktopCallFailed(stage, target, error) {
			this.log("desktopDelegate", `${stage} ${String(target)} failed: ${describeThrown(error).message}`);
			return failedChange(stage, target, error);
		}

		/** 桌面 setEnabled：entryId 与官方 listPlugins().entryId 同源（loader entry.id）。 */
		/** 官方 listPlugins() 的只读原因（0.3.0-rc.5）：该条目没有可写的 profile 补丁目标。
		 * 典型：dshmarket 热挂载的 mkt-* 行，或同 id 的补丁行缺 name / 重复（见 official index.ts listPlugins）。
		 * 先问官方再调 setPluginEnabled，避免用户点了「停用」才收到一句 unaddressable；读不到时返回 null（不拦）。
		 */
		async officialReadOnlyReason(manager, entryId) {
			try {
				const rows = await manager.listPlugins();
				const row = Array.isArray(rows) ? rows.find((item) => item?.entryId === entryId) : null;
				const reason = typeof row?.readOnlyReason === "string" ? row.readOnlyReason : null;
				if (reason === "management-required") return { reason, message: "该条目由官方插件管理器直接管理（官方保护条目），drydock 没有写权限。" };
				if (reason === "unaddressable") return { reason, message: "该条目没有可写的 profile 补丁目标（例如 dshmarket 热挂载的 mkt-* 条目，或同 id 的补丁行缺 name/重复）；请在对应管理器里停用，或先修正 cordis.patch.yml 中该 id 的补丁行。" };
				return reason === null ? null : { reason, message: `官方插件管理器没有给出可写地址（${reason}）。` };
			} catch { return null; }
		}

		async desktopSetEnabled(entryId, enabled) {
			return await this.serializeGuarded(async () => {
				const manager = this.desktopManager();
				let projected = null;
				try { projected = this.project(this.ctx.loader.resolve(entryId)); } catch { /* 未知条目交给官方判 unknown-plugin */ }
				const want = enabled === true;
				const readOnly = await this.officialReadOnlyReason(manager, entryId);
				if (readOnly !== null) {
					this.log("setEnabled", `[desktop delegated] ${entryId} skipped: ${readOnly.reason}`);
					return { enabled: want, items: [{ entryId, status: "skipped", message: readOnly.message }], snapshot: this.snapshot() };
				}
				let result;
				try {
					result = await manager.setPluginEnabled(entryId, want);
				} catch (error) {
					result = this.desktopCallFailed("enable", entryId, error);
				}
				const item = setEnabledItem(entryId, result);
				const outcome = describeChange(result);
				this.log("setEnabled", `[desktop delegated] ${entryId} -> ${want ? "enabled" : "disabled"} (${item.status})`);
				// 只在官方确认成功且确实落盘变化后记历史；撤销 = 官方 setPluginEnabled 恢复之前状态。
				if (outcome.ok && outcome.changed === true) {
					const previous = projected !== null && typeof projected?.enabled === "boolean" ? projected.enabled : !want;
					await this.recordHistory(
						"setEnabled",
						`${projected?.configId ?? entryId} → ${want ? "启用" : "停用"}（官方委托）`,
						item.status === "restart-required" ? "官方 pluginManager：已保存，待重启生效" : "官方 pluginManager setPluginEnabled",
						{ type: "official-steps", steps: [{ op: "set-plugin-enabled", entryId, enabled: previous }] },
						"ok"
					);
				}
				return { enabled: want, items: [item], snapshot: this.snapshot() };
			});
		}

		/** 桌面隔离的公共实现：调用方负责 serializeGuarded（这里不再排队，避免嵌套 serialize 死锁）。 */
		async desktopQuarantineEntries(manager, entryIds) {
			const items = [];
			for (const entryId of entryIds ?? []) {
					let entry;
					try {
						entry = this.ctx.loader.resolve(entryId);
						if (entry === void 0 || entry === null) throw new Error("missing entry");
					} catch {
						items.push({ entryId, status: "skipped", message: "条目不存在。" });
						continue;
					}
					const p = this.project(entry);
					if (RESCUE_NEVER.has(p.configId)) {
						items.push({ entryId, status: "skipped", message: "救援保护条目，不可禁用。" });
						continue;
					}
					if (!p.enabled) {
						items.push({ entryId, status: "skipped", message: "已是禁用状态。" });
						continue;
					}
					let result;
					try {
						const ro = await this.officialReadOnlyReason(manager, entryId);
					if (ro !== null) { items.push({ entryId, status: "skipped", message: ro.message }); continue; }
					result = await manager.setPluginEnabled(entryId, false);
					} catch (error) {
						result = this.desktopCallFailed("enable", entryId, error);
					}
					const item = quarantineItem(entryId, result);
					items.push(item);
					// 只在官方确认成功且确实落盘变化后记历史；撤销 = 官方 setPluginEnabled 恢复被停用的条目（不碰 RESCUE_NEVER）。
					if (item.status === "disabled" && describeChange(result).changed === true) {
						await this.recordHistory(
							"quarantine",
							`隔离 ${p.configId}（官方委托）`,
							"官方 pluginManager setPluginEnabled 停用",
							{ type: "official-steps", steps: [{ op: "set-plugin-enabled", entryId, enabled: true }] },
							"ok"
						);
						this.log("quarantine", `[desktop delegated] disabled ${p.configId}`);
					}
				}
			return items;
		}

		/** 桌面 quarantine：用官方 setPluginEnabled(entryId,false) 停用失败条目（保留救援保护集检查）。 */
		async desktopQuarantine(entryIds) {
			return await this.serializeGuarded(async () => {
				const manager = this.desktopManager();
				const items = await this.desktopQuarantineEntries(manager, entryIds);
				return { items, snapshot: this.snapshot() };
			});
		}

		/** 桌面委托卸载的硬闸门（1.3.2）：每个目标包必须有「同移除计划 + 未过期」的通过记录（来自隔离卸载预演）。 */
		desktopUninstallGate(packageName, removal) {
			if (!(this.uninstallRehearsalPasses instanceof Map)) this.uninstallRehearsalPasses = new Map();
			const ttl = Number.isFinite(this.uninstallRehearsalPassTtlMs) ? this.uninstallRehearsalPassTtlMs : 600000;
			const pass = this.uninstallRehearsalPasses.get(packageName);
			const fresh = pass !== undefined && Number.isFinite(pass.at) && Date.now() - pass.at <= ttl;
			const stable = (list) => [...list].sort();
			const same = fresh && Array.isArray(pass.plan) && pass.plan.length === removal.length
				&& stable(removal).every((item, i) => stable(pass.plan)[i] === item);
			if (same) return { ok: true };
			const why = pass === undefined ? "还没有通过隔离卸载预演" : !fresh ? "卸载预演记录已过期" : "卸载范围（含级联依赖）与已通过预演时不一致";
			return {
				ok: false,
				message: `未通过隔离卸载预演（${why}）：请先在卸载弹窗里点「预演卸载」，隔离环境移除并校验通过后再确认卸载；drydock 不会跳过预演直接经官方卸载。`,
				item: { packageName, status: "rehearsal-required", code: "rehearsal-required", message: `未通过隔离卸载预演（${why}）。`, affectedEntries: [], removedPatchRows: 0, dependentPackages: [], verifyOk: null, residuals: [], backupPath: null, bundlePath: null, isSelf: packageName === SELF_MODULE, autostartCleanup: null }
			};
		}
		/** 桌面 uninstallPackages：逐个调官方 removeBundle（官方自己做依赖/清单/运行期重载并落盘锁）。 */
		async desktopUninstall(packageNames, options) {
			return await this.serializeGuarded(async () => {
				const manager = this.desktopManager();
				const cascade = options?.cascade === true;
				const reports = [];
				const names = (packageNames ?? []).filter((name) => typeof name === "string");
				// 1.3.2：先按实际移除顺序构造完整移除计划并核对预演闸门（未通过 → 拒，不动官方 manager）。
				const plans = new Map();
				for (const packageName of names) {
					const removal = [packageName];
					if (cascade) {
						try {
							for (const dependent of (await this.uninstallPreviewOne(packageName)).dependents ?? []) {
								if (typeof dependent?.packageName === "string" && dependent.packageName !== packageName && !removal.includes(dependent.packageName)) removal.push(dependent.packageName);
							}
						} catch (error) {
							this.log("desktopDelegate", `cascade preview ${packageName} failed: ${describeThrown(error).message}`);
						}
					}
					plans.set(packageName, removal);
					if (packageName !== SELF_MODULE) {
						const gate = this.desktopUninstallGate(packageName, removal);
						if (!gate.ok) {
							this.log("uninstallPackages", `[desktop delegated] blocked: ${gate.message}`);
							return {
								items: names.map((name) => ({ ...gate.item, packageName: name, message: gate.item.message })),
								snapshot: this.snapshot()
							};
						}
					}
				}
				// 1.3.2-rc.3：记录「确实被移除」的包（按实际移除顺序：依赖方在前、目标包在后），
				// 撤销时倒序经官方 installBundle 重装（先目标包，再依赖方），并带回原精确版本与 enabled 状态。
				const removedSteps = [];
				let removedCount = 0;
				let notRestorable = 0;
				for (const packageName of names) {
					const removal = [packageName];
					if (cascade) {
						try {
							for (const dependent of (await this.uninstallPreviewOne(packageName)).dependents ?? []) {
								if (typeof dependent?.packageName === "string" && dependent.packageName !== packageName && !removal.includes(dependent.packageName)) removal.push(dependent.packageName);
							}
						} catch (error) {
							this.log("desktopDelegate", `cascade preview ${packageName} failed: ${describeThrown(error).message}`);
						}
					}
					// 先卸依赖方，再卸目标包（官方 removeBundle 会拒绝仍被其它 bundle 依赖的包）。
					const byName = new Map();
					for (const name of [...removal.slice(1), packageName]) {
						// 移除前先读官方 bundle 行：只有「profile 已装 + 来源是 registry 范围（update=registry）+ 版本为精确 semver + enabled 已知」
						// 才可能经官方 installBundle 精确重装；否则如实不给 undo（不假称可撤销）。
						const beforeRow = await this.desktopBundleRow(manager, name);
						let undoStep = null;
						if (beforeRow !== null && beforeRow.installed === true && beforeRow.availability === "profile" && beforeRow.update === "registry"
							&& typeof beforeRow.version === "string" && isSafeExactVersion(beforeRow.version) && typeof beforeRow.enabled === "boolean") {
							undoStep = { op: "install-bundle", name, version: beforeRow.version, enabled: beforeRow.enabled };
						}
						let result;
						try {
							result = await manager.removeBundle(name);
						} catch (error) {
							result = this.desktopCallFailed("remove", name, error);
						}
						const isSelf = name === SELF_MODULE;
						let residualInstalled = false;
						try {
							residualInstalled = existsSync(join(this.location.directory, "node_modules", ...name.split("/")));
						} catch { /* 路径异常 → 按无残留处理 */ }
						const item = uninstallItem(name, result, { residualInstalled, isSelf });
						byName.set(name, item);
						this.log("uninstallPackages", `[desktop delegated] ${name} -> ${item.status}`);
						if (item.status === "removed" && describeChange(result).changed === true) {
							removedCount++;
							if (undoStep === null) notRestorable++;
							else removedSteps.push(undoStep);
						}
						if (item.status !== "removed" && name !== packageName) break; // 级联失败即停，不再动目标包
					}
					// 目标包报告放第一位：客户端以 result.items[0] 作为本次请求的回执。
					reports.push(byName.get(packageName) ?? uninstallItem(packageName, failedChange("remove", packageName, new Error("卸载未执行")), { isSelf: packageName === SELF_MODULE }));
					for (const dependentName of removal.slice(1)) {
						const item = byName.get(dependentName);
						if (item !== undefined) reports.push(item);
					}
					if (reports[0]?.status === "removed") this.consumeUninstallRehearsalPass(packageName);
				}
				if (removedCount > 0) {
					const undo = notRestorable === 0 && removedSteps.length === removedCount
						? { type: "official-steps", steps: [...removedSteps].reverse() }
						: null;
					const label = names.length === 1
						? `卸载 ${names[0]}${removedCount > 1 ? `（级联 ${removedCount - 1}）` : ""}（官方委托）`
						: `卸载 ${names.length} 个包（官方委托）`;
					const detail = `官方 pluginManager.removeBundle 移除 ${removedCount} 个包`
						+ (undo === null ? "；有包的来源或版本无法经官方入口精确重装，本次不提供一键撤销" : "；撤销将按依赖顺序经官方 installBundle 重装");
					await this.recordHistory("uninstall", label, detail, undo, "ok");
				}
				if (this.officialCache !== null) { try { this.officialCache.invalidate("desktop uninstall"); } catch { /* 缓存失效失败不阻断 */ } }
				PACKAGE_CACHE.clear();
				clearReadmeIntroCache();
				DEPENDENCY_CACHE.at = 0;
				DEPENDENCY_CACHE.data = null;
				this.profileDeps = readProfileDeps(this.location);
				return { items: reports, snapshot: this.snapshot() };
			});
		}

		/** 桌面 update：用本管理器自己的源解析目标版本（只读网络查询），再交给官方 updateBundle(name, version)。 */
		async desktopUpdate(packageNames) {
			return await this.serializeGuarded(async () => {
				const manager = this.desktopManager();
				const names = (packageNames ?? []).filter((name) => typeof name === "string");
				const items = [];
				const progressOn = await this.progressBegin(names.length, names);
				for (const name of names) {
					let item;
					try {
						item = await this.desktopUpdateOne(manager, name);
					} catch (error) {
						item = { packageName: name, status: "failed", message: describeThrown(error).message, installedVersion: null, latestVersion: null };
					}
					items.push(item);
					this.progressAdvance(item.packageName ?? name, item.status, item.message);
					this.log("update", `[desktop delegated] ${name} -> ${item.status}`);
				}
				if (progressOn) {
					const updated = items.filter((item) => item?.status === "updated").length;
					const failed = items.filter((item) => item?.status === "failed").length;
					if (names.length > 0 && failed === names.length) this.progressFail(`${failed} 个包全部更新失败`);
					else this.progressFinish(`${updated}/${names.length} 个包已更新`);
				}
				this.profileDeps = readProfileDeps(this.location);
				return { items, snapshot: this.snapshot() };
			});
		}

		/**
		 * 1.3.2-rc.2（delegated 预演）：桌面单包更新的目标版本解析（只读网络查询）。
		 * `desktopUpdateOne` 与 `modShadowTest` 共用这一处 —— 预演的版本必须就是随后真正要装的版本，
		 * 否则「预演通过」对应的可能是旧版本（缓存缺失时旧逻辑会回落到已装版本，再去更新时却 force 刷新装新版）。
		 * 返回 `{ version, reason }`；version 为 null 时 reason 为 refreshLatest 的失败原因。
		 */
		async desktopLatestTarget(packageName) {
			let best = LATEST_CACHE.get(packageName);
			if (best === void 0 || best.version === null) best = await refreshLatest(packageName, this.sources, { force: true });
			if (typeof best?.version === "string" && best.version !== "") return { version: best.version, reason: "ok" };
			return { version: null, reason: best?.reason ?? "no-source" };
		}
		/**
		 * 1.3.2-rc.2（delegated 预演）：解析桌面单包更新目标。
		 * 不可更新（未托管 / 管理器自身 / 无版本 / 已最新）时返回 `{ item }`（即 update() 的既有条目形状，不调用官方）；
		 * 可更新时返回 `{ packageName, installed, version }`。
		 */
		async desktopUpdateTarget(manager, packageName) {
			let installed = packageInfoOf(packageName, this.baseUrl).installedVersion ?? null;
			if (installed === null) {
				try {
					const rows = await manager.listBundles({ names: [packageName] });
					const row = Array.isArray(rows) ? rows.find((entry) => entry?.name === packageName) : undefined;
					installed = typeof row?.installed === "string" ? row.installed : null;
				} catch { /* 读不到官方清单时按未托管处理 */ }
			}
			if (installed === null) return { item: { packageName, status: "not-managed", message: "不是可更新的 profile 依赖（没有已安装版本信息，不委托官方更新）。", installedVersion: null, latestVersion: null } };
			if (packageName === SELF_MODULE) return { item: { packageName, status: "not-managed", message: "管理器自身不支持在此更新。", installedVersion: installed, latestVersion: null } };
			const best = await this.desktopLatestTarget(packageName);
			if (best.version === null) {
				const failure = versionFailureText(best.reason);
				return { item: { packageName, status: failure.status, reason: best.reason, message: failure.message, installedVersion: installed, latestVersion: null } };
			}
			if (compareVersions(best.version, installed) <= 0) return { item: { packageName, status: "up-to-date", message: null, installedVersion: installed, latestVersion: best.version } };
			return { packageName, installed, version: best.version };
		}
		/**
		 * 1.3.2-rc.2（delegated 预演）：桌面 delegated 更新的 host 侧硬闸门。
		 * 没有「同包 + 同目标版本」的隔离预演通过记录（且未超过 modShadowPassTtlMs）就拒绝更新 —— 不调用官方 updateBundle。
		 * 记录只由 modShadowTest 的 pass 写入（见 runShadowBootTest），预演失败 / 不可用 / 过期都不会放行。
		 */
		desktopUpdateRehearsalGate(packageName, version) {
			const pass = this.modShadowPasses?.get(packageName);
			const fresh = pass !== null && pass !== void 0 && Number.isFinite(pass.at) && Date.now() - pass.at <= this.modShadowPassTtlMs;
			if (fresh && pass.version === version) return { ok: true };
			const why = pass === null || pass === void 0 ? "还没有通过隔离预演"
				: !fresh ? "预演记录已过期"
					: `通过的是 ${pass.version}，本次要装的是 ${version}`;
			return { ok: false, message: `未通过隔离预演（${why}）：请点「预演并更新」在隔离环境预演通过后再点「立即更新」；drydock 不会跳过预演直接更新。` };
		}
		/**
		 * 1.3.2-rc.2（delegated 预演）：登记一次**已通过**的隔离预演所覆盖的「包名 → 目标版本」。
		 * 只由 runShadowBootTest 在 state.state === "pass" 时调用（失败/异常绝不登记）；单独抽出便于测试直接核验。
		 */
		recordModShadowPasses(rehearsed) {
			if (!Array.isArray(rehearsed)) return;
			const at = Date.now();
			for (const pair of rehearsed) {
				if (typeof pair?.name !== "string" || pair.name === "" || typeof pair?.version !== "string" || pair.version === "") continue;
				this.modShadowPasses.set(pair.name, { version: pair.version, at });
			}
		}
		/** 桌面单包更新：解析目标版本 → 预演闸门 → 官方 updateBundle；解析失败原样回传既有失败形状。 */
		async desktopUpdateOne(manager, packageName) {
			const target = await this.desktopUpdateTarget(manager, packageName);
			if (target.item !== void 0) return target.item;
			const { installed, version } = target;
			// 1.3.2-rc.2（delegated 预演）：host 侧硬闸门 —— 客户端不是唯一防线；跳过预演直接调 update 也会在这里被拒。
			const gate = this.desktopUpdateRehearsalGate(packageName, version);
			if (!gate.ok) {
				this.log("update", `[desktop delegated] ${packageName}@${version} blocked: rehearsal required`);
				return { packageName, status: "failed", code: "rehearsal-required", message: gate.message, installedVersion: installed, latestVersion: version };
			}
			// 更新前先读官方 bundle 行（版本/来源/enabled/removable）：只有可靠知道旧精确版本且来源是可重装的 registry 时，
			// 才在更新成功后给「经官方 removeBundle + installBundle 回到旧版」的撤销；否则如实不给 undo。
			const beforeRow = await this.desktopBundleRow(manager, packageName);
			let updateResult;
			try {
				updateResult = await manager.updateBundle(packageName, version);
			} catch (error) {
				const message = describeThrown(error).message;
				this.desktopCallFailed("install", packageName, error);
				return { packageName, status: "failed", message, installedVersion: installed, latestVersion: version };
			}
			const item = updateItem(packageName, updateResult, installed);
			if (item.status === "updated") {
				// 预演记录一次性：更新成功后消耗掉，下一版本必须重新预演。
				this.modShadowPasses?.delete(packageName);
				LATEST_CACHE.delete(packageName);
				PACKAGE_CACHE.delete(`${this.baseUrl}\0${packageName}`);
				this.log("update", `[desktop delegated] ${packageName} ${installed} -> ${version}`);
				const changed = updateResult !== null && typeof updateResult === "object" && updateResult.result !== null && typeof updateResult.result === "object" && updateResult.result.changed === true;
				if (changed) {
					const oldVersion = typeof beforeRow?.version === "string" ? beforeRow.version : installed;
					const newVersion = item.installedVersion ?? version;
					const restorable = beforeRow !== null && beforeRow.installed === true && beforeRow.availability === "profile"
						&& beforeRow.official !== true && beforeRow.update === "registry" && beforeRow.removable === true
						&& beforeRow.readOnlyReason === void 0 && typeof beforeRow.enabled === "boolean"
						&& isSafeExactVersion(oldVersion) && isSafeExactVersion(newVersion) && oldVersion !== newVersion;
					const undo = restorable
						? { type: "official-steps", steps: [{ op: "replace-version", name: packageName, from: newVersion, to: oldVersion, enabled: beforeRow.enabled }] }
						: null;
					await this.recordHistory(
						"update",
						`更新 ${packageName}（${oldVersion ?? "?"} → ${newVersion ?? "?"}）（官方委托）`,
						undo === null ? "官方 pluginManager.updateBundle；旧版本或来源无法可靠确认，未提供一键回滚" : "官方 pluginManager.updateBundle；可经官方入口回滚到旧精确版本",
						undo,
						"ok"
					);
				}
			}
			return item;
		}

		/** 桌面：官方 bundle 开关，直接调官方 setBundleEnabled 并按 ChangeResult 判定成败。 */
		async desktopOfficialSetBundleEnabled(name, enabled) {
			this.assertAgentSessionsIdle();
			const manager = this.desktopManager();
			const want = enabled === true;
			// 先读官方 bundle 行拿原启停状态（必须在 setBundleEnabled 之前；行缺失/不可读时不假称可撤销）。
			const beforeRow = await this.desktopBundleRow(manager, name);
			const previous = beforeRow !== null && typeof beforeRow.enabled === "boolean" ? beforeRow.enabled : null;
			let result;
			try {
				result = await manager.setBundleEnabled(name, want);
			} catch (error) {
				result = this.desktopCallFailed("enable", name, error);
			}
			const outcome = describeChange(result);
			if (outcome.ok && this.officialCache !== null) { try { this.officialCache.invalidate("desktop setBundleEnabled"); } catch { /* 忽略 */ } }
			if (outcome.ok && outcome.changed === true) {
				const undo = previous !== null && previous !== want
					? { type: "official-steps", steps: [{ op: "set-bundle-enabled", name, enabled: previous }] }
					: null;
				await this.recordHistory(
					"officialSetBundleEnabled",
					`${want ? "启用" : "停用"}官方可选包 ${name}（官方委托）`,
					undo === null ? "官方 pluginManager.setBundleEnabled；原启停状态未知，未提供一键撤销" : "官方 pluginManager.setBundleEnabled",
					undo,
					"ok"
				);
			}
			this.log("officialCache", `[desktop delegated] setBundleEnabled ${name}=${want} -> ${outcome.ok ? "ok" : "failed"}`);
			return { ok: outcome.ok, message: outcome.ok ? (outcome.restartRequired ? outcome.message : "") : outcome.message };
		}

		/** 桌面：撤销版本豁免，直接调官方 setVersionExemption 并按 ChangeResult 判定成败。 */
		async desktopOfficialSetVersionExemption(packageVersion, runtimeVersion) {
			this.assertAgentSessionsIdle();
			const manager = this.desktopManager();
			let result;
			try {
				result = await manager.setVersionExemption(packageVersion, runtimeVersion, false, false);
			} catch (error) {
				result = this.desktopCallFailed("enable", packageVersion, error);
			}
			const outcome = describeChange(result);
			if (outcome.ok && this.officialCache !== null) { try { this.officialCache.invalidate("desktop revokeExemption"); } catch { /* 忽略 */ } }
			// 版本豁免是「用户已接受风险」的显式授权：撤销豁免的历史不可一键撤销，绝不自动重新授予。
			if (outcome.ok && outcome.changed === true) {
				await this.recordHistory(
					"officialSetVersionExemption",
					`撤销版本豁免 ${packageVersion}（官方委托）`,
					`运行版本 ${runtimeVersion}；豁免不会被自动重新授予`,
					null,
					"ok"
				);
			}
			this.log("officialCache", `[desktop delegated] revokeExemption ${packageVersion}@${runtimeVersion} -> ${outcome.ok ? "ok" : "failed"}`);
			return { ok: outcome.ok, message: outcome.ok ? "" : outcome.message };
		}

		// ---- 1.3.2-rc.2（A）：桌面包安装委托（官方 pluginManager.inspect / installBundle / cancelInstall）----

		/**
		 * 归一化安装源：官方 inspect/installBundle 要求本地路径必须是绝对路径（相对路径会被判 invalid-spec）。
		 * `./`、`../` 与 `file:` / `link:` 后的相对路径一律相对「当前 profile 目录」解析；
		 * 包名、版本范围、git 地址、https tarball 原样返回（trim 由调用方统一做）。
		 */
		normalizeInstallSpec(spec) {
			const raw = typeof spec === "string" ? spec.trim() : "";
			if (raw === "" || raw.startsWith("-")) return raw;
			const profileDir = typeof this.location?.directory === "string" ? this.location.directory : "";
			const fileMatch = /^(file|link):(.*)$/s.exec(raw);
			if (fileMatch !== null) {
				const inner = fileMatch[2];
				if (inner === "" || isAbsolute(inner) || profileDir === "") return raw;
				return `${fileMatch[1]}:${resolve(profileDir, inner)}`;
			}
			if (isAbsolute(raw)) return raw;
			if (/^\.{1,2}(?:[\\/]|$)/.test(raw) && profileDir !== "") return resolve(profileDir, raw);
			return raw;
		}

		/** 归一化后仍为空 / 以 - 开头的安装源 → 不调用官方，直接按 invalid-spec 拒绝。 */
		installSpecProblem(normalized) {
			if (normalized === "") return "安装源不能为空。";
			if (normalized.startsWith("-")) return "安装源不能以 - 开头（会被当作命令行选项）。";
			return null;
		}

		/**
		 * 只读检查安装源（桌面形态）：不写 profile、不装包；非 desktop 抛 code:'desktop'。
		 * 返回 PluginManagerInstallInspect；官方调用抛异常也折叠成 ok:false / status:'error'（不抛裸异常）。
		 */
		async inspectInstall(spec) {
			if (this.dd.current().form !== "desktop") {
				throw Object.assign(new Error("检查安装源只在桌面宿主可用（由官方插件管理器提供）。"), { code: "desktop" });
			}
			const normalized = this.normalizeInstallSpec(spec);
			const problem = this.installSpecProblem(normalized);
			if (problem !== null) return inspectItem(normalized, { status: "refused", problem: "invalid-spec", reason: problem });
			let manager;
			try {
				manager = this.desktopManager();
			} catch (error) {
				// 只读方法不走 protectMethod 的委托门控：管理器缺失/契约不符时返回 error 形状而不是抛异常。
				return inspectError(normalized, error);
			}
			try {
				const inspection = await manager.inspect(normalized);
				const item = inspectItem(normalized, inspection);
				this.log("inspectInstall", `[desktop delegated] ${normalized} -> ${item.status}`);
				return item;
			} catch (error) {
				this.log("desktopDelegate", `inspect ${normalized} failed: ${describeThrown(error).message}`);
				return inspectError(normalized, error);
			}
		}

		/**
		 * 桌面安装包：只把白名单 options 交给官方 installBundle（不自己造 expected、不 spawn pnpm、不直接写 profile）。
		 * 失败/取消/待批准构建脚本都按 PluginManagerInstallResult 返回（不抛裸异常）；安装中允许 cancelInstall 取消。
		 */
		async installBundle(spec, options) {
			return await this.serializeGuarded(async () => {
				const manager = this.desktopManager();
				const normalized = this.normalizeInstallSpec(spec);
				const problem = this.installSpecProblem(normalized);
				if (problem !== null) {
					return installItem(normalized, { changed: false, application: "failed", error: { code: "invalid-spec", diagnostic: problem } });
				}
				const callOptions = {};
				if (options !== null && typeof options === "object") {
					if (typeof options.requestId === "string" && options.requestId !== "") callOptions.requestId = options.requestId;
					if (Array.isArray(options.approvedBuilds)) callOptions.approvedBuilds = options.approvedBuilds.filter((name) => typeof name === "string" && name !== "");
					if (options.registry === null || typeof options.registry === "string") callOptions.registry = options.registry;
					if (typeof options.saveExact === "boolean") callOptions.saveExact = options.saveExact;
					if (typeof options.enabled === "boolean") callOptions.enabled = options.enabled;
				}
				let result;
				try {
					result = await manager.installBundle(normalized, callOptions);
				} catch (error) {
					result = this.desktopCallFailed("install", normalized, error);
				}
				const item = installItem(normalized, result);
				this.log("installBundle", `[desktop delegated] ${normalized} -> ${item.status}${item.packageName ? ` (${item.packageName}${item.version ? `@${item.version}` : ""})` : ""}`);
				// 官方已持久化（installed / restart-required，或 changed=true）→ 清缓存并重读 profile 依赖（效仿 desktopUninstall）。
				if (item.ok || result?.changed === true) {
					if (this.officialCache !== null) { try { this.officialCache.invalidate("desktop install"); } catch { /* 缓存失效失败不阻断 */ } }
					PACKAGE_CACHE.clear();
					clearReadmeIntroCache();
					DEPENDENCY_CACHE.at = 0;
					DEPENDENCY_CACHE.data = null;
					this.profileDeps = readProfileDeps(this.location);
				}
				// 1.3.2-rc.3：只在官方确认成功且确实落盘变化后记历史；撤销 = 经官方 removeBundle 移除「刚装的同包同版本」。
				if (item.ok && result?.changed === true) {
					const undo = item.packageName !== null && item.version !== null
						? { type: "official-steps", steps: [{ op: "remove-bundle", name: item.packageName, version: item.version }] }
						: null;
					await this.recordHistory(
						"install",
						`安装 ${item.packageName ?? normalized}${item.version === null ? "" : `@${item.version}`}（官方委托）`,
						undo === null ? "官方 pluginManager.installBundle；包名或版本未知，未提供一键撤销" : "官方 pluginManager.installBundle",
						undo,
						"ok"
					);
				}
				return item;
			});
		}

		/**
		 * 取消正在进行的安装（官方 cancelInstall(requestId)）。
		 * 注意：绝不走 serializeGuarded / serialize —— 安装本体会占住 mutationTail 数分钟，排队等待等于永远取消不了。
		 * 1.3.2-rc.2（B-1）：protectMethod 对 desktop 的 cancelInstall 绕过 await ready + 能力总闸
		 * （安装中官方持 package.json.lock 并 emit plugin-manager/operation started → view 为 locked/pending）。
		 * 所以这里自行校验：必须 desktop；packages=off 时拒绝（不依赖会随安装变成 locked 的 view.capabilities）。
		 */
		async cancelInstall(requestId) {
			const view = this.dd?.current?.();
			if (view?.form !== "desktop") {
				throw Object.assign(new Error("取消安装只在桌面宿主可用（由官方插件管理器提供）。"), { code: "desktop" });
			}
			let packagesOff = false;
			try {
				packagesOff = this.dd.snapshot().values?.packages === "off";
			} catch { /* 策略快照不可读时不当作 off（取消本身是安全动作） */ }
			if (packagesOff) {
				return { ok: false, status: "failed", message: "策略已关闭包操作（packages=off），不能取消安装。" };
			}
			const id = typeof requestId === "string" ? requestId.trim() : "";
			if (id === "") return cancelItem({ status: "not-running" });
			let manager;
			try {
				manager = this.desktopManager();
			} catch (error) {
				return { ok: false, status: "failed", message: describeThrown(error).message };
			}
			try {
				const outcome = await manager.cancelInstall(id);
				const item = cancelItem(outcome);
				this.log("cancelInstall", `[desktop delegated] ${id} -> ${item.status}`);
				return item;
			} catch (error) {
				this.log("desktopDelegate", `cancel ${id} failed: ${describeThrown(error).message}`);
				return { ok: false, status: "failed", message: describeThrown(error).message };
			}
		}
		//#endregion

		async setEnabled(entryId, enabled) {
			if (this.dd.current().form === "desktop") return await this.desktopSetEnabled(entryId, enabled);
			return await this.serializeGuarded(async () => {
				const entry = this.ctx.loader.resolve(entryId);
				const projected = this.project(entry);
				const previous = projected.enabled;
				// 1.2.0 E5：写 patch/清单之前留 profile 最小快照（同内容不重复；失败只记日志）。
				try {
					const { snapshotProfile } = await import("./profile-snapshot.mjs");
					snapshotProfile({ profileDir: this.location.directory, label: `setEnabled:${entryId}` });
				} catch (error) {
					this.log("profileSnapshot", `快照失败（不阻断）：${error instanceof Error ? error.message : String(error)}`);
				}
				const items = [await this.change(projected, enabled)];
				const item = items[0];
				this.log("setEnabled", `${entryId} -> ${enabled ? "enabled" : "disabled"} (${item.status})`);
				if (item.status === "changed" || item.status === "restart-required") {
					// 1.1.0：共用 profile 时把"两个引擎都要重启"说清楚（不能只说"重启后生效"）
					const hint = this.sharedProfileRestartHint();
					if (hint !== "") item.message = item.message === null || item.message === void 0 || item.message === "" ? hint : `${item.message}${hint}`;
					// 操作历史：可撤销（恢复之前期望状态）
					await this.recordHistory(
						"setEnabled",
						`${projected.configId} → ${enabled ? "启用" : "停用"}`,
						item.status === "restart-required" ? "运行期未收敛，重启后生效" : null,
						{ type: "patch-state", changes: [{ configId: projected.configId, moduleName: projected.moduleName, enabled: previous }] },
						"ok"
					);
				}
				return {
					enabled,
					items,
					snapshot: this.snapshot()
				};
			});
		}
		/** 清空本管理器写入的所有开关行（还原 cordis.patch.yml），供界面崩坏后自救。 */
		async resetToggles() {
			// 1.3.2-rc.2（C）：桌面形态 drydock 不直接改写 cordis.patch.yml —— 重置开关是 web 本地写路径，桌面一律拒绝。
			if (this.dd.current().form === "desktop") throw Object.assign(new Error("桌面形态不直接改写 cordis.patch.yml（重置开关仅 web 可用）；请在官方插件管理页启停条目。"), { code: "desktop" });
			return await this.serializeGuarded(async () => {
				const document = await readDocument(this.location.filename);
				const sequence = document.contents;
				if (!isSeq(sequence)) throw new Error(`${this.location.filename} must contain a YAML sequence of patches`);
				const remaining = sequence.items.filter((item) => {
					if (!isMap(item)) return true;
					const id = scalarString(item, "id");
					const name = scalarString(item, "name");
					if (id === void 0 && name === void 0) return true;
					return !isOwnedMarker(item.commentBefore);
				});
				const removed = sequence.items.length - remaining.length;
				if (removed > 0) {
					// 1.2.0 E5：重置开关写 patch 之前留 profile 最小快照（失败只记日志）。
					try {
						const { snapshotProfile } = await import("./profile-snapshot.mjs");
						snapshotProfile({ profileDir: this.location.directory, label: "resetToggles" });
					} catch (error) {
						this.log("profileSnapshot", `快照失败（不阻断）：${error instanceof Error ? error.message : String(error)}`);
					}
					// 撤销备份：原补丁文件
					const patchBackup = `${this.location.filename}.rescue-bak-${Date.now()}`;
					writeFileSync(patchBackup, readFileSync(this.location.filename, "utf8"), "utf8");
					document.contents.items = remaining;
					await atomicWrite(this.location.filename, String(document));
					await this.recordHistory(
						"reset-toggles",
						"重置全部开关",
						`清除 ${removed} 行管理器开关`,
						{ type: "restore-files", patch: patchBackup },
						"ok"
					);
					this.log("resetToggles", `removed ${removed} manager-owned rows`);
				} else {
					this.log("resetToggles", "nothing to reset");
				}
				return this.snapshot();
			});
		}
		/** 诊断：扫描加载失败/运行期错误的条目。 */
		diagnose() {
			const issues = [];
			for (const entry of this.ctx.loader.entries()) {
				if (entry.options.group) continue;
				const fiber = entry.fiber;
				const failed = fiber?.state === 3 || fiberErrorText(fiber, entry) !== null;
				if (!failed) continue;
				const p = this.project(entry);
				const spec = this.profileDeps[p.packageName];
				const canUninstall = spec !== void 0 && p.packageName !== SELF_MODULE;
				issues.push({
					entryId: p.entryId,
					configId: p.configId,
					moduleName: p.moduleName,
					phase: p.phase,
					error: p.error,
					suggestion: RESCUE_NEVER.has(p.configId) || p.configId === "drydock" ? "none" : "disable",
					canUninstall
				});
			}
			this.log("diagnose", `issues=${issues.length}`);
			return { issues, snapshot: this.snapshot() };
		}
		/** 救援隔离：强制禁用指定条目（绕过常规保护，仅排除救援保护条目）。 */
		async quarantine(entryIds) {
			if (this.dd.current().form === "desktop") return await this.desktopQuarantine(entryIds);
			return await this.serializeGuarded(async () => {
				const items = [];
				for (const entryId of entryIds ?? []) {
					let entry;
					try {
						entry = this.ctx.loader.resolve(entryId);
					} catch {
						items.push({ entryId, status: "skipped", message: "条目不存在。" });
						continue;
					}
					const p = this.project(entry);
					if (RESCUE_NEVER.has(p.configId)) {
						items.push({ entryId, status: "skipped", message: "救援保护条目，不可禁用。" });
						continue;
					}
					if (!p.enabled) {
						items.push({ entryId, status: "skipped", message: "已是禁用状态。" });
						continue;
					}
					try {
						await writeDesiredState(this.location, p.configId, p.moduleName, false);
						const settled = await this.waitFor(entryId, false);
						items.push({
							entryId,
							status: "disabled",
							message: settled.settled ? null : `禁用行已写入 ${PATCH_FILENAME}，运行期未在 ${this.settleTimeoutMs}ms 内收敛，重启 profile 后生效。`
						});
						await this.recordHistory(
							"quarantine",
							`隔离 ${p.configId}`,
							null,
							{ type: "patch-state", changes: [{ configId: p.configId, moduleName: p.moduleName, enabled: true }] },
							"ok"
						);
						this.log("quarantine", `disabled ${p.configId}`);
					} catch (error) {
						items.push({ entryId, status: "failed", message: error instanceof Error ? error.message : String(error) });
					}
				}
				return { items, snapshot: this.snapshot() };
			});
		}
		/**
		 * 1.3.2-rc.2（C）：桌面一键救援的安全分支（repairHarness 的 desktop 分支）。
		 * 不写 cordis.patch.yml、不 reset-toggles：只通过官方 setPluginEnabled(entryId,false) 隔离 diagnose() 报出的失败条目
		 * （保留 RESCUE_NEVER 保护集），清缓存；重启只给手动指引。
		 */
		async desktopRepairHarness() {
			return await this.serializeGuarded(async () => {
				const manager = this.desktopManager();
				const actions = [];
				const diag = this.diagnose();
				const issues = Array.isArray(diag?.issues) ? diag.issues : [];
				const labelOf = new Map();
				const targets = [];
				for (const issue of issues) {
					labelOf.set(issue.entryId, issue.configId ?? issue.entryId);
					if (RESCUE_NEVER.has(issue.configId)) {
						actions.push({ action: "skip", detail: `${issue.configId} 是救援保护条目，未自动禁用` });
						continue;
					}
					targets.push(issue.entryId);
				}
				const items = await this.desktopQuarantineEntries(manager, targets);
				for (const item of items) {
					const label = labelOf.get(item.entryId) ?? item.entryId;
					if (item.status === "disabled") actions.push({ action: "quarantine", detail: `已通过官方插件管理器禁用问题插件 ${label}（官方委托）` });
					else if (item.status === "skipped") actions.push({ action: "skip", detail: `${label}：${item.message ?? "已跳过"}` });
					else actions.push({ action: "quarantine", detail: `${label} 禁用失败：${item.message ?? "未知错误"}` });
				}
				if (items.some((item) => item.status === "disabled")) {
					if (this.officialCache !== null) { try { this.officialCache.invalidate("desktop repairHarness"); } catch { /* 忽略 */ } }
				}
				PACKAGE_CACHE.clear();
				clearReadmeIntroCache();
				VERSION_CACHE.clear();
				LATEST_CACHE.clear();
				DEPENDENCY_CACHE.at = 0;
				DEPENDENCY_CACHE.data = null;
				actions.push({ action: "clear-cache", detail: "已清空包/版本缓存" });
				this.profileDeps = readProfileDeps(this.location);
				const restartCommand = "请从系统托盘退出 DSH 桌面版后重新打开（drydock 不会结束或拉起 Electron）";
				actions.push({ action: "manual-restart", detail: restartCommand });
				this.log("repairHarness", `[desktop delegated] actions=${actions.length}`);
				return { actions, restartCommand, snapshot: this.snapshot() };
			});
		}
		/** 一键救援：重置管理器行 + 隔离全部失败条目 + 清缓存。 */
		async repairHarness() {
			// 1.3.2-rc.2（C）：桌面形态改走安全分支（不写 patch、不杀/拉 Electron）。
			if (this.dd.current().form === "desktop") return await this.desktopRepairHarness();
			return await this.serializeGuarded(async () => {
				const actions = [];
				// 1) 重置所有管理器写入的开关行
				const document = await readDocument(this.location.filename);
				const sequence = document.contents;
				if (isSeq(sequence)) {
					const remaining = sequence.items.filter((item) => {
						if (!isMap(item)) return true;
						const id = scalarString(item, "id");
						const name = scalarString(item, "name");
						if (id === void 0 && name === void 0) return true;
						return !isOwnedMarker(item.commentBefore);
					});
					const removed = sequence.items.length - remaining.length;
					if (removed > 0) {
						document.contents.items = remaining;
						await atomicWrite(this.location.filename, String(document));
						actions.push({ action: "reset-toggles", detail: `清除了 ${removed} 条管理器开关行` });
					}
				}
				// 2) 隔离所有失败条目（用户显式点「一键救援」，因此保留 RESCUE_NEVER 之外的宽授权；
				//    自动隔离路径见 canAutoQuarantine()，那里有完整保护集）
				const failed = [];
				for (const entry of this.ctx.loader.entries()) {
					if (entry.options.group) continue;
					const fiber = entry.fiber;
					if (fiber?.state !== 3 && fiberErrorText(fiber, entry) === null) continue;
					const p = this.project(entry);
					if (p.enabled && !RESCUE_NEVER.has(p.configId)) failed.push(p);
				}
				for (const p of failed) {
					try {
						await writeDesiredState(this.location, p.configId, p.moduleName, false);
						actions.push({ action: "quarantine", detail: `禁用了问题插件 ${p.configId}` });
						this.log("repairHarness", `quarantined ${p.configId}`);
					} catch (error) {
						actions.push({ action: "quarantine", detail: `${p.configId} 禁用失败: ${error instanceof Error ? error.message : String(error)}` });
					}
				}
				// 3) 清缓存
				PACKAGE_CACHE.clear();
				clearReadmeIntroCache();
				VERSION_CACHE.clear();
				LATEST_CACHE.clear();
				DEPENDENCY_CACHE.at = 0;
				DEPENDENCY_CACHE.data = null;
				actions.push({ action: "clear-cache", detail: "已清空包/版本缓存" });
				this.profileDeps = readProfileDeps(this.location);
				this.log("repairHarness", `actions=${actions.length}`);
				return { actions, restartCommand: "dsh web", snapshot: this.snapshot() };
			});
		}
		/**
		 * 1.3.1-rc.2：读实时 Agent 注册表（不是 sessions 文件）。只有能完整读出每个 Agent 的
		 * 合法状态才算 idle/active；读不到当作 unsupported（兼容旧宿主），读坏则 unknown（fail-closed）。
		 */
		agentSessionStatus() {
			// 旧宿主/最小测试外壳可能连 ctx.get 都没有：这是“没有该能力”，不是读坏了注册表。
			if (typeof this.ctx?.get !== "function") {
				return { state: "unsupported", sessions: [], canInterrupt: false, reason: "当前宿主未提供可读的 Agent 注册表。" };
			}
			let agents;
			try {
				agents = this.ctx.get("agents");
			} catch (error) {
				return { state: "unknown", sessions: [], canInterrupt: false, reason: error instanceof Error ? error.message : String(error) };
			}
			if (agents === null || agents === void 0 || typeof agents.list !== "function") {
				return { state: "unsupported", sessions: [], canInterrupt: false, reason: "当前宿主未提供可读的 Agent 注册表。" };
			}
			try {
				const all = agents.list();
				if (!Array.isArray(all)) throw new Error("Agent 注册表返回了非数组结果。");
				const sessions = [];
				let canInterrupt = true;
				for (const agent of all) {
					if (!agent || typeof agent !== "object" || typeof agent.id !== "string" || (agent.status !== "idle" && agent.status !== "running")) {
						throw new Error("Agent 注册表返回了无法识别的条目。");
					}
					if (agent.status !== "running") continue;
					const ready = typeof agent.cancel === "function" && typeof agent.whenIdle === "function";
					canInterrupt = canInterrupt && ready;
					sessions.push({ id: agent.id });
				}
				return sessions.length === 0
					? { state: "idle", sessions: [], canInterrupt: true, reason: null }
					: { state: "active", sessions, canInterrupt, reason: null };
			} catch (error) {
				return { state: "unknown", sessions: [], canInterrupt: false, reason: error instanceof Error ? error.message : String(error) };
			}
		}
		/** 服务端复查，防止前端弹窗与真正写入之间刚启动的新会话被静默打断。 */
		assertAgentSessionsIdle() {
			const status = this.agentSessionStatus();
			if (status.state === "idle" || status.state === "unsupported") return;
			const code = status.state === "active" ? "agent-sessions-active" : "agent-sessions-unknown";
			const message = status.state === "active"
				? `当前有 ${status.sessions.length} 个 Agent 会话仍在运行，请先在管理器中选择等待或强制打断。`
				: `无法确认当前 Agent 会话是否空闲（${status.reason ?? "状态未知"}），已暂缓操作。`;
			throw Object.assign(new Error(message), { code });
		}
		serializeGuarded(operation) {
			return this.serialize(async () => {
				this.assertAgentSessionsIdle();
				return await operation();
			});
		}
		/** 与用户点「停止」一致：cancel({kind:"user"}) 取消当前活动并默认清空排队/steering，让 Agent 收敛到 idle。 */
		async interruptAgentSessions() {
			const before = this.agentSessionStatus();
			if (before.state === "idle") return { interrupted: [], remaining: [], state: "idle", reason: null };
			if (before.state === "unsupported") return { interrupted: [], remaining: [], state: "unsupported", reason: before.reason };
			if (before.state === "unknown") throw Object.assign(new Error(`无法确认当前 Agent 会话列表：${before.reason ?? "状态未知"}`), { code: "agent-sessions-unknown" });
			const agents = this.ctx.get("agents");
			const live = agents.list();
			const running = live.filter((agent) => agent.id !== void 0 && agent.status === "running");
			const errors = [];
			for (const agent of running) {
				if (typeof agent.cancel !== "function" || typeof agent.whenIdle !== "function") {
					errors.push(`${agent.id}: 当前 Agent 不支持取消`);
					continue;
				}
				try {
					agent.cancel({ kind: "user" });
				} catch (error) {
					errors.push(`${agent.id}: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
			// whenIdle 等的是整个 Agent（包括替换轮次/维护任务），只给有限等待，避免取消后界面悬住。
			const settle = Promise.allSettled(running.filter((agent) => typeof agent.whenIdle === "function").map((agent) => Promise.resolve().then(() => agent.whenIdle()).catch(() => {})));
			await Promise.race([settle, new Promise((resolve) => setTimeout(resolve, 8000))]);
			const after = this.agentSessionStatus();
			if (after.state === "unknown") throw Object.assign(new Error(`打断后无法确认 Agent 状态：${after.reason ?? "状态未知"}`), { code: "agent-sessions-unknown" });
			const remaining = after.sessions.map((session) => session.id);
			const interrupted = before.sessions.map((session) => session.id).filter((id) => !remaining.includes(id));
			const reason = errors.length > 0 ? errors.join("；") : after.state === "active" ? "部分会话在等待期内仍未结束，请再次确认。" : null;
			return { interrupted, remaining, state: after.state, reason };
		}
		/** 重启引擎：生成过渡脚本 → 旧进程退出 → 过渡脚本 2 秒后拉起新实例。 */
		async restartHarness() {
			// 1.3.2-rc.2（C）：桌面应用由 DSH 托管 —— drydock 不 spawn 过渡脚本、不 process.exit、不拉起 Electron，只给手动指引。
			if (this.dd.current().form === "desktop") {
				return {
					accepted: false,
					message: "桌面应用由 DSH 托管：请从系统托盘退出后重新打开 DSH 桌面版（drydock 不会结束或拉起 Electron）。",
					manual: true
				};
			}
			this.assertAgentSessionsIdle();
			const tmp = join(tmpdir(), `dsh-restart-${process.pid}-${randomUUID()}.cjs`);
			const argv = process.argv.slice(1).map((arg) => String(arg));
			const bridge = `
const { spawn } = require("node:child_process");
setTimeout(() => {
  const child = spawn(process.execPath, ${JSON.stringify(argv)}, { detached: true, stdio: "ignore", cwd: ${JSON.stringify(process.cwd())}, env: process.env, windowsHide: true });
  child.unref();
  process.exit(0);
}, 2000);
`;
			try {
				writeFileSync(tmp, bridge, "utf8");
				const child = spawn(process.execPath, [tmp], { detached: true, stdio: "ignore", windowsHide: true });
				child.unref();
				this.log("restartHarness", `bridge ${tmp} spawned; exiting in 500ms`);
				setTimeout(() => {
					try {
						unlinkSync(tmp);
					} catch {
						// 忽略清理失败
					}
					process.exit(0);
				}, 500);
				return { accepted: true, message: "引擎正在重启：当前进程将退出，新实例约 2 秒后启动。若浏览器断连，请稍后刷新页面。" };
			} catch (error) {
				return { accepted: false, message: error instanceof Error ? error.message : String(error) };
			}
		}
		//#region 事务化卸载（备份 → 删除 → 校验 → 回滚）+ 卸载影响预览 + 操作历史/撤销
		/** 单个包卸载影响预览（依赖它的插件 + 受影响的 loader 条目 + 归档开关行 + P1-4 体检）。 */
		async uninstallPreviewOne(packageName) {
			const spec = this.profileDeps[packageName];
			const registry = reverseDependencyMap(this.location);
			const dependents = (registry.get(packageName) ?? [])
				// `dsh.recommendedDeps` 是可选推荐依赖：只在体检里提示，不进级联卸载清单
				.filter((d) => d.type !== "dsh.recommendedDeps")
				.map((d) => ({ packageName: d.packageName, type: d.type, spec: d.spec }));
			const affectedEntries = [];
			for (const entry of this.ctx.loader.entries()) {
				if (entry.options.group) continue;
				if (packageRoot(entry.options.name) !== packageName) continue;
				affectedEntries.push({
					configId: entry.options.id,
					moduleName: entry.options.name,
					enabled: !entry.disabled
				});
			}
			let patchRows = 0;
			if (affectedEntries.length > 0) {
				patchRows = await this.countPatchRowsForPackages([packageName]);
			}
			const inBundles = ((this.readManifestNow()?.dsh?.profile?.bundles) ?? []).includes(packageName);
			const impact = await this.uninstallImpactChecks(packageName, affectedEntries);
			return {
				packageName,
				spec: spec ?? null,
				inBundles,
				patchRows,
				affectedEntries,
				dependents,
				isSelf: packageName === SELF_MODULE,
				checks: impact.checks,
				verdict: impact.verdict,
				verdictReason: impact.verdictReason,
				// v0.8：file:/link: 本地包也支持事务化卸载（file: vendor tgz 是常见的安装方式）。
				// L9：管理器自身也可卸载 —— 卸载前会先清理开机自启（cleanupOwnAutostart）。
				canUninstall: spec !== void 0
			};
		}
		/** 卸载影响预览：卸载前展示影响范围（依赖断裂/条目移除/开关行清理 + 三类体检）。 */
		uninstallPreview(packageNames) {
			return this.serialize(async () => {
				const packages = [];
				for (const packageName of packageNames ?? []) {
					packages.push(await this.uninstallPreviewOne(packageName));
				}
				return { packages };
			});
		}
		/**
		 * P1-4 卸载前体检（全部只读，不修改 profile 任何文件）：
		 *  1) 兄弟插件依赖断裂 —— 依赖该包的已装插件（dependencies/peerDependencies 命中 = 高风险；
		 *     依赖方自己也被别的包依赖、或在可选/推荐依赖里出现时降级）
		 *  2) cordis.patch.yml 残留 —— 与被卸载包关联的开关行 / 行 id / `insert:` 行（只提示，绝不自动删除）
		 *  3) 重复 service provider / 端口 —— 卸载后仍有其它插件声明同一 service/端口（信息级，不阻断）
		 * 返回 { checks, verdict, verdictReason }，verdict = risky(有风险) / caution(需注意) / safe(安全)。
		 */
		async uninstallImpactChecks(packageName, affectedEntries) {
			const checks = [];
			const push = (id, severity, title, detail) => checks.push({ id, severity, title, detail });
			const moduleNames = new Set([packageName]);
			for (const entry of affectedEntries ?? []) moduleNames.add(entry.moduleName);

			// —— 检查 1：兄弟插件依赖断裂 ——
			const registry = reverseDependencyMap(this.location);
			const siblings = new Set(Object.keys(this.profileDeps));
			for (const dependent of registry.get(packageName) ?? []) {
				if (dependent.packageName === packageName) continue;
				const notes = [];
				let severity = dependent.type === "dependencies" || dependent.type === "peerDependencies" ? "high" : "warning";
				if (!siblings.has(dependent.packageName)) {
					if (severity === "high") severity = "warning";
					notes.push("不是 profile 直装插件（传递依赖）");
				}
				const others = (registry.get(dependent.packageName) ?? [])
					.filter((edge) => edge.packageName !== dependent.packageName && edge.packageName !== packageName);
				if (others.length > 0) {
					severity = severity === "high" ? "warning" : "info";
					notes.push(`该插件同时被 ${[...new Set(others.map((edge) => edge.packageName))].join("、")} 依赖`);
				}
				if (dependent.type === "dsh.recommendedDeps") notes.push("推荐依赖（非必需）");
				else if (dependent.type === "optionalDependencies") notes.push("可选依赖（缺失不阻塞）");
				push(
					"dependency-break",
					severity,
					`${dependent.packageName} 依赖 ${packageName}`,
					`${dependent.packageName} 在 ${dependent.type} 里声明了 ${packageName}@${dependent.spec}${notes.length > 0 ? `；${notes.join("；")}` : ""}。`
				);
			}

			// —— 检查 2：cordis.patch.yml 残留（只读提示，绝不自动删除） ——
			for (const residue of await this.patchResiduesFor(packageName, moduleNames)) {
				push("patch-residue", "warning", `patch 残留：${residue}`, `${PATCH_FILENAME} 里仍有与 ${packageName} 关联的条目（${residue}）。卸载只会清掉管理器自己写的开关行，这一条需要你确认后手动处理。`);
			}

			// —— 检查 3：重复 service provider / 端口（信息级；唯一 provider 反向提示） ——
			const declarations = this.pluginDeclarationsOf(packageName);
			const others = Object.keys(this.profileDeps)
				.filter((name) => name !== packageName)
				.map((name) => ({ name, ...this.pluginDeclarationsOf(name) }));
			for (const service of declarations.services) {
				const holders = others.filter((other) => other.services.includes(service)).map((other) => other.name);
				if (holders.length > 0) {
					push("duplicate-service", "info", `重复 service：${service}`, `卸载后仍有 ${holders.join("、")} 声明同一 service「${service}」（多个 provider 会互相覆盖，请确认谁该持有它）。`);
				} else {
					push("unique-service", "warning", `唯一 service provider：${service}`, `该包是 service「${service}」的唯一声明者，卸载后没有其它插件提供；依赖该服务的插件会失效。`);
				}
			}
			for (const port of declarations.ports) {
				const holders = others.filter((other) => other.ports.includes(port)).map((other) => other.name);
				if (holders.length > 0) {
					push("duplicate-port", "info", `重复端口：${port}`, `卸载后仍有 ${holders.join("、")} 声明同一端口 ${port}（会争抢监听，请确认保留哪一个）。`);
				} else {
					push("unique-port", "warning", `唯一端口声明：${port}`, `端口 ${port} 只有该包声明，卸载后不再有插件占用它。`);
				}
			}

			// —— 管理器自身：提示卸载前会清理开机自启（L9） ——
			if (packageName === SELF_MODULE) {
				push(
					"self-uninstall",
					"warning",
					"将被卸载的是管理器自身",
					"卸载前会先调用包内 bin/open-boot.mjs --uninstall 清理开机自启（停本 profile 守护 → 删 HKCU Run 的 DSHWeb* 值 → 删 open-boot-*.vbs → 清 .open-boot.pid）；清理失败或超时不阻断卸载，结果会写进卸载报告与操作历史。"
				);
			}

			const highs = checks.filter((check) => check.severity === "high");
			const warnings = checks.filter((check) => check.severity === "warning");
			const infos = checks.filter((check) => check.severity === "info");
			const verdict = highs.length > 0 ? "risky" : warnings.length > 0 ? "caution" : "safe";
			const parts = [];
			if (highs.length > 0) parts.push(`${highs.length} 项高风险`);
			if (warnings.length > 0) parts.push(`${warnings.length} 项提示`);
			if (infos.length > 0) parts.push(`${infos.length} 项信息`);
			const verdictReason = parts.length === 0
				? `已核对 ${moduleNames.size} 个关联条目与 ${(registry.get(packageName) ?? []).length} 个依赖方：没有依赖断裂、补丁残留或 service/端口冲突。`
				: `体检发现 ${parts.join("、")}：${[...highs, ...warnings].map((check) => check.title).slice(0, 2).join("；") || "见下方明细"}。`;
			return { checks, verdict, verdictReason };
		}
		/**
		 * P1-4 检查 2：profile 补丁文件里与被卸载包关联、但**不在管理器管理范围**的残留条目。
		 * 只读：解析失败直接返回空（由「启动前自检」负责报告 YAML 问题），任何情况下都不写文件。
		 */
		async patchResiduesFor(packageName, moduleNames) {
			const residues = [];
			const patchPath = join(this.location.directory, PATCH_FILENAME);
			if (!existsSync(patchPath)) return residues;
			let document;
			try {
				document = await readDocument(patchPath);
			} catch {
				return residues;
			}
			const sequence = document.contents;
			if (!isSeq(sequence)) return residues;
			// id 归属判定：显式等于包名/模块名，或 id 里含包名短名（如 `drydock`）
			const shortName = packageName.startsWith("@") ? packageName.split("/").slice(0, 2).join("/") : packageName.split("/")[0];
			const relatedId = (id) => {
				if (typeof id !== "string" || id === "") return false;
				if (id === packageName || moduleNames.has(id)) return true;
				return shortName !== "" && id.includes(shortName);
			};
			const describeInsert = (item) => {
				if (!isMap(item)) return typeof item === "string" ? `insert: ${item}` : null;
				const id = scalarString(item, "id");
				const name = scalarString(item, "name");
				if ((name !== void 0 && moduleNames.has(name)) || relatedId(id)) {
					return `insert: ${[id === void 0 ? null : `id=${id}`, name === void 0 ? null : `name=${name}`].filter(Boolean).join(" ")}`;
				}
				return null;
			};
			for (const item of sequence.items) {
				if (!isMap(item)) continue;
				const id = scalarString(item, "id");
				const name = scalarString(item, "name");
				const owned = isOwnedMarker(item.commentBefore);
				// 管理器自己写的开关行会被事务化卸载自动清理 —— 不算残留
				if (owned) continue;
				const related = (name !== void 0 && moduleNames.has(name)) || relatedId(id);
				if (related) residues.push(`开关行 ${[id === void 0 ? null : `id=${id}`, name === void 0 ? null : `name=${name}`].filter(Boolean).join(" ")}`);
				const insert = item.get("insert");
				const insertItems = isSeq(insert) ? insert.items : insert === void 0 || insert === null ? [] : [insert];
				for (const entry of insertItems) {
					const text = describeInsert(entry);
					if (text !== null) residues.push(text);
				}
			}
			return residues;
		}
		/** P1-4 检查 3：读取某个已装插件的 service / 端口声明（package.json 元数据 + 其 loader 条目配置）。只读。 */
		pluginDeclarationsOf(packageName) {
			let manifest = null;
			try {
				manifest = JSON.parse(readFileSync(join(this.location.directory, "node_modules", packageName, "package.json"), "utf8"));
			} catch {
				manifest = null;
			}
			const configs = [];
			for (const entry of this.ctx.loader.entries()) {
				if (entry.options.group) continue;
				if (packageRoot(entry.options.name) !== packageName) continue;
				const config = entry.options.config;
				if (config !== null && typeof config === "object") configs.push(config);
			}
			return pluginDeclarations(manifest, configs);
		}
		//#endregion
		//#region L9 卸载管理器自身前的开机自启清理
		/** 管理器包目录：默认由 `lib/index.js` 反推（源码与安装布局一致），测试可用 selfPackageDir 注入桩。 */
		ownPackageDirectory() {
			if (this.selfPackageDir !== null) return this.selfPackageDir;
			try {
				return dirname(dirname(fileURLToPath(import.meta.url)));
			} catch {
				return null;
			}
		}
		/**
		 * L9 内部：跑一次 `open-boot.mjs --uninstall`。
		 * `capture=true` 用管道收集输出（写进报告）；受限环境（沙箱禁止管道 stdio）退化为 `stdio: "ignore"`。
		 * 返回 `{ code, tail, spawnError, spawnFailed, timedOut }`；`spawnFailed=true` 表示进程从未启动
		 * （与 spawnPnpm 同一判定：同步抛出 / `spawn` 事件之前的 error 才算「没起来」，重试无副作用）。
		 */
		runOwnUninstall(args, capture) {
			return new Promise((resolve) => {
				let child;
				let settled = false;
				let tail = "";
				let started = false;
				const done = (result) => {
					if (settled) return;
					settled = true;
					resolve(result);
				};
				try {
					// cwd 用 profile 目录（稳定路径）：绝不把 cwd 设在包目录，避免卸载时锁住包目录（审计 L2）
					child = spawn(process.execPath, args, {
						cwd: this.location.directory,
						windowsHide: true,
						stdio: capture ? ["ignore", "pipe", "pipe"] : "ignore",
						env: { ...process.env, NO_COLOR: "1" }
					});
				} catch (error) {
					done({ code: null, tail: "", spawnError: error, spawnFailed: true, timedOut: false });
					return;
				}
				const timer = setTimeout(() => {
					try { child.kill(); } catch { /* 已被回收 */ }
					done({ code: null, tail, spawnError: null, spawnFailed: false, timedOut: true });
				}, this.autostartTimeoutMs);
				child.on("spawn", () => {
					started = true;
				});
				const collect = (chunk) => {
					tail = (tail + String(chunk)).slice(-600);
				};
				child.stdout?.on("data", collect);
				child.stderr?.on("data", collect);
				child.on("error", (error) => {
					clearTimeout(timer);
					done({ code: null, tail, spawnError: error, spawnFailed: !started, timedOut: false });
				});
				child.on("close", (code) => {
					clearTimeout(timer);
					done({ code: code ?? -1, tail, spawnError: null, spawnFailed: false, timedOut: false });
				});
			});
		}
		/**
		 * L9：卸载**管理器自身**前，先清掉启动器写下的开机自启痕迹。
		 *
		 * 调用包内冻结 CLI：`node <包目录>/bin/open-boot.mjs --uninstall --profile <profile>`（默认 20s 超时）。
		 * 契约：exit 0 = 完成（含无可清理项）；非 0 = 失败；超时则终止子进程。
		 * **失败/超时不阻断卸载**，三种结果都写进卸载报告与操作历史。
		 * 老版本包内没有该子命令（0.9.0 及更早只有 `--uninstall-autostart`）时跳过并注明。
		 *
		 * 受限环境退化（与 spawnPnpm 同款约定）：先走管道捕获；仅当 `spawnFailed`
		 * （进程从未启动，无副作用）时用 `stdio: "ignore"` 重试一次，并在报告消息里注明「受限环境无法
		 * 捕获输出，仅按退出码判定」——因此「失败/超时」在两种环境下面口径一致（只按退出码/超时判定）。
		 * 三种结果都不会阻断卸载；测试覆盖见 test-integration.mjs 段 15（分支①~⑤ + 级联 + 次序证据）。
		 */
		async cleanupOwnAutostart() {
			const skipped = (message) => ({ status: "skipped", exitCode: null, message, command: null });
			const directory = this.ownPackageDirectory();
			if (directory === null) return skipped("无法定位管理器包目录，跳过开机自启清理（可手动执行 dsh-drydock --uninstall）。");
			const script = join(directory, "bin", "open-boot.mjs");
			if (!existsSync(script)) return skipped(`包内没有 bin/open-boot.mjs（旧版本），跳过开机自启清理：${script}`);
			let source = "";
			try {
				source = readFileSync(script, "utf8");
			} catch {
				source = "";
			}
			// 能力探测：脚本里必须声明 `--uninstall` 子命令（`--uninstall-autostart` 不算）。
			// 老版本启动器不支持该子命令，直接调用可能被当成未知参数 → 宁可跳过并在报告里注明。
			if (!/--uninstall(?!-)/.test(source)) {
				return skipped(`包内启动器不支持 --uninstall（旧版本），跳过开机自启清理：${script}`);
			}
			const args = [script, "--uninstall", "--profile", this.location.directory];
			const command = `${process.execPath} ${args.join(" ")}`;
			let degraded = "";
			let attempt = await this.runOwnUninstall(args, true);
			if (attempt.spawnFailed === true) {
				// 受限环境（沙箱禁止管道 stdio）→ 进程从未启动，无副作用，退化为不捕获输出重试一次
				degraded = "（受限环境无法捕获输出，仅按退出码判定）";
				attempt = await this.runOwnUninstall(args, false);
			}
			if (attempt.spawnError !== null) {
				const reason = attempt.spawnError instanceof Error ? attempt.spawnError.message : String(attempt.spawnError);
				return { status: "failed", exitCode: null, message: `调起失败（卸载继续）：${reason}${degraded}`, command };
			}
			const summary = attempt.tail.trim().split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(-3).join(" / ");
			if (attempt.timedOut === true) {
				return { status: "timeout", exitCode: null, message: `超过 ${this.autostartTimeoutMs}ms 未返回，已终止（卸载继续）。`, command };
			}
			if (attempt.code === 0) {
				return { status: "cleaned", exitCode: 0, message: `开机自启已清理（exit 0）${degraded}${summary === "" ? "" : `：${summary}`}`, command };
			}
			return { status: "failed", exitCode: attempt.code, message: `清理未成功（exit ${attempt.code}，不影响卸载）${degraded}${summary === "" ? "" : `：${summary}`}`, command };
		}
		//#endregion
		/** 读取当前 profile package.json（容错返回 null）。 */
		readManifestNow() {
			try {
				return JSON.parse(readFileSync(join(this.location.directory, "package.json"), "utf8"));
			} catch {
				return null;
			}
		}
		/** 统计某包对应的管理器开关行数（按模块名归属）。 */
		async countPatchRowsForPackages(packageNames) {
			const modules = new Set();
			for (const entry of this.ctx.loader.entries()) {
				if (entry.options.group) continue;
				if (packageNames.includes(packageRoot(entry.options.name))) modules.add(entry.options.name);
			}
			const document = await readDocument(this.location.filename);
			const sequence = document.contents;
			if (!isSeq(sequence)) return 0;
			return sequence.items.filter((item) => {
				if (!isMap(item)) return false;
				if (!isOwnedMarker(item.commentBefore)) return false;
				const name = scalarString(item, "name");
				return name !== void 0 && modules.has(name);
			}).length;
		}
		/** 卸后校验：bundles 可解析性 + patch 可解析性（与 verifyProfile 同一逻辑）。 */
		verifyProfileNow() {
			const issues = [];
			const manifestPath = join(this.location.directory, "package.json");
			let manifest;
			try {
				manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
			} catch (error) {
				return { ok: false, issues: [{ kind: "manifest", name: "package.json", reason: `无法解析: ${error instanceof Error ? error.message : String(error)}` }] };
			}
			const bundles = manifest?.dsh?.profile?.bundles ?? [];
			const patchPath = join(this.location.directory, PATCH_FILENAME);
			const patchText = existsSync(patchPath) ? readFileSync(patchPath, "utf8") : null;
			// 已被 patch 隔离（disabled: true）的 bundle 不算问题：loader 会跳过它们，引擎仍可启动。
			// 与 lib/preflight.mjs 的 verifyProfile 同口径（桌面救援卡片曾把已被隔离的 bundle 仍报成「引擎将无法启动」）。
			const quarantined = new Set();
			if (patchText !== null) {
				try {
					const patchSeq = parseDocument(patchText).toJS?.();
					if (Array.isArray(patchSeq)) {
						for (const item of patchSeq) {
							if (item !== null && typeof item === "object" && item.disabled === true && typeof item.name === "string") quarantined.add(item.name);
						}
					}
				} catch { /* patch 解析失败由下方统一报告 */ }
			}
			for (const bundle of bundles) {
				if (quarantined.has(bundle)) continue;
				if (!resolveBundleExportsPatch(bundle, this.baseUrl, this.location.directory)) {
					issues.push({ kind: "bundle", name: bundle, reason: "bundle 不可解析（包未安装或未声明 dsh.bundle），引擎将无法启动。" });
				}
			}
			if (patchText !== null) {
				// parseDocument 收集错误不抛异常；不能在此用 require("yaml")（host bundle 无 require）
				const doc = parseDocument(patchText);
				if (doc.errors.length > 0) {
					issues.push({ kind: "patch", name: PATCH_FILENAME, reason: `YAML 解析失败: ${doc.errors.map((e) => e.message).join("; ")}` });
				} else if (!Array.isArray(doc.toJS())) {
					issues.push({ kind: "patch", name: PATCH_FILENAME, reason: "不是顶层数组（boot 会失败）。" });
				}
			}
			return { ok: issues.length === 0, issues };
		}
		/** 一次卸载的移除计划（主目标 + cascade 时直接依赖它的可卸载包）；顺序与 uninstallOne 一致。 */
		uninstallRemovalPlan(packageNames, cascade) {
			const plan = [];
			for (const packageName of packageNames ?? []) {
				const own = [packageName];
				const spec = this.profileDeps?.[packageName];
				if (spec === undefined) continue;
				if (cascade === true) {
					const registry = reverseDependencyMap(this.location);
					for (const dependent of registry.get(packageName) ?? []) {
						if (dependent.type === "dsh.recommendedDeps") continue;
						const depSpec = this.profileDeps[dependent.packageName];
						if (depSpec !== undefined && !own.includes(dependent.packageName)) own.push(dependent.packageName);
					}
				}
				for (const name of own) if (!plan.includes(name)) plan.push(name);
			}
			return plan;
		}
		/** 卸载预演通过的硬闸门（Web）：要求每个包都有一条「同移除计划（含 cascade 展开）+ 未过期」的通过记录。 */
		uninstallRehearsalGate(packageNames, removalPlan) {
			if (!(this.uninstallRehearsalPasses instanceof Map)) this.uninstallRehearsalPasses = new Map();
			const ttl = Number.isFinite(this.uninstallRehearsalPassTtlMs) ? this.uninstallRehearsalPassTtlMs : 600000;
			for (const name of packageNames) {
				const pass = this.uninstallRehearsalPasses.get(name);
				const fresh = pass !== undefined && Number.isFinite(pass.at) && Date.now() - pass.at <= ttl;
				const samePlan = fresh && Array.isArray(pass.plan) && pass.plan.length === removalPlan.length && [...removalPlan].sort().every((item, i) => [...pass.plan].sort()[i] === item);
				if (!samePlan) {
					const why = pass === undefined ? "还没有通过隔离卸载预演" : !fresh ? "卸载预演记录已过期" : "卸载范围（级联选项）与已通过预演时不一致";
					return { ok: false, message: `未通过隔离卸载预演（${why}）：请先在「卸载」弹窗里点「预演卸载」，隔离环境移除并校验通过后再确认卸载；drydock 不会跳过预演直接卸载。` };
				}
			}
			return { ok: true };
		}
		/** 登记一次已通过的卸载预演（只由 preflight 通过时写入；内存态 —— 宿主重启后须重新预演）。 */
		recordUninstallRehearsalPass(packageName, plan, at = Date.now()) {
			if (!(this.uninstallRehearsalPasses instanceof Map)) this.uninstallRehearsalPasses = new Map();
			this.uninstallRehearsalPasses.set(packageName, { plan: [...plan], at });
		}
		/** 状态投影用的「通过时间」：`runShadowBootTest` 写 state.passedAt（= 通过时刻），闸门用同一时间戳判过期。 */
		passedAtOf(state) {
			return Number.isFinite(state?.passedAt) ? state.passedAt : Date.now();
		}
		/** 卸载成功后消耗预演通过记录（一次性：下一轮卸载必须重新预演）。 */
		consumeUninstallRehearsalPass(packageName) {
			if (this.uninstallRehearsalPasses instanceof Map) this.uninstallRehearsalPasses.delete(packageName);
		}
		/**
		 * 事务化卸载（v0.8 建议一/六）：
		 * 1) 备份 package.json + cordis.patch.yml（.rescue-bak-<ts>）
		 * 2) 删除：仅目标包（+可选级联依赖它的可卸载包）与对应的 bundles/补丁行
		 * 3) 校验：verifyProfileNow（bundle 可解析 + patch 可解析）
		 * 4) 回滚：任一步失败 → 恢复备份 + pnpm add 还原依赖
		 * 5) 残留：Windows 文件锁删除失败的目录 → pendingRemovals，下次启动重试
		 * options.cascade=true 时级联卸载依赖该包的可卸载包。
		 */
		uninstallPackages(packageNames, options) {
			if (this.dd.current().form === "desktop") return this.desktopUninstall(packageNames, options);
			return this.serializeGuarded(async () => {
				const cascade = options?.cascade === true;
				const names = Array.isArray(packageNames) ? packageNames.filter((name) => typeof name === "string" && name !== "") : [];
				// 1.3.2：预演推广到卸载 —— Web 形态真正卸载前必须有「同目标 + 同 cascade」的隔离卸载预演通过记录
				// （且未过期）；客户端不是唯一防线，直接调 RPC 跳过预演同样在这里被拒。
				// 管理器自身（SELF_MODULE）不支持在线预演，保留既有卸载路径（3081 可用，按 id 直接卸会先清自启）。
				const gateChecked = names.filter((name) => name !== SELF_MODULE && this.profileDeps?.[name] !== undefined);
				if (gateChecked.length > 0) {
					const gate = this.uninstallRehearsalGate(gateChecked, this.uninstallRemovalPlan(gateChecked, cascade));
					if (!gate.ok) {
						this.log("uninstallPackages", `blocked: rehearsal required (${gate.message})`);
						// 1.3.2：即使同一请求里混有管理器自身或其他包，整批拒绝（不部分执行）。
						return { items: names.map((name) => ({ packageName: name, status: "rehearsal-required", code: "rehearsal-required", message: gate.message, affectedEntries: [], removedPatchRows: 0, dependentPackages: [], verifyOk: null, residuals: [], backupPath: null, bundlePath: null, isSelf: name === SELF_MODULE, autostartCleanup: null })), snapshot: this.snapshot() };
					}
				}
				const items = [];
				for (const packageName of packageNames ?? []) {
					items.push(await this.uninstallOne(packageName, cascade));
				}
				// 1.3.2：真正卸完 → 消耗预演通过记录（一次性；下一轮卸载必须重新预演）。
				for (const item of items) if (item?.status === "removed") this.consumeUninstallRehearsalPass(item.packageName);
				PACKAGE_CACHE.clear();
				clearReadmeIntroCache();
				DEPENDENCY_CACHE.at = 0;
				DEPENDENCY_CACHE.data = null;
				this.profileDeps = readProfileDeps(this.location);
				await writeSidecarState(this.location, this.sidecar);
				return { items, snapshot: this.snapshot() };
			});
		}
		/** 单个包的事务化卸载。 */
		async uninstallOne(packageName, cascade) {
			const spec = this.profileDeps[packageName];
			const notManaged = () => ({
				packageName,
				status: "not-managed",
				message: "不是本 profile 的依赖，无法卸载。",
				affectedEntries: [],
				removedPatchRows: 0,
				dependentPackages: [],
				verifyOk: null,
				residuals: [],
				backupPath: null,
				bundlePath: null,
				isSelf: packageName === SELF_MODULE,
				autostartCleanup: null
			});
			if (spec === void 0) return notManaged();
			const removal = [packageName];
			if (cascade) {
				// L9：级联也可能把管理器自身带走（管理器依赖目标包时），此时同样要先清理开机自启
				for (const dependent of (await this.uninstallPreviewOne(packageName)).dependents) {
					const depSpec = this.profileDeps[dependent.packageName];
					if (depSpec !== void 0) removal.push(dependent.packageName);
				}
			}
			const dependentPackages = removal.slice(1);
			const isSelf = removal.includes(SELF_MODULE);
			// 1.2.0 E5：卸载写清单之前留 profile 最小快照（同内容不重复；失败只记日志）。
			try {
				const { snapshotProfile } = await import("./profile-snapshot.mjs");
				snapshotProfile({ profileDir: this.location.directory, label: `uninstall:${packageName}` });
			} catch (error) {
				this.log("profileSnapshot", `快照失败（不阻断）：${error instanceof Error ? error.message : String(error)}`);
			}
			// 1) 备份阶段
			const manifestPath = join(this.location.directory, "package.json");
			const manifest = this.readManifestNow();
			const mBackup = `${manifestPath}.rescue-bak-${Date.now()}`;
			writeFileSync(mBackup, JSON.stringify(manifest, null, 2) + "\n", "utf8");
			const patchPath = join(this.location.directory, PATCH_FILENAME);
			let patchBackup = null;
			if (existsSync(patchPath)) {
				patchBackup = `${patchPath}.rescue-bak-${Date.now()}`;
				writeFileSync(patchBackup, readFileSync(patchPath, "utf8"), "utf8");
			}
			// B1（1.2.0）：备份产物自带零依赖救援控制台。必须在 legacy `.rescue-bak-<ts>` 写完、
			// pnpm remove 删包之前调用 —— 此刻 package.json / cordis.patch.yml 还是卸载前的内容。
			// best-effort：失败只记日志，绝不阻断卸载（B1-10）。
			let bundlePath = null;
			try {
				// 动态 import：备份包模块做 fs 读写，按 test-isolation 契约不进 host 静态依赖（只在卸载动作里用）。
				const { createBackupBundle } = await import("./backup-bundle.mjs");
				const backup = createBackupBundle({
					profileDir: this.location.directory,
					kind: "uninstall",
					packageNames: removal,
					engineVersion: this.hostInstalledVersion("@deepseek-ai/dsh"),
					form: this.hostFormOf((() => { try { return resolveDshHome(); } catch { return null; } })())
				});
				if (backup.ok === true) bundlePath = backup.bundlePath;
				else this.log("uninstallPackages", `${packageName}: 备份包未创建（不阻断卸载）：${backup.message}`);
			} catch (error) {
				this.log("uninstallPackages", `${packageName}: 备份包创建异常（不阻断卸载）：${error instanceof Error ? error.message : String(error)}`);
			}
			let autostartCleanup = null;
			const cleanupNote = () => autostartCleanup === null ? "" : `；开机自启清理：${autostartCleanup.status === "cleaned" ? "已完成" : autostartCleanup.status === "skipped" ? `跳过（${autostartCleanup.message}）` : `未成功（${autostartCleanup.message}）`}`;
			// 回滚提示：自启已经在卸载前清掉了，回滚（把管理器装回来）后需要重新安装自启
			const rollbackSuffix = () => autostartCleanup?.status === "cleaned" ? "（注意：开机自启已清理；回滚后如需自启请重新执行 node bin/open-boot.mjs --install-autostart）" : "";
			const fail = (message) => ({ packageName, status: "rolled-back", message: `${message}${rollbackSuffix()}`, affectedEntries: [], removedPatchRows: 0, dependentPackages, verifyOk: null, residuals: [], backupPath: mBackup, bundlePath, isSelf, autostartCleanup });
			try {
				// 2) 删除阶段：pnpm remove（batch）+ bundles 条目 + 管理器开关行
				const specs = removal.map((n) => [n, manifest?.dependencies?.[n]]);
				const removedNames = removal.filter((n) => manifest?.dependencies?.[n] !== void 0);
				// L9：卸载管理器自身（含级联）之前，先清开机自启 —— 必须在 pnpm remove 之前，
				// 否则包目录里的 bin/open-boot.mjs 已经不存在了。失败/超时都不阻断卸载。
				if (isSelf) {
					autostartCleanup = await this.cleanupOwnAutostart();
					this.log("uninstallPackages", `${packageName}: own autostart cleanup -> ${autostartCleanup.status} (${autostartCleanup.message})`);
				}
				// 1.2.0 体验同步：卸载前基线（卸载前就存在的 verify 问题不算本次失败，与 3081 口径一致）。
				let uninstallTools = null;
				let baseline = { issueNames: [] };
				try {
					uninstallTools = await import("./uninstall-verify.mjs");
					baseline = uninstallTools.collectUninstallBaseline(this.location.directory);
					if (baseline.issueNames.length > 0) this.log("uninstallPackages", `${packageName}: 卸载前已有 ${baseline.issueNames.length} 个 verify 问题（不计入本次失败）：${baseline.issueNames.join(",")}`);
				} catch (error) {
					this.log("uninstallPackages", `${packageName}: 卸载基线读取失败（按空基线继续）：${error instanceof Error ? error.message : String(error)}`);
				}
				const removeArgs = uninstallTools === null
					? ["remove", ...removedNames, "--config.minimumReleaseAge=0"]
					: uninstallTools.pnpmRemoveArgs(removedNames);
				const pnpmResult = await spawnPnpm(removeArgs, this.location.directory);
				if (pnpmResult.status !== 0) {
					await this.rollbackUninstall({ manifestBackup: mBackup, patchBackup, specs });
					return { ...fail(`pnpm 卸载失败（已回滚）: ${pnpmResult.error ?? "未知错误"}`), verifyOk: this.verifyProfileNow().ok };
				}
				const nextManifest = this.readManifestNow();
				if (nextManifest === null) {
					await this.rollbackUninstall({ manifestBackup: mBackup, patchBackup, specs });
					return { ...fail("卸载后 package.json 无法解析（已回滚）"), verifyOk: false };
				}
				let manifestChanged = false;
				const bundles = nextManifest?.dsh?.profile?.bundles ?? [];
				const nextBundles = bundles.filter((b) => !removal.includes(b));
				if (nextBundles.length !== bundles.length) {
					nextManifest.dsh.profile.bundles = nextBundles;
					manifestChanged = true;
				}
				for (const n of removal) {
					if (nextManifest.dependencies?.[n] !== void 0) {
						delete nextManifest.dependencies[n];
						manifestChanged = true;
					}
				}
				if (manifestChanged) writeFileSync(manifestPath, JSON.stringify(nextManifest, null, 2) + "\n", "utf8");
				// 1.2.0：patch 清理改为按包名正则（与 3081 同源），不再依赖 loader 条目（禁用/未加载插件也能清干净）。
				let removedPatchRows = 0;
				try {
					const { removePatchEntriesFor } = await import("./patch-clean.mjs");
					for (const n of removal) removedPatchRows += removePatchEntriesFor(this.location.directory, n).removed;
				} catch (error) {
					this.log("uninstallPackages", `${packageName}: patch 清理失败（不回滚，稍后人工确认）：${error instanceof Error ? error.message : String(error)}`);
				}
				// 3) 验证阶段（1.2.0 体验同步：共用后置条件；只有目标条件/新问题才回滚）
				let outcome = { ok: true, warnings: [], failures: [] };
				if (uninstallTools !== null) {
					for (const n of removal) {
						const one = uninstallTools.evaluateUninstall({ profileDir: this.location.directory, packageName: n, baselineIssueNames: baseline.issueNames });
						outcome = { ok: outcome.ok && one.ok, warnings: [...outcome.warnings, ...one.warnings], failures: [...outcome.failures, ...one.failures] };
					}
				} else {
					const fallback = this.verifyProfileNow();
					outcome = { ok: fallback.ok, warnings: [], failures: fallback.ok ? [] : fallback.issues.map((issue) => ({ detail: `${issue.name}: ${issue.reason}` })) };
				}
				const verify = { ok: outcome.ok };
				// 5) 残留清理：node_modules 目录若仍存在（文件锁），登记 pendingRemovals 下次启动重试
				const residuals = [];
				for (const n of removal) {
					const dir = join(this.location.directory, "node_modules", n);
					if (!existsSync(dir)) continue;
					try {
						await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 250 });
					} catch { /* 仍锁定 */ }
					if (existsSync(dir)) {
						residuals.push(n);
						if (!this.sidecar.pendingRemovals.includes(n)) this.sidecar.pendingRemovals.push(n);
					}
				}
				if (!verify.ok) {
					// 4) 回滚阶段：目标后置条件未满足 / 引入新问题 → 恢复备份 + 重装依赖
					await this.rollbackUninstall({ manifestBackup: mBackup, patchBackup, specs });
					const detail = uninstallTools === null
						? outcome.failures.map((item) => item.detail).join("；")
						: uninstallTools.formatUninstallOutcome(outcome);
					this.log("uninstallPackages", `${packageName}: uninstall post-conditions failed — rolled back (${outcome.failures.map((item) => item.label ?? item.detail).join(",")})`);
					return {
						packageName,
						status: "rolled-back",
						message: `卸载后置条件未满足（${detail}），已自动回滚。${rollbackSuffix()}`,
						affectedEntries: [],
						removedPatchRows: 0,
						dependentPackages,
						verifyOk: false,
						residuals,
						backupPath: mBackup,
						bundlePath,
						isSelf,
						autostartCleanup
					};
				}
				// 成功：记录历史（可撤销）；L9 的自启清理结果一并写进历史（失败也如实记录）
				await this.recordHistory(
					"uninstall",
					`卸载 ${packageName}${dependentPackages.length > 0 ? `（级联 ${dependentPackages.length}）` : ""}`,
					`移除 bundles ${bundles.filter((b) => removal.includes(b)).join(", ")}；清理 ${removedPatchRows} 行开关${cleanupNote()}`,
					{ type: "restore-files", manifest: mBackup, patch: patchBackup, packageName, spec },
					"ok"
				);
				this.log("uninstallPackages", `removed ${packageName} (patchRows=${removedPatchRows}, residuals=${residuals.length})`);
				const warningText = uninstallTools !== null && outcome.warnings.length > 0 ? `（提示：${uninstallTools.formatUninstallOutcome({ ok: true, warnings: outcome.warnings, failures: [] })}）` : "";
				return {
					packageName,
					status: "removed",
					message: "已卸载，重启 profile 后生效。" + (residuals.length > 0 ? "（部分目录残留，下次启动自动清理）" : "") + warningText,
					affectedEntries: removal,
					removedPatchRows,
					dependentPackages,
					verifyOk: true,
					residuals,
					backupPath: mBackup,
					bundlePath,
					isSelf,
					autostartCleanup
				};
			} catch (error) {
				// 任何异常 → 回滚
				await this.rollbackUninstall({ manifestBackup: mBackup, patchBackup, specs: removal.map((n) => [n, manifest?.dependencies?.[n]]) }).catch((rollbackError) => {
					this.log("uninstallPackages", `rollback failed for ${packageName}: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`);
				});
				return { ...fail(`卸载异常（已回滚）: ${error instanceof Error ? error.message : String(error)}`), verifyOk: this.verifyProfileNow().ok };
			}
		}
		/** 回滚：恢复 manifest + patch 备份，并按原 spec 重装依赖。 */
		async rollbackUninstall({ manifestBackup, patchBackup, specs }) {
			const manifestPath = join(this.location.directory, "package.json");
			if (manifestBackup !== null && existsSync(manifestBackup)) {
				writeFileSync(manifestPath, readFileSync(manifestBackup, "utf8"), "utf8");
			}
			if (patchBackup !== null && existsSync(patchBackup)) {
				writeFileSync(join(this.location.directory, PATCH_FILENAME), readFileSync(patchBackup, "utf8"), "utf8");
			}
			for (const [name, depSpec] of specs ?? []) {
				if (typeof depSpec !== "string") continue;
				const result = await spawnPnpm(["add", `${name}@${depSpec}`], this.location.directory);
				if (result.status !== 0) this.log("uninstallPackages", `rollback reinstall ${name} failed: ${result.error ?? ""}`);
			}
		}
		/** 操作历史（新→旧）。 */
		operationHistory() {
			return { operations: [...this.sidecar.history].reverse().map((item) => ({ ...item, undo: this.historyUndoForWire(item.undo) })) };
		}
		/**
		 * 历史里的 undo 出线形状。
		 * remote.js 的 historyUndo schema（1.3.2 不改 remote 描述符）只声明 restore-files / patch-state；
		 * 桌面 official-steps 只存在于宿主侧车，出线投影成 schema 兼容的非空 undo（客户端只判断 undo 非空来显示撤销按钮，
		 * 真正执行由 undoOperation(id) 按 id 查侧车 official-steps）。没有任何可执行 steps 时为 null。
		 */
		historyUndoForWire(undo) {
			if (undo === null || undo === void 0 || typeof undo !== "object") return null;
			if (undo.type === "official-steps") {
				const steps = normalizeOfficialUndoSteps(undo.steps);
				if (steps === null) return null;
				return { type: "patch-state", manifest: null, patch: null, packageName: null, spec: null, changes: [] };
			}
			return { ...undo };
		}
		/** 桌面：读取官方 listBundles 中指定 bundle 行（失败或缺失 → null）。 */
		async desktopBundleRow(manager, name) {
			try {
				const rows = await manager.listBundles({ names: [name] });
				return Array.isArray(rows) ? rows.find((row) => row !== null && typeof row === "object" && row.name === name) ?? null : null;
			} catch { return null; }
		}
		/** 桌面撤销：只走官方 pluginManager；绝不 spawn pnpm、绝不写 profile 清单或 patch。 */
		async desktopUndoOperation(record) {
			const undo = record.undo;
			if (undo === null || undo === void 0 || undo.type !== "official-steps" || !Array.isArray(undo.steps) || undo.steps.length === 0) {
				return { ok: false, message: "这条记录没有可由官方插件管理器执行的撤销步骤（桌面形态不会运行本地 pnpm，也不会改写 profile 文件）。", snapshot: this.snapshot() };
			}
			const steps = normalizeOfficialUndoSteps(undo.steps);
			if (steps === null) return { ok: false, message: "这条记录的撤销步骤不是受支持的官方委托动作，已拒绝执行。", snapshot: this.snapshot() };
			let manager;
			try {
				manager = this.desktopManager();
			} catch (error) {
				return { ok: false, message: `撤销失败：${error instanceof Error ? error.message : String(error)}`, snapshot: this.snapshot() };
			}
			let done = 0;
			let restartRequired = false;
			for (const step of steps) {
				const one = await this.applyOfficialUndoStep(manager, step);
				if (!one.ok) {
					const partial = done > 0 ? `已执行 ${done}/${steps.length} 步；` : "";
					return { ok: false, message: `撤销「${record.label}」未完成：${one.message}${partial}该记录仍保留为未撤销，可排查后重试。`, snapshot: this.snapshot() };
				}
				if (one.restartRequired === true) restartRequired = true;
				done++;
			}
			try {
				record.undone = true;
				await writeSidecarState(this.location, this.sidecar);
			} catch (error) {
				record.undone = false;
				return { ok: false, message: `官方撤销已执行，但写入历史状态失败：${error instanceof Error ? error.message : String(error)}`, snapshot: this.snapshot() };
			}
			this.profileDeps = readProfileDeps(this.location);
			PACKAGE_CACHE.clear();
			clearReadmeIntroCache();
			DEPENDENCY_CACHE.at = 0;
			DEPENDENCY_CACHE.data = null;
			if (this.officialCache !== null) { try { this.officialCache.invalidate("desktop undo"); } catch { /* 忽略 */ } }
			this.log("undoOperation", `[desktop delegated] undone ${record.action} (${record.label})`);
			return { ok: true, message: `已撤销「${record.label}」（官方委托）。` + (restartRequired ? "部分变更已保存，重启桌面应用后生效。" : ""), snapshot: this.snapshot() };
		}
		/** 官方撤销必须报告 changed:true 才算完成；ok:true/changed:false 可能只是被覆盖或原本就没改动，不能标已撤销。 */
		officialUndoNotChanged(outcome, actionLabel) {
			const detail = outcome.code === "overridden"
				? `官方报告被更高优先级配置覆盖，没有确认实际变更（${outcome.message}）`
				: `官方插件管理器没有报告实际变更（changed=false${outcome.message ? `，${outcome.message}` : ""}）`;
			return { ok: false, message: `${actionLabel}未完成：${detail}。` };
		}
		/**
		 * 多步桌面撤销中途失败后重试：已经到目标态的步骤，官方通常返回 ok:true/changed:false。
		 * 只有从官方当前清单读到目标状态（启停值 / 官方可选包行）确实已达成，才视为该步已完成；
		 * 不能只凭 changed:false 或 outcome.ok 判定成功。
		 */
		async officialUndoStepAtTarget(manager, step) {
			if (step.op === "set-plugin-enabled") {
				try {
					const rows = await manager.listPlugins();
					const row = Array.isArray(rows) ? rows.find((item) => item?.entryId === step.entryId) : null;
					return row !== null && row !== void 0 && typeof row.enabled === "boolean" && row.enabled === step.enabled;
				} catch { return false; }
			}
			if (step.op === "set-bundle-enabled") {
				const row = await this.desktopBundleRow(manager, step.name);
				return row !== null && row.installed === true && typeof row.enabled === "boolean" && row.enabled === step.enabled;
			}
			return false;
		}
		/** 执行一步受控的官方撤销令牌（只调用官方 manager 的公开方法）。 */
		async applyOfficialUndoStep(manager, step) {
			if (step.op === "set-plugin-enabled") {
				let result;
				try { result = await manager.setPluginEnabled(step.entryId, step.enabled); } catch (error) { result = this.desktopCallFailed("enable", step.entryId, error); }
				const outcome = describeChange(result);
				if (!outcome.ok) return { ok: false, message: `恢复条目 ${step.entryId} 的启停状态失败：${outcome.message}` };
				if (outcome.changed !== true) {
					if (await this.officialUndoStepAtTarget(manager, step)) return { ok: true, restartRequired: outcome.restartRequired };
					return this.officialUndoNotChanged(outcome, `恢复条目 ${step.entryId} 的启停状态`);
				}
				return { ok: true, restartRequired: outcome.restartRequired };
			}
			if (step.op === "set-bundle-enabled") {
				let result;
				try { result = await manager.setBundleEnabled(step.name, step.enabled); } catch (error) { result = this.desktopCallFailed("enable", step.name, error); }
				const outcome = describeChange(result);
				if (outcome.ok && this.officialCache !== null) { try { this.officialCache.invalidate("desktop undo setBundleEnabled"); } catch { /* 忽略 */ } }
				if (!outcome.ok) return { ok: false, message: `恢复官方可选包 ${step.name} 的启停状态失败：${outcome.message}` };
				if (outcome.changed !== true) {
					if (await this.officialUndoStepAtTarget(manager, step)) return { ok: true, restartRequired: outcome.restartRequired };
					return this.officialUndoNotChanged(outcome, `恢复官方可选包 ${step.name} 的启停状态`);
				}
				return { ok: true, restartRequired: outcome.restartRequired };
			}
			if (step.op === "install-bundle") {
				const spec = `${step.name}@${step.version}`;
				const row = await this.desktopBundleRow(manager, step.name);
				if (row !== null && row.installed === true && row.version === step.version) {
					if (row.enabled === step.enabled) return { ok: true, restartRequired: false };
					let result;
					try { result = await manager.setBundleEnabled(step.name, step.enabled); } catch (error) { result = this.desktopCallFailed("enable", step.name, error); }
					const outcome = describeChange(result);
					if (outcome.ok && this.officialCache !== null) { try { this.officialCache.invalidate("desktop undo re-enable"); } catch { /* 忽略 */ } }
					if (!outcome.ok) return { ok: false, message: `重新启用 ${step.name} 失败：${outcome.message}` };
					if (outcome.changed !== true) {
						if (await this.officialUndoStepAtTarget(manager, { op: "set-bundle-enabled", name: step.name, enabled: step.enabled })) return { ok: true, restartRequired: outcome.restartRequired };
						return this.officialUndoNotChanged(outcome, `恢复 ${step.name} 的启停状态`);
					}
					return { ok: true, restartRequired: outcome.restartRequired };
				}
				if (row !== null && row.installed === true && typeof row.version === "string" && row.version !== step.version) {
					return { ok: false, message: `${step.name} 当前已装有 ${row.version}，与要恢复的 ${step.version} 不同；为避免覆盖其它版本，未重装。` };
				}
				let result;
				try { result = await manager.installBundle(spec, { saveExact: true, enabled: step.enabled, expected: { name: step.name, version: step.version } }); } catch (error) { result = this.desktopCallFailed("install", spec, error); }
				const outcome = describeChange(result);
				if (!outcome.ok) return { ok: false, message: `经官方插件管理器重装 ${spec} 失败：${outcome.message}` };
				if (outcome.changed !== true) return this.officialUndoNotChanged(outcome, `经官方插件管理器重装 ${spec}`);
				if (this.officialCache !== null) { try { this.officialCache.invalidate("desktop undo install"); } catch { /* 忽略 */ } }
				return { ok: true, restartRequired: outcome.restartRequired };
			}
			if (step.op === "remove-bundle") {
				const row = await this.desktopBundleRow(manager, step.name);
				if (row === null || row.installed !== true) return { ok: false, message: `${step.name} 已不在该 profile 的依赖里，无法确认是本次安装的包；为避免误删，未执行撤销。` };
				if (row.version !== step.version) return { ok: false, message: `${step.name} 当前版本是 ${String(row.version ?? "未知")}，与安装时记录的 ${step.version} 不一致；为避免误删其它版本，未执行撤销。` };
				if (row.removable !== true || row.readOnlyReason !== void 0) return { ok: false, message: `官方插件管理器当前不允许移除 ${step.name}${row.readOnlyReason ? `（${row.readOnlyReason}）` : ""}。` };
				let result;
				try { result = await manager.removeBundle(step.name); } catch (error) { result = this.desktopCallFailed("remove", step.name, error); }
				const outcome = describeChange(result);
				if (!outcome.ok) return { ok: false, message: `经官方插件管理器移除 ${step.name} 失败：${outcome.message}` };
				if (outcome.changed !== true) return this.officialUndoNotChanged(outcome, `经官方插件管理器移除 ${step.name}`);
				if (this.officialCache !== null) { try { this.officialCache.invalidate("desktop undo remove"); } catch { /* 忽略 */ } }
				return { ok: true, restartRequired: outcome.restartRequired };
			}
			if (step.op === "replace-version") {
				const row = await this.desktopBundleRow(manager, step.name);
				if (row === null || row.installed !== true || row.availability !== "profile") return { ok: false, message: `${step.name} 已不是该 profile 的已装依赖（可能已被移除），未执行版本回滚。` };
				if (row.version !== step.from) return { ok: false, message: `${step.name} 当前版本是 ${String(row.version ?? "未知")}，与更新后的 ${step.from} 不一致（可能已再次更新或手动变更）；未执行版本回滚。` };
				if (row.removable !== true || row.readOnlyReason !== void 0) return { ok: false, message: `官方插件管理器当前不允许移除 ${step.name}${row.readOnlyReason ? `（${row.readOnlyReason}）` : ""}，无法回滚版本。` };
				const enabled = typeof row.enabled === "boolean" ? row.enabled : step.enabled;
				let removal;
				try { removal = await manager.removeBundle(step.name); } catch (error) { removal = this.desktopCallFailed("remove", step.name, error); }
				const removalOutcome = describeChange(removal);
				if (!removalOutcome.ok) return { ok: false, message: `回滚 ${step.name} 失败：官方插件管理器无法移除更新后的 ${step.from}（${removalOutcome.message}）。` };
				if (removalOutcome.changed !== true) return this.officialUndoNotChanged(removalOutcome, `回滚 ${step.name}：移除更新后的 ${step.from}`);
				let install;
				try { install = await manager.installBundle(`${step.name}@${step.to}`, { saveExact: true, enabled, expected: { name: step.name, version: step.to } }); } catch (error) { install = this.desktopCallFailed("install", `${step.name}@${step.to}`, error); }
				const installOutcome = describeChange(install);
				if (installOutcome.ok && installOutcome.changed === true) {
					if (this.officialCache !== null) { try { this.officialCache.invalidate("desktop undo replace-version"); } catch { /* 忽略 */ } }
					return { ok: true, restartRequired: removalOutcome.restartRequired || installOutcome.restartRequired };
				}
				const installReason = installOutcome.ok ? `官方插件管理器没有报告实际变更（changed=false${installOutcome.message ? `，${installOutcome.message}` : ""}）` : installOutcome.message;
				// 失败保护：旧版没装上时把更新后的版本装回去，别让插件凭空消失。
				let recoveryNote;
				try {
					const back = await manager.installBundle(`${step.name}@${step.from}`, { saveExact: true, enabled, expected: { name: step.name, version: step.from } });
					const backOutcome = describeChange(back);
					recoveryNote = backOutcome.ok && backOutcome.changed === true
						? `已通过官方插件管理器恢复更新后的 ${step.from}，没有丢失插件。`
						: `尝试恢复更新后的 ${step.from} 也失败：${backOutcome.ok ? "官方插件管理器没有报告实际变更（changed=false）" : backOutcome.message}。请到官方插件页手动重装 ${step.name}。`;
				} catch (error) {
					recoveryNote = `尝试恢复更新后的 ${step.from} 时出错：${describeThrown(error).message}。请到官方插件页手动重装 ${step.name}。`;
				}
				if (this.officialCache !== null) { try { this.officialCache.invalidate("desktop undo replace-version failed"); } catch { /* 忽略 */ } }
				return { ok: false, message: `回滚 ${step.name} 到旧版 ${step.to} 失败：${installReason}。${recoveryNote}` };
			}
			return { ok: false, message: "不支持的官方撤销步骤，已拒绝执行。" };
		}
		/** 撤销一次操作（restore-files：恢复备份文件并重装依赖；patch-state：恢复期望开关状态）。 */
		async undoOperation(id) {
			return await this.serializeGuarded(async () => {
				const record = this.sidecar.history.find((item) => item.id === id);
				if (record === void 0) return { ok: false, message: "未找到该操作记录（可能已被清理）。", snapshot: this.snapshot() };
				if (record.undone) return { ok: false, message: "该操作已撤销过。", snapshot: this.snapshot() };
				// 1.3.2-rc.3：桌面形态只执行 official-steps（官方 pluginManager）；旧侧车的 restore-files/restore-version/patch-state
				// 一律不执行（不 spawn pnpm、不写 profile 清单/patch）。
				if (this.dd.current().form === "desktop") return await this.desktopUndoOperation(record);
				try {
					if (record.undo?.type === "restore-files") {
						const manifestPath = join(this.location.directory, "package.json");
						if (record.undo.manifest !== null && existsSync(record.undo.manifest)) writeFileSync(manifestPath, readFileSync(record.undo.manifest, "utf8"), "utf8");
						if (record.undo.patch !== null && existsSync(record.undo.patch)) writeFileSync(join(this.location.directory, PATCH_FILENAME), readFileSync(record.undo.patch, "utf8"), "utf8");
						if (record.undo.packageName !== null && record.undo.spec !== null) {
							const result = await spawnPnpm(["add", `${record.undo.packageName}@${record.undo.spec}`], this.location.directory);
							if (result.status !== 0) this.log("undoOperation", `reinstall ${record.undo.packageName} failed: ${result.error ?? ""}`);
						}
					} else if (record.undo?.type === "restore-version") {
						// 1.1.6（item 5）更新回滚：spec 记的是更新前的**精确已装版本**（不是 spec 范围），
						// 保证 pnpm add 拿回的是旧版本身，而不是「范围内又解析出最新版」。
						if (record.undo.packageName !== null && record.undo.spec !== null) {
							const result = await spawnPnpm(["add", `${record.undo.packageName}@${record.undo.spec}`], this.location.directory);
							if (result.status !== 0) this.log("undoOperation", `restore-version ${record.undo.packageName}@${record.undo.spec} failed: ${result.error ?? ""}`);
						}
					} else if (record.undo?.type === "patch-state") {
						const changes = Array.isArray(record.undo.changes) ? record.undo.changes : [];
						if (changes.length === 0) {
							return { ok: false, message: `撤销「${record.label}」未完成：这条记录没有可恢复的开关变更，仍保留为未撤销。`, snapshot: this.snapshot() };
						}
						const applied = [];
						const failed = [];
						for (const change of changes) {
							const label = `${String(change?.configId ?? "?")}（${String(change?.moduleName ?? "?")}）`;
							if (change === null || typeof change !== "object" || typeof change.configId !== "string" || change.configId === "" || typeof change.moduleName !== "string" || change.moduleName === "" || typeof change.enabled !== "boolean") {
								failed.push(`${label}：记录缺少可用的目标身份或开关状态`);
								continue;
							}
							// 条目可能已不存在（例：先卸载再撤销开关）或身份已变。绝不能静默跳过后再把整条历史标成功。
							// 真实 Cordis 的 loader.resolve 对 Include 子树里的本地 id 可能直接抛错——它只包住 resolve，
							// entries() 回退必须独立执行，不能被同一个 catch 一起吞掉（1.3.2 C 的实机根因）。
							const sameEntry = (entry) => entry?.options?.id === change.configId && entry?.options?.name === change.moduleName;
							let located = null;
							let via = null;
							let resolveNote = "";
							try {
								const resolved = this.ctx.loader.resolve(change.configId);
								if (sameEntry(resolved)) { located = resolved; via = "resolve"; }
								else if (resolved !== void 0 && resolved !== null) resolveNote = "resolve 返回的条目 id/包名不匹配";
							} catch (error) {
								resolveNote = `resolve 未命中：${error instanceof Error ? error.message : String(error)}`;
							}
							if (located === null) {
								let entries;
								try {
									entries = [...this.ctx.loader.entries()];
								} catch (error) {
									const why = `读取 loader.entries 失败：${error instanceof Error ? error.message : String(error)}`;
									failed.push(`${label}：${why}`);
									this.log("undoOperation", `patch-state ${label} FAIL ${why}`);
									continue;
								}
								const candidates = entries.filter(sameEntry);
								if (candidates.length === 1) { located = candidates[0]; via = "entries"; }
								else if (candidates.length > 1) {
									const why = `找到 ${candidates.length} 个同 id 同包名的条目，无法唯一确认撤销目标`;
									failed.push(`${label}：${why}`);
									this.log("undoOperation", `patch-state ${label} FAIL ${why}`);
									continue;
								} else {
									const why = `当前 profile 找不到同 id 且同包名的条目（可能已卸载或身份已变${resolveNote !== "" ? `；${resolveNote}` : ""}）`;
									failed.push(`${label}：${why}`);
									this.log("undoOperation", `patch-state ${label} FAIL ${why}`);
									continue;
								}
							}
							let before = { found: false, enabled: null, owned: false };
							try {
								before = desiredStateFromDocument(await readDocument(this.location.filename), change.configId, change.moduleName);
							} catch (error) {
								const why = `读取 ${PATCH_FILENAME} 失败：${error instanceof Error ? error.message : String(error)}`;
								failed.push(`${label}：${why}`);
								this.log("undoOperation", `patch-state ${label} entry=${via} FAIL ${why}`);
								continue;
							}
							let writeError = null;
							try {
								await writeDesiredState(this.location, change.configId, change.moduleName, change.enabled);
							} catch (error) {
								writeError = error;
							}
							let after = { found: false, enabled: null, owned: false };
							let readError = null;
							try {
								after = desiredStateFromDocument(await readDocument(this.location.filename), change.configId, change.moduleName);
							} catch (error) {
								readError = error;
							}
							const persisted = after.found && after.enabled === change.enabled;
							if (writeError !== null || readError !== null || !persisted) {
								const why = writeError !== null
									? `写入 ${PATCH_FILENAME} 失败：${writeError instanceof Error ? writeError.message : String(writeError)}`
									: readError !== null
										? `写入后回读 ${PATCH_FILENAME} 失败：${readError instanceof Error ? readError.message : String(readError)}`
										: !after.found
											? "写入后回读不到匹配的补丁行"
											: `写入后回读 enabled=${String(change.enabled)}，实际 enabled=${String(after.enabled)}（最终生效行${after.owned ? "是" : "不是"} drydock 托管行，可能被更高优先级补丁覆盖）`;
								failed.push(`${label}：${why}`);
								this.log("undoOperation", `patch-state ${label} entry=${via} before=${String(before.enabled)} target=${String(change.enabled)} readback=${String(after.enabled)} FAIL ${why}`);
								continue;
							}
							applied.push(label);
							this.log("undoOperation", `patch-state ${label} entry=${via} before=${String(before.enabled)} target=${String(change.enabled)} readback=${String(after.enabled)} ok`);
						}
						if (failed.length > 0) {
							const partial = applied.length > 0 ? `已恢复 ${applied.length}/${changes.length} 项；` : "";
							return { ok: false, message: `撤销「${record.label}」未完成：${partial}${failed.join("；")}。该记录仍保留为未撤销，可排查后重试。`, snapshot: this.snapshot() };
						}
					}
					record.undone = true;
					await writeSidecarState(this.location, this.sidecar);
					this.profileDeps = readProfileDeps(this.location);
					PACKAGE_CACHE.clear();
					clearReadmeIntroCache();
					DEPENDENCY_CACHE.at = 0;
					DEPENDENCY_CACHE.data = null;
					const verify = this.verifyProfileNow();
					this.log("undoOperation", `undone ${record.action} (${record.label})`);
					return { ok: verify.ok, message: `已撤销「${record.label}」。` + (verify.ok ? "" : `（注意：撤销后校验未通过：${verify.issues.map((i) => `${i.name}: ${i.reason}`).join("；")}，请运行修复。）`), snapshot: this.snapshot() };
				} catch (error) {
					return { ok: false, message: `撤销失败: ${error instanceof Error ? error.message : String(error)}`, snapshot: this.snapshot() };
				}
			});
		}
		/** 记录一条操作历史（写入侧车，超量裁剪）。 */
		async recordHistory(action, label, detail, undo, result) {
			this.sidecar.history.push({
				id: randomUUID(),
				at: new Date().toISOString(),
				action,
				label,
				detail: detail ?? null,
				result,
				undone: false,
				undo: normalizeUndo(undo)
			});
			if (this.sidecar.history.length > HISTORY_MAX) this.sidecar.history = this.sidecar.history.slice(-HISTORY_MAX);
			await writeSidecarState(this.location, this.sidecar);
		}
		/** 重试上次卸载残留的包目录（Windows 文件锁），成功则从 pendingRemovals 移除。 */
		async retryPendingRemovals() {
			return await this.serialize(async () => {
				const pending = [...(this.sidecar.pendingRemovals ?? [])];
				if (pending.length === 0) return { cleaned: [], remaining: [] };
				const cleaned = [];
				const remaining = [];
				for (const name of pending) {
					const dir = join(this.location.directory, "node_modules", name);
					if (!existsSync(dir)) { cleaned.push(name); continue; }
					try {
						await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 250 });
					} catch { /* 仍锁定 */ }
					if (existsSync(dir)) remaining.push(name);
					else cleaned.push(name);
				}
				this.sidecar.pendingRemovals = remaining;
				await writeSidecarState(this.location, this.sidecar);
				this.log("retryPendingRemovals", `cleaned=${cleaned.join(",")} remaining=${remaining.join(",")}`);
				return { cleaned, remaining };
			});
		}
		//#endregion
		//#region 来源人工修正 + 场景方案（思路借鉴 @zaogaogwc 的体验层：变更预览 / 操作历史 / 插件组合）
		/** 设置某包的来源标签（null 恢复自动判定）。 */
		async setSourceOverride(packageName, source) {
			return await this.serialize(async () => {
				if (typeof packageName !== "string" || packageName === "") throw new Error("包名不能为空。");
				if (source === null || source === "") {
					delete this.sidecar.overrides.source[packageName];
				} else if (typeof source === "string" && SOURCE_LABELS.has(source)) {
					this.sidecar.overrides.source[packageName] = source;
				} else {
					throw new Error("无效的来源标签（npm / github / local / builtin）。");
				}
				await writeSidecarState(this.location, this.sidecar);
				this.log("setSourceOverride", `${packageName} -> ${source ?? "auto"}`);
				return this.snapshot();
			});
		}
		/** 当前期望启停状态（运行时收敛后的 enabled）。 */
		currentDesiredStates() {
			const states = {};
			for (const entry of this.ctx.loader.entries()) {
				if (entry.options.group) continue;
				if (typeof entry.options.id !== "string" || entry.options.id === "") continue;
				states[entry.options.id] = !entry.disabled;
			}
			return states;
		}
		/** 场景方案投影（含启停计数）。 */
		projectScenarios() {
			return [...this.sidecar.scenarios].reverse().map((scenario) => {
				const values = Object.values(scenario.states);
				return {
					...scenario,
					counts: { enabled: values.filter((v) => v).length, disabled: values.filter((v) => !v).length }
				};
			});
		}
		/** 场景方案列表。 */
		scenarioList() {
			return { scenarios: this.projectScenarios() };
		}
		/** 把当前启停状态保存为命名场景。 */
		async scenarioSave(name) {
			return await this.serialize(async () => {
				const trimmed = String(name ?? "").trim().slice(0, 40);
				if (trimmed === "") throw new Error("场景名称不能为空。");
				if (this.sidecar.scenarios.some((s) => s.name === trimmed)) throw new Error(`场景「${trimmed}」已存在，请先更新或删除它。`);
				const now = new Date().toISOString();
				this.sidecar.scenarios.push({ id: randomUUID(), name: trimmed, createdAt: now, updatedAt: now, states: this.currentDesiredStates() });
				await writeSidecarState(this.location, this.sidecar);
				this.log("scenarioSave", trimmed);
				return { scenarios: this.projectScenarios() };
			});
		}
		/** 用当前启停状态更新已有场景。 */
		async scenarioUpdate(id) {
			return await this.serialize(async () => {
				const scenario = this.sidecar.scenarios.find((s) => s.id === id);
				if (scenario === void 0) throw new Error("场景不存在。");
				scenario.states = this.currentDesiredStates();
				scenario.updatedAt = new Date().toISOString();
				await writeSidecarState(this.location, this.sidecar);
				this.log("scenarioUpdate", scenario.name);
				return { scenarios: this.projectScenarios() };
			});
		}
		/** 删除场景。 */
		async scenarioDelete(id) {
			return await this.serialize(async () => {
				const before = this.sidecar.scenarios.length;
				this.sidecar.scenarios = this.sidecar.scenarios.filter((s) => s.id !== id);
				if (this.sidecar.scenarios.length === before) throw new Error("场景不存在。");
				await writeSidecarState(this.location, this.sidecar);
				this.log("scenarioDelete", id);
				return { scenarios: this.projectScenarios() };
			});
		}
		/**
		 * 切换场景方案：dryRun=true 只返回影响预览（哪些条目会变更/被跳过），
		 * dryRun=false 才写开关行并等待收敛，返回逐条结果。可撤销（记录之前状态）。
		 */
		async scenarioApply(id, dryRun) {
			// 1.3.2-rc.3：桌面走官方委托分支（dryRun 只读预览；实际应用经官方 setPluginEnabled，不写 patch、不等收敛）。
			if (this.dd.current().form === "desktop") return await this.desktopScenarioApply(id, dryRun);
			return await this.serialize(async () => {
				if (dryRun !== true) this.assertAgentSessionsIdle();
				const scenario = this.sidecar.scenarios.find((s) => s.id === id);
				if (scenario === void 0) throw new Error("场景不存在。");
				const items = [];
				const previous = [];
				for (const entry of this.ctx.loader.entries()) {
					if (entry.options.group) continue;
					const configId = entry.options.id;
					const target = scenario.states[configId];
					if (target === void 0) continue;
					const projected = this.project(entry);
					const current = !entry.disabled;
					if (current === target) {
						items.push({ configId, moduleName: entry.options.name, enabled: target, current, changed: false, protected: projected.protected, reason: null, status: dryRun === true ? null : "none" });
						continue;
					}
					let status = null;
					let reason = null;
					if (dryRun === true) {
						reason = projected.protected ? projected.protectionReason : null;
					} else if (projected.protected) {
						status = "skipped";
						reason = projected.protectionReason;
					} else {
						previous.push({ configId, moduleName: entry.options.name, enabled: current });
						try {
							await writeDesiredState(this.location, configId, entry.options.name, target);
							const settled = await this.waitFor(entry.id, target);
							// scenarioDiff 的 status 枚举没有 restart-required：写盘成功即 changed，
							// 未收敛时用 reason 说明「需重启」（不再因为等不到收敛就报 failed）。
							status = "changed";
							reason = settled.settled ? null : `已写入 ${PATCH_FILENAME}，运行期未在 ${settled.waitedMs}ms 内收敛，重启 profile 后生效。`;
						} catch (error) {
							status = "failed";
							reason = error instanceof Error ? error.message : String(error);
						}
					}
					items.push({ configId, moduleName: entry.options.name, enabled: target, current, changed: true, protected: projected.protected, reason, status });
				}
				if (dryRun !== true) {
					const changedCount = items.filter((i) => i.status === "changed").length;
					await this.recordHistory(
						"scenario-apply",
						`应用场景「${scenario.name}」`,
						`${changedCount} 项切换`,
						{ type: "patch-state", changes: previous },
						"ok"
					);
					this.log("scenarioApply", `${scenario.name}: ${changedCount} changed`);
				}
				return { items, scenarios: this.projectScenarios(), snapshot: this.snapshot() };
			});
		}
		/** 桌面场景应用：dryRun=true 只读预览（不写历史、不触发 Agent 门控）；实际应用由 serializeGuarded 排队并检查会话空闲。 */
		async desktopScenarioApply(id, dryRun) {
			if (dryRun === true) return await this.desktopScenarioApplyItems(id, true);
			return await this.serializeGuarded(async () => await this.desktopScenarioApplyItems(id, false));
		}
		async desktopScenarioApplyItems(id, dryRun) {
			const scenario = this.sidecar.scenarios.find((s) => s.id === id);
			if (scenario === void 0) throw new Error("场景不存在。");
			const manager = this.desktopManager();
			const items = [];
			const previous = [];
			for (const entry of this.ctx.loader.entries()) {
				if (entry.options.group) continue;
				const configId = entry.options.id;
				if (typeof configId !== "string" || configId === "") continue;
				const target = scenario.states[configId];
				if (target === void 0) continue;
				const projected = this.project(entry);
				const current = !entry.disabled;
				if (current === target) {
					items.push({ configId, moduleName: entry.options.name, enabled: target, current, changed: false, protected: projected.protected, reason: null, status: dryRun === true ? null : "none" });
					continue;
				}
				// 受保护条目 / RESCUE_NEVER / 官方只读原因（management-required、unaddressable）一律跳过，给中文原因。
				const rescueProtected = RESCUE_NEVER.has(configId);
				const ro = projected.protected || rescueProtected ? null : await this.officialReadOnlyReason(manager, entry.id);
				const blocked = projected.protected || rescueProtected || ro !== null;
				const blockReason = projected.protected
					? projected.protectionReason
					: rescueProtected
						? "救援保护条目，不可禁用。"
						: ro !== null ? ro.message : null;
				let status = null;
				let reason = null;
				if (dryRun === true) {
					reason = blocked ? blockReason : null;
				} else if (blocked) {
					status = "skipped";
					reason = blockReason;
				} else {
					let result;
					try {
						result = await manager.setPluginEnabled(entry.id, target);
					} catch (error) {
						result = this.desktopCallFailed("enable", entry.id, error);
					}
					const outcome = describeChange(result);
					if (!outcome.ok) {
						status = "failed";
						reason = outcome.message;
					} else if (outcome.changed !== true) {
						status = "skipped";
						reason = outcome.message || "官方插件管理器报告没有发生变更（可能已被更高优先级配置覆盖）。";
					} else {
						// restart-required 仍算 changed（scenarioDiff 没有该枚举），用 reason 说明需重启。
						status = "changed";
						reason = outcome.restartRequired ? outcome.message : null;
						previous.push({ entryId: entry.id, enabled: current });
						if (this.officialCache !== null) { try { this.officialCache.invalidate("desktop scenarioApply"); } catch { /* 忽略 */ } }
						this.log("scenarioApply", `[desktop delegated] ${configId} -> ${target ? "enabled" : "disabled"} (${outcome.restartRequired ? "restart-required" : "changed"})`);
					}
				}
				items.push({ configId, moduleName: entry.options.name, enabled: target, current, changed: true, protected: blocked, reason, status });
			}
			if (dryRun !== true) {
				const changedCount = items.filter((item) => item.status === "changed").length;
				const failedCount = items.filter((item) => item.status === "failed").length;
				const skippedCount = items.filter((item) => item.status === "skipped").length;
				// 只在确实有成功变更时记一条历史；撤销 = 官方 setPluginEnabled 逐条恢复原状态（倒序）。
				if (changedCount > 0) {
					await this.recordHistory(
						"scenario-apply",
						`应用场景「${scenario.name}」（官方委托）`,
						`${changedCount} 项切换` + (skippedCount > 0 ? `，${skippedCount} 项跳过` : "") + (failedCount > 0 ? `，${failedCount} 项失败` : ""),
						{ type: "official-steps", steps: [...previous].reverse().map((item) => ({ op: "set-plugin-enabled", entryId: item.entryId, enabled: item.enabled })) },
						"ok"
					);
				}
				this.log("scenarioApply", `[desktop delegated] ${scenario.name}: ${changedCount} changed, ${skippedCount} skipped, ${failedCount} failed`);
			}
			return { items, scenarios: this.projectScenarios(), snapshot: this.snapshot() };
		}
		//#endregion
		/** 设置救援配置（自动隔离开关）。 */
		async setRescueConfig(config) {
			return await this.serialize(async () => {
				this.rescueConfig = { autoQuarantine: config?.autoQuarantine === true };
				this.sidecar.rescue = this.rescueConfig;
				await writeSidecarState(this.location, this.sidecar);
				this.log("setRescueConfig", `autoQuarantine=${this.rescueConfig.autoQuarantine}`);
				return this.snapshot();
			});
		}
		/** 读取救援配置。 */
		getRescueConfig() {
			return { autoQuarantine: this.rescueConfig?.autoQuarantine === true };
		}
		/**
		 * 1.1.7：读取「更新前预演」策略。
		 * 旧侧车/坏数据一律回落 combined（宿主与客户端同口径），保证“总有一个预演”：
		 * 客户端拿不到这个 RPC 时也会用 combined 兜底，绝不静默跳过预演。
		 */
		getUpdateConfig() {
			const rehearsal = UPDATE_REHEARSAL_MODES.has(this.updateConfig?.rehearsal) ? this.updateConfig.rehearsal : DEFAULT_UPDATE_REHEARSAL;
			return { rehearsal };
		}
		/** 1.1.7：保存「更新前预演」策略（只认 single/combined/full；其余值明确拒绝而不是静默改写）。 */
		async setUpdateConfig(config) {
			return await this.serialize(async () => {
				const rehearsal = config?.rehearsal;
				if (!UPDATE_REHEARSAL_MODES.has(rehearsal)) throw new Error(`不支持的更新预演策略：${String(rehearsal)}（可选 single / combined / full）`);
				this.updateConfig = { rehearsal };
				this.sidecar.update = { rehearsal };
				await writeSidecarState(this.location, this.sidecar);
				this.log("setUpdateConfig", `rehearsal=${rehearsal}`);
				return this.getUpdateConfig();
			});
		}
		//#region 救援路由安全响应头（1.0.4）
		/* 常量本身在模块顶层（RESCUE_SECURITY_HEADERS），这里只做使用说明：
		 * /rescue 200、/rescue 401/403、/plugins-launcher 200 统一附加。
		 * 注意：bin/rescue-daemon.mjs 里同样定义了一份（3082 独立入口不经本插件导入），
		 * 两处必须保持一致；test-daemon-security.mjs 会校验 3082 侧。 */
		//#endregion

		/**
		 * 宿主准入：把 DSH Connection 的 Host/Origin 校验与浏览器认证应用到本插件的
		 * Web 路由（/rescue、/plugins-launcher）。这两条路由经 webServer.register 直接
		 * 暴露，不经过 /api 桥接；不校验的话，任何能访问 3080 的来源（含跨站页面）
		 * 都能打开救援页并调用救援方法。
		 *
		 * 判定来源与 /api 完全一致（ctx.connection.requestRejection）：
		 *   undefined → 放行；401 → 未认证；403 → Host/Origin 校验失败。
		 * 宿主没有 Connection 服务（headless / 更早的引擎）时不再无条件放行：仅在
		 * 请求来自本机回环地址（127.0.0.1 / ::1 / ::ffff:127.0.0.1）时返回 null
		 * 保留旧行为；其余来源一律 403。请求桩没有 socket.remoteAddress 时视为
		 * 本机（仅测试/进程内调用会出现；真实 HTTP server 请求总是带 remoteAddress）。
		 * 判定自身抛错时按拒绝处理（fail-closed），避免「校验坏了就敞开」。
		 */
		hostAdmissionRejection(req) {
			let connection;
			try {
				connection = this.ctx.get("connection");
			} catch {
				connection = void 0;
			}
			if (connection === void 0 || typeof connection.requestRejection !== "function") {
				if (!this.admissionUnavailableLogged) {
					this.admissionUnavailableLogged = true;
					this.log("admission", "host admission unavailable (no ctx.connection.requestRejection) — /rescue and /plugins-launcher allow loopback requests only");
				}
				const remote = req?.socket?.remoteAddress;
				if (remote !== undefined && remote !== null && !isLoopbackAddress(remote)) {
					this.log("admission", `refusing non-loopback request from ${String(remote)} (no host admission available)`);
					return 403;
				}
				return null;
			}
			try {
				return connection.requestRejection({ headers: req.headers }) ?? null;
			} catch (error) {
				this.log("admission", `check failed: ${error instanceof Error ? error.message : String(error)} — refusing (fail-closed)`);
				return 403;
			}
		}
		/** 拒绝一次请求：401 未认证 / 403 来源被拒（中文优先，救援场景更好读）。 */
		rejectForAdmission(res, status) {
			res.writeHead(status, {
				...RESCUE_SECURITY_HEADERS,
				"content-type": "text/plain; charset=utf-8",
				"cache-control": "no-store"
			});
			res.end(status === 401
				? "未认证：请先在本浏览器打开 DSH 应用（完成 ?token= 登录），再访问 /rescue。\nUnauthorized: open the DSH app in this browser first so it can issue your session cookie.\n"
				: "已拒绝：主机/来源准入校验失败（Host/Origin admission failed）。\nForbidden: Host/Origin admission failed.\n");
		}
		/** /rescue 救援页（独立 HTML，不依赖任何客户端插件）。 */
		serveRescue(req, res) {
			const rejection = this.hostAdmissionRejection(req);
			if (rejection !== null) {
				this.rejectForAdmission(res, rejection);
				return;
			}
			if (req.method !== "GET" && req.method !== "HEAD") {
				res.writeHead(405);
				res.end();
				return;
			}
			res.writeHead(200, {
				...RESCUE_SECURITY_HEADERS,
				"content-type": "text/html; charset=utf-8",
				"cache-control": "no-store"
			});
			res.end(RESCUE_HTML);
		}
		/**
		 * 启动器入口（端口补完）：优先读本 profile 的 `.open-boot.pid`（记录启动器实际端口），
		 * 其次环境变量 DSH_LAUNCHER_PORT，最后才回退默认 3081。
		 * 客户端「mod 体检」用这个 URL 打开启动器兜底页，避免 --port 改端口后跳到空端口。
		 */
		launcherInfo() {
			let pidInfo = null;
			try {
				pidInfo = JSON.parse(readFileSync(join(this.location.directory, ".open-boot.pid"), "utf8"));
			} catch { /* 没有 pid 文件：启动器可能未通过 --ensure/--supervise 启动过 */ }
			return { ok: true, ...launcherUrlFrom({ pidInfo }) };
		}
		/** GET /plugins-launcher → {ok, port, url}（只读，无令牌；同样经过宿主准入）。 */
		serveLauncherInfo(req, res) {
			const rejection = this.hostAdmissionRejection(req);
			if (rejection !== null) {
				this.rejectForAdmission(res, rejection);
				return;
			}
			if (req.method !== "GET" && req.method !== "HEAD") {
				res.writeHead(405);
				res.end();
				return;
			}
			res.writeHead(200, {
				...RESCUE_SECURITY_HEADERS,
				"content-type": "application/json; charset=utf-8",
				"cache-control": "no-store"
			});
			res.end(JSON.stringify(this.launcherInfo()));
		}
		//#region 下载目录自动拾取（浏览器/NDM/aria2 等下载到该目录后自动安装）
		/** 下载目录：$DSH_HOME/downloads。 */
		downloadDir() {
			return join(resolveDshHome(), "downloads");
		}
		/** 返回下载目录信息（供 UI 提示）。 */
		getDownloadConfig() {
			return { dir: this.downloadDir() };
		}
		/**
		 * 记录一条下载期望（provenance）。
		 *
		 * updateBrowser / resolveDownloadUrl 生成下载链接时调用；浏览器/NDM 下载到
		 * `$DSH_HOME/downloads` 后，checkDownloads 只接受能在 pendingDownloads 里找到
		 * 同 name+version 记录的归档。按 packageName+version 去重，保留最近 PENDING_DOWNLOAD_MAX 条。
		 */
		rememberPendingDownload({ url, packageName, version, sourceName, expect, unverified }) {
			// C-01：没有可下载 URL 的条目（默认 deny 的不可验证来源）不写入 provenance
			if (typeof url !== "string" || url === "") return null;
			const list = Array.isArray(this.sidecar.pendingDownloads) ? this.sidecar.pendingDownloads : [];
			const record = {
				url: String(url),
				packageName,
				version: String(version),
				sourceName: typeof sourceName === "string" ? sourceName : null,
				expect: normalizeDownloadExpect(expect),
				unverified: unverified === true,
				at: new Date().toISOString()
			};
			const kept = list.filter((item) => !(item?.packageName === packageName && item?.version === record.version));
			kept.push(record);
			this.sidecar.pendingDownloads = kept.slice(-PENDING_DOWNLOAD_MAX);
			return record;
		}
		/** 找一条未过期的下载期望记录（顺手清掉过期记录，避免侧车无限增长）。 */
		findPendingDownload(packageName, version) {
			const list = Array.isArray(this.sidecar.pendingDownloads) ? this.sidecar.pendingDownloads : [];
			const now = Date.now();
			const fresh = list.filter((item) => {
				const at = typeof item?.at === "string" ? Date.parse(item.at) : Number.NaN;
				return !Number.isNaN(at) && now - at <= PENDING_DOWNLOAD_TTL_MS;
			});
			if (fresh.length !== list.length) this.sidecar.pendingDownloads = fresh;
			return fresh.find((item) => item.packageName === packageName && item.version === version) ?? null;
		}
		/** 安装成功后移除该记录；失败的记录保留（不重复噪音，也不给"失败文件重试"留下歧义）。 */
		dropPendingDownload(record) {
			const list = Array.isArray(this.sidecar.pendingDownloads) ? this.sidecar.pendingDownloads : [];
			this.sidecar.pendingDownloads = list.filter((item) => !(item !== null && typeof item === "object" && item.packageName === record.packageName && item.version === record.version));
		}
		//#region 宿主兼容门禁（T2）：install/update 之前判定宿主是否复核过
		/**
		 * 跑一次门禁：返回被拒包的中文可执行原因（空数组 = 全放行）。
		 * 宿主事实由 `preflightHostGate` 组装（轻量：env 覆盖 > 首启画像 > profile 名 / Electron 信号）；
		 * 门禁模块/复核表不可用 → 放行并记日志（绝不因为取不到证据就拒绝安装）。
		 */
		async hostGateRefusals(mode, targets) {
			try {
				if (HOST_GATE_PREFLIGHT === null) HOST_GATE_PREFLIGHT = import("./preflight.mjs");
				const [compat, preflight] = await Promise.all([loadCompatModule(), HOST_GATE_PREFLIGHT]);
				const refused = [];
				for (const target of targets) {
					const verdict = await preflight.preflightHostGate({ target, mode, profileDir: this.location?.directory ?? null, profileName: this.location?.profileName ?? null, peerInstalled: (name) => packageInfoOf(name, this.baseUrl).isNpmPackage === true });
					if (verdict.audit?.shouldRecord === true) compat.recordGateAudit({ entry: verdict.audit.entry });
					if (verdict.allowed === true) {
						if (verdict.verdict !== "pass") this.log("hostGate", `${mode} ${target?.name ?? "?"} 放行（${verdict.verdict}/${verdict.code}）`);
						continue;
					}
					const detail = (verdict.reasons ?? []).filter((reason) => reason.severity === "refuse").map((reason) => reason.message).join("；").replace(/[。；\s]+$/, "");
					refused.push({ name: target?.name ?? null, message: `宿主兼容门禁拒绝安装/更新（code=host-gate-refused / ${verdict.code}）：${detail || "该宿主未通过复核"}；如确认要在未验证宿主上继续，请设置环境变量 ${compat.FORCE_ENV}=1 后重试（每次强制都会追加审计 <DSH_HOME>/.drydock/compat-audit.jsonl）。` });
				}
				return refused;
			} catch (error) {
				this.log("hostGate", `门禁不可用，按放行处理：${error instanceof Error ? error.message : String(error)}`);
				return [];
			}
		}
		//#endregion
		/**
		 * 1.2.0 A4（§3.6.4）· 隔离试跑门禁（**默认关**；`DSH_DRYDOCK_PROBE=1` 才启用）。
		 *
		 * 语义（fail-closed 只对「probe 明确失败」）：
		 *   · probe 失败 → 拒绝（code=`install-probe-failed`，message 带证据路径）；
		 *   · probe 超时 → 放行 + warn（`probe-timeout`，绝不把「没测完」当「坏」）；
		 *   · probe 不可用（无 pnpm / 无网络 / 模块加载失败）→ 放行 + warn。
		 *
		 * 安全边界（必须与 README / SECURITY / UI 三处口径一致）：
		 *   **probe 会以当前用户权限执行第三方插件代码，不是沙箱，不做恶意代码判定。**
		 *   它只回答「这个包能不能装上、能不能拉起引擎」，不能回答「这个包安不安全」。
		 */
		async probeGateRefusals(mode, targets) {
			const enabled = String(process.env.DSH_DRYDOCK_PROBE ?? "").trim() === "1" || this.probeEnabled === true;
			if (!enabled) return { refused: [], warnings: [] };
			try {
				const probe = await import("./probe.mjs");
				const preflight = await import("./preflight.mjs");
				const dshHome = (() => { try { return resolveDshHome(); } catch { return null; } })();
				const form = typeof this.hostFormOf === "function" ? this.hostFormOf(dshHome) : "unknown";
				const kernel = typeof preflight.detectHostKernelVersion === "function" ? preflight.detectHostKernelVersion(this.baseUrl) : null;
				const specs = targets.map((target) => ({
					...target,
					spec: target?.spec ?? (target?.version ? `${target.name}@${target.version}` : target?.name)
				}));
				const result = await probe.probeRefusals(mode, specs, {
					probe: true,
					env: process.env,
					host: { form: form ?? "unknown", version: kernel?.version ?? null },
					evidenceDir: dshHome === null ? undefined : join(dshHome, ".drydock", "probe-evidence"),
					log: (message) => this.log("probeGate", message)
				});
				for (const warning of result.warnings ?? []) this.log("probeGate", `${warning.code}：${warning.message}`);
				return { refused: result.refused ?? [], warnings: result.warnings ?? [] };
			} catch (error) {
				this.log("probeGate", `隔离试跑门禁不可用，按放行处理：${error instanceof Error ? error.message : String(error)}`);
				return { refused: [], warnings: [] };
			}
		}
		//#endregion
		/**
		 * 扫描下载目录并安装 **有 provenance 记录** 的 npm 包归档。
		 *
		 * 1.0.2 之前这里是"目录里任何 .tgz 都自动 pnpm add"，等于给 $DSH_HOME/downloads
		 * 开了一个免校验的代码投放口（B 报告 S1）：能往该目录写文件的人（同机进程、同步盘、
		 * 恶意 zip 解压）就能让 pnpm 在 host 里执行生命周期脚本，1.0.2 的摘要门禁在此完全旁路。
		 *
		 * 现在的判定顺序：
		 *  1) 只接受 .tgz / .tar.gz（.zip 直接拒绝，pnpm 无法作为包安装）；
		 *  2) 用 node:zlib 读归档内 `package/package.json` → 得到它自称的 name/version；
		 *  3) 在 sidecar.pendingDownloads 里找同 name+version 且未过期（7 天）的记录 ——
		 *     没有记录 = 不是本管理器生成的下载链接 → 拒绝并写 .failed；
		 *  4) 记录带摘要（integrity/shasum）→ 流式校验一致才继续；只有 size 不算校验；
		 *  5) 之后才进入原有 installDownloadedArchive（稳定暂存 -> pnpm -> dsh 清单校验 ->
		 *     profile 自检 -> 失败回滚），成功后移除记录。
		 * 失败文件写 `.failed` stamp：删掉 `.failed` 即"显式确认后重试"。
		 */
		async checkDownloads() {
			return await this.serialize(async () => {
				const dir = this.downloadDir();
				const installed = [];
				const failed = [];
				let files = [];
				try {
					mkdirSync(dir, { recursive: true });
					files = readdirSync(dir).filter((name) => /\.(tgz|tar\.gz|zip)$/i.test(name));
				} catch (error) {
					return { installed, failed, message: `下载目录不可用: ${error instanceof Error ? error.message : String(error)}` };
				}
				for (const name of files) {
					const file = join(dir, name);
					const stamp = join(dir, `.${name}.installed`);
					const failedStamp = join(dir, `.${name}.failed`);
					if (existsSync(stamp) || existsSync(failedStamp)) continue;
					const reject = (message) => {
						try {
							writeFileSync(failedStamp, `${new Date().toISOString()}\n${message}\n`, "utf8");
						} catch { /* stamp 写不进去不影响判定 */ }
						failed.push({ name, message });
						this.log("checkDownloads", `rejected ${name}: ${message}`);
					};
					if (!/\.(tgz|tar\.gz)$/i.test(name)) {
						reject("只支持 npm 包归档（.tgz / .tar.gz）；.zip 不能作为 npm 包安装，已拒绝（删除该 .failed 标记可重试）。");
						continue;
					}
					// 步骤 2：读归档内 package.json —— 先确定"这个文件声称自己是哪个包哪个版本"
					const manifest = readArchivePackageManifest(file);
					if (manifest === null) {
						reject("不是有效的 npm 包归档（读不到 package/package.json），无法校验来源，已拒绝（删除该 .failed 标记可重试）。");
						continue;
					}
					// 步骤 3：provenance 记录是唯一入口凭证
					const record = this.findPendingDownload(manifest.name, manifest.version);
					if (record === null) {
						reject(`未找到来源记录（不是本管理器生成的下载链接）：${manifest.name}@${manifest.version}。确认可信后再删除 .failed 重试（或先在管理器中重新生成该包的下载链接）。`);
						continue;
					}
					// 步骤 4：有摘要就流式校验（摘要不符 = 内容可能被替换，硬拒绝）。
					// C-01：无摘要的记录默认拒绝；只有记录显式标记 unverified 且当前配置仍允许
					// 未验证下载时，才按「来源记录放行、但不宣称已校验」处理。
					const proof = await verifyArchiveDigest(file, record.expect, {
						allowUnverified: record.unverified === true && this.security.unverifiedDownloads === "allow"
					});
					if (!proof.ok) {
						reject(proof.message ?? "归档摘要校验失败，已拒绝安装。");
						continue;
					}
					// 下载轮询也会走到这里；只在真的要写入 profile 前拦，纯检查目录不打扰用户。
					this.assertAgentSessionsIdle();
					const outcome = await this.installDownloadedArchive(name, file);
					if (outcome.ok) {
						writeFileSync(stamp, new Date().toISOString(), "utf8");
						installed.push(name);
						this.dropPendingDownload(record);
						// 1.1.6（item 4）：下载安装成功也要给进度留痕——客户端超窗后靠轮询 updateProgress 补看结果。
						this.progressAdvance(manifest.name, "updated", `下载安装完成：${manifest.name}@${manifest.version}，重启 profile 后生效。`);
						this.log("checkDownloads", `installed ${name} (${manifest.name}@${manifest.version}${proof.verified ? "，摘要已校验" : "，来源记录无摘要"}）`);
					} else {
						reject(outcome.message);
					}
				}
				// pendingDownloads 可能被安装成功/过期清理改动过 → 落盘（写失败不改变本次结果）
				try {
					await writeSidecarState(this.location, this.sidecar);
				} catch (error) {
					this.log("checkDownloads", `sidecar write failed: ${error instanceof Error ? error.message : String(error)}`);
				}
				return { installed, failed, message: null };
			});
		}
		/**
		 * 把归档落到 profile 内的稳定位置再交给 pnpm。
		 * 不能从 tmpdir 安装：pnpm 会把该路径写进 `dependencies`（`file:<路径>`），
		 * 临时目录一删，下一次 `pnpm install` / 任何解析 manifest 的操作就会 ENOENT
		 * （历史实现里 marketInstall / updateOne 下载后 cleanupDownload 就属于这一类）。
		 * 落点文件名做 ASCII 化，顺带规避 Windows cmd 的空白/% 展开面。
		 */
		stageArchiveForInstall(sourceFile, originalName) {
			const vendorDir = join(this.location.directory, "vendor", "downloads");
			mkdirSync(vendorDir, { recursive: true });
			const raw = String(originalName ?? "package.tgz");
			const ext = /\.tar\.gz$/i.test(raw) ? ".tar.gz" : ".tgz";
			const base = raw.replace(/\.(tgz|tar\.gz)$/i, "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "package";
			const digest = createHash("sha1").update(raw).digest("hex").slice(0, 8);
			const target = join(vendorDir, `${base}-${digest}${ext}`);
			copyFileSync(sourceFile, target);
			return target;
		}
		/** 删除暂存归档（仅在包已从 dependencies 移除后调用，避免制造悬空 file: 说明）。 */
		releaseStagedArchive(target) {
			if (typeof target !== "string" || target === "") return;
			try {
				unlinkSync(target);
			} catch { /* ignore */ }
		}
		/**
		 * 仅当没有任何依赖 spec 引用该暂存归档时才删除。
		 * 关键：同一个包被第二个归档重新安装时，dependencies 的键没变（added 为空），
		 * 但 spec 已经指向新归档 —— 此时删掉新归档会让下一次 `pnpm install` 直接 ENOENT。
		 */
		releaseStagedArchiveIfUnreferenced(target) {
			if (typeof target !== "string" || target === "") return;
			const deps = this.readManifestNow()?.dependencies ?? {};
			const name = basename(String(target).replace(/\\/g, "/"));
			const referenced = Object.values(deps).some((spec) => typeof spec === "string" && basename(spec.replace(/\\/g, "/")) === name);
			if (referenced) return;
			this.releaseStagedArchive(target);
		}
		/** 清理 vendor/downloads 中不再被 dependencies 引用的暂存归档（被引用的永不删除）。 */
		pruneVendorDownloads() {
			const dir = join(this.location.directory, "vendor", "downloads");
			let names = [];
			try {
				names = readdirSync(dir);
			} catch {
				return;
			}
			const deps = this.readManifestNow()?.dependencies ?? {};
			const referenced = new Set(
				Object.values(deps)
					.filter((spec) => typeof spec === "string")
					.map((spec) => basename(spec.replace(/\\/g, "/")))
			);
			for (const name of names) {
				if (referenced.has(name)) continue;
				this.releaseStagedArchive(join(dir, name));
			}
		}
		/**
		 * 安装单个下载归档（H4）：稳定暂存 -> pnpm add -> dsh 清单校验 -> profile 自检 -> 失败回滚。
		 * @returns {{ok: boolean, message: string|null, added: string[]}}
		 */
		async installDownloadedArchive(name, file) {
			const before = readProfileDeps(this.location);
			// 1.1.1 宿主兼容门禁：pnpm 之前拦（tgz 的 manifest 从包内 package.json 读；读不到 → warn 不拦）
			const gateRefusals = await this.hostGateRefusals("install", [readArchivePackageManifest(file) ?? { name, version: null }]);
			if (gateRefusals.length > 0) return { ok: false, code: "host-gate-refused", message: gateRefusals[0].message, added: [] };
			// 1.2.0 A4：probe 门禁（默认关；显式开启时失败即拒、超时/不可用放行+warn）
			const probeGate = await this.probeGateRefusals("install", [{ ...(readArchivePackageManifest(file) ?? { name, version: null }), spec: file }]);
			if (probeGate.refused.length > 0) return { ok: false, code: probeGate.refused[0].code ?? "install-probe-failed", message: probeGate.refused[0].message, added: [] };
			let staged = null;
			let added = [];
			try {
				staged = this.stageArchiveForInstall(file, name);
				const result = await spawnPnpm(["add", staged], this.location.directory);
				const after = readProfileDeps(this.location);
				added = Object.keys(after).filter((dep) => before[dep] === void 0);
				if (result.status !== 0) {
					const residuals = await this.rollbackDownloadedPackages(added);
					this.releaseStagedArchiveIfUnreferenced(staged);
					this.pruneVendorDownloads();
					return {
						ok: false,
						message: `pnpm 安装失败: ${result.error ?? "未知错误"}` + (added.length > 0 ? `（已清理本次新增 ${added.join(", ")}${residuals.length > 0 ? `，残留 ${residuals.join(", ")}` : ""}）` : ""),
						added
					};
				}
				if (added.length === 0) {
					// 依赖键没变（例如同名包被新归档覆盖）：暂存文件可能正被 spec 引用，不能盲删
					this.releaseStagedArchiveIfUnreferenced(staged);
					this.pruneVendorDownloads();
					return { ok: true, message: null, added };
				}
				// 装后校验一：必须声明 dsh 清单（与 marketInstall 同款防砖校验）
				const bad = added.filter((dep) => {
					try {
						const manifest = JSON.parse(readFileSync(join(this.location.directory, "node_modules", dep, "package.json"), "utf8"));
						const dsh = manifest?.dsh;
						return dsh === void 0 || (dsh.bundle === void 0 && dsh.client === void 0);
					} catch {
						return true;
					}
				});
				if (bad.length > 0) {
					const residuals = await this.rollbackDownloadedPackages(bad);
					this.releaseStagedArchiveIfUnreferenced(staged);
					this.pruneVendorDownloads();
					return {
						ok: false,
						message: `不是 dsh 插件（缺少 dsh.bundle / dsh.client）：${bad.join(", ")}，已回滚` + (residuals.length > 0 ? `（残留 ${residuals.join(", ")}）` : ""),
						added
					};
				}
				// 装后校验二：profile 启动前自检（bundles / patch 可解析）
				const verify = this.verifyProfileNow();
				if (!verify.ok) {
					const residuals = await this.rollbackDownloadedPackages(added);
					this.releaseStagedArchiveIfUnreferenced(staged);
					this.pruneVendorDownloads();
					return {
						ok: false,
						message: `安装后自检未通过（${verify.issues.map((issue) => `${issue.name}: ${issue.reason}`).join("；")}），已回滚` + (residuals.length > 0 ? `（残留 ${residuals.join(", ")}）` : ""),
						added
					};
				}
				this.pruneVendorDownloads();
				this.log("checkDownloads", `${name} -> vendor/downloads/${basename(staged)}`);
				return { ok: true, message: null, added };
			} catch (error) {
				if (added.length > 0) await this.rollbackDownloadedPackages(added).catch(() => { /* 回滚失败已在 stamp 里体现 */ });
				this.releaseStagedArchiveIfUnreferenced(staged);
				return { ok: false, message: `安装异常: ${error instanceof Error ? error.message : String(error)}`, added };
			}
		}
		/** 回滚下载目录安装：pnpm remove + 兜底删目录 + 复原 manifest 依赖；返回仍残留的包名。 */
		async rollbackDownloadedPackages(names) {
			const residuals = [];
			for (const dep of names) {
				const result = await spawnPnpm(["remove", dep, "--config.minimumReleaseAge=0"], this.location.directory);
				const target = join(this.location.directory, "node_modules", dep);
				if (result.status !== 0 || existsSync(target)) {
					try {
						await rm(target, { recursive: true, force: true, maxRetries: 2, retryDelay: 200 });
					} catch { /* 仍被锁定 */ }
				}
				if (existsSync(target)) residuals.push(dep);
			}
			const manifest = this.readManifestNow();
			if (manifest !== null && typeof manifest.dependencies === "object" && manifest.dependencies !== null) {
				let changed = false;
				for (const dep of names) {
					if (manifest.dependencies[dep] !== void 0) {
						delete manifest.dependencies[dep];
						changed = true;
					}
				}
				if (changed) {
					try {
						writeFileSync(join(this.location.directory, "package.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
					} catch { /* 复原失败：dependencies 里留一条无 node_modules 的记录也不阻塞启动 */ }
				}
			}
			this.profileDeps = readProfileDeps(this.location);
			return residuals;
		}
		/**
		 * 安全修复（CWE-494）配套：按「刷新时命中的那个源」定位安装源。
		 * 不能沿用 `sources.find(name)` + "查不到就随便拿一个启用源" 的兜底：源名称允许
		 * 重复/可随时改，错配时会拿 github 源的版本用 registry 的 pnpm 装法去装（或反过来），
		 * 等于绕过 registry 权威判定。这里按 URL（配置按 URL 去重）定位，再退回「名字唯一且
		 * 类型一致」，都不行就明确报「配置已变更」，绝不乱猜。
		 * @returns {{source?: object, message?: string}} source 为空时 message 是给用户看的中文原因。
		 */
		bestSourceOf(best) {
			const enabled = this.sources.filter((s) => s?.enabled === true);
			if (enabled.length === 0) return { source: void 0, message: "没有启用的更新源。" };
			if (typeof best?.sourceUrl === "string" && best.sourceUrl !== "") {
				const exact = enabled.find((s) => s.url === best.sourceUrl);
				if (exact !== void 0) return { source: exact };
			}
			const wantedType = typeof best?.sourceType === "string" ? normalizeSourceType(best.sourceType) : null;
			const byName = enabled.filter((s) => s.name === best?.sourceName && (wantedType === null || normalizeSourceType(s.type) === wantedType));
			if (byName.length === 1) return { source: byName[0] };
			return { source: void 0, message: "找不到提供该版本的更新源（更新源配置可能已变更），请先重新检查更新。" };
		}
		/**
		 * 解析某包在 github 源的下载链接（供浏览器/NDM 手动下载）。
		 * 1.0.3：生成链接的同时把期望（URL + name@version + 摘要）写进 sidecar.pendingDownloads，
		 * 下载到 $DSH_HOME/downloads 后 checkDownloads 只认这些记录（B 报告 S1 provenance）。
		 */
		async resolveDownloadUrl(packageName) {
			return await this.serialize(async () => {
				const best = LATEST_CACHE.get(packageName);
				const info = packageInfoOf(packageName, this.baseUrl);
				if (best === void 0 || best.sourceName === null) return { url: null, message: "没有可用的更新源信息，请先刷新检查更新。" };
				const found = this.bestSourceOf(best);
				if (found.source === void 0) return { url: null, message: found.message };
				const target = await resolveSourceDownloadUrl(found.source, best, { allowUnverifiedFallback: this.security.unverifiedDownloads === "allow" });
				if (target === null) return { url: null, message: "无法解析下载链接（该源未提供发布资产）。" };
				// C-01：默认 deny 时不可验证的来源不返回可下载 URL、也不写 pendingDownloads
				if (target.url === null) return { url: null, message: target.note ?? "该来源无法校验完整性，按默认安全策略已拒绝下载。" };
				this.rememberPendingDownload({ url: target.url, packageName, version: best.version, sourceName: found.source.name, expect: target.expect, unverified: target.allowUnverified === true });
				await writeSidecarState(this.location, this.sidecar);
				return { url: target.url, message: target.note ?? null, sourceName: found.source.name, installedVersion: info.installedVersion, latestVersion: best.version };
			});
		}
		//#endregion
		//#region 启动前自检（自动化救援：坏 bundle 会在 boot 时让引擎起不来）
		/** 校验 profile：bundles 可解析性 + patch 可解析性。 */
		verifyProfile() {
			const result = this.verifyProfileNow();
			const bundles = this.readManifestNow()?.dsh?.profile?.bundles ?? [];
			this.log("verifyProfile", `bundles=${bundles.length} issues=${result.issues.length}`);
			return result;
		}
		/**
		 * 1.3.2-rc.2（C）：桌面安全修复（fixProfile 的桌面分支）。
		 * 只通过官方 setBundleEnabled(name,false) 关闭不可解析的 bundle（不 remove、不直接写 package.json）；
		 * cordis.patch.yml 损坏时绝不写文件：给人工/离线修复指引（dsh-drydock-boot --repair-only）。
		 * 最后再 verifyProfileNow()，ok 取修复后的真实结果。
		 */
		async desktopFixProfile() {
			return await this.serializeGuarded(async () => {
				const manager = this.desktopManager();
				const before = this.verifyProfileNow();
				const actions = [];
				let mutated = false;
				for (const issue of before.issues) {
					if (issue.kind === "bundle") {
						let result;
						try {
							result = await manager.setBundleEnabled(issue.name, false);
						} catch (error) {
							result = this.desktopCallFailed("enable", issue.name, error);
						}
						const outcome = describeChange(result);
						if (outcome.ok) {
							mutated = true;
							actions.push({ action: "disable-bundle", detail: `已通过官方插件管理器停用无法解析的 bundle ${issue.name}（官方委托）。${outcome.restartRequired ? outcome.message : ""}` });
							this.log("fixProfile", `[desktop delegated] disabled broken bundle ${issue.name}`);
						} else if (outcome.code === "management-required") {
							// 官方 setBundleEnabled 对承载 PROTECTED_PLUGINS（插件管理器/界面必需）的 bundle 返回 management-required（如 dsh-base / dsh-web-app）；
							// 这是官方锁，不是临时失败：drydock 不绕过，只给人工/离线修复指引。
							actions.push({ action: "manual", detail: `官方插件管理器拒绝停用 ${issue.name}（management-required）：该 bundle 承载官方保护的插件，drydock 不会绕过官方锁。请退出 DSH 桌面版后重装或离线修复该官方 bundle。` });
							this.log("fixProfile", `[desktop delegated] ${issue.name} is protected (management-required); manual repair required`);
						} else {
							actions.push({ action: "disable-bundle", detail: `停用无法解析的 bundle ${issue.name} 失败：${outcome.message}` });
						}
					} else if (issue.kind === "patch") {
						actions.push({ action: "manual-patch", detail: `cordis.patch.yml 无法解析（${issue.reason}）：桌面形态不自动改写 profile 补丁。请从系统托盘退出 DSH 桌面版后运行 dsh-drydock-boot --repair-only 离线修复，或手动修复该文件。` });
					} else {
						actions.push({ action: "manual", detail: `${issue.name} 无法解析（${issue.reason}）：桌面形态不直接写 profile 文件，请退出桌面版后离线修复。` });
					}
				}
				const after = this.verifyProfileNow();
				if (mutated) {
					if (this.officialCache !== null) { try { this.officialCache.invalidate("desktop fixProfile"); } catch { /* 忽略 */ } }
					PACKAGE_CACHE.clear();
					clearReadmeIntroCache();
					DEPENDENCY_CACHE.at = 0;
					DEPENDENCY_CACHE.data = null;
					this.profileDeps = readProfileDeps(this.location);
				}
				this.log("fixProfile", `[desktop delegated] ok=${after.ok} issues=${after.issues.length}`);
				return {
					ok: after.ok,
					actions: actions.length > 0 ? actions : [{ action: "none", detail: "未发现问题" }],
					message: after.ok
						? (before.ok ? null : "已通过官方插件管理器修复，重启桌面应用后生效。")
						: `仍有 ${after.issues.length} 项无法自动修复，请按提示手动/离线处理。`
				};
			});
		}
		/** 自动救援：隔离坏 bundle（备份 -> 从 bundles/dependencies 移除）并修复坏 patch。 */
		async fixProfile() {
			// 1.3.2-rc.2（C）：桌面形态改走安全分支（不写 profile 清单/补丁，只经官方委托停用坏 bundle）。
			if (this.dd.current().form === "desktop") return await this.desktopFixProfile();
			return await this.serializeGuarded(async () => {
				const actions = [];
				const manifestPath = join(this.location.directory, "package.json");
				let manifest;
				try {
					manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
				} catch (error) {
					return { ok: false, actions, message: `package.json 无法解析: ${error instanceof Error ? error.message : String(error)}` };
				}
				const bundles = manifest?.dsh?.profile?.bundles ?? [];
				const broken = bundles.filter((bundle) => !resolveBundleExportsPatch(bundle, this.baseUrl, this.location.directory));
				if (broken.length > 0) {
					const backup = `${manifestPath}.rescue-bak-${Date.now()}`;
					writeFileSync(backup, JSON.stringify(manifest, null, 2) + "\n", "utf8");
					manifest.dsh.profile.bundles = bundles.filter((b) => !broken.includes(b));
					for (const b of broken) {
						if (manifest.dependencies?.[b] !== void 0) delete manifest.dependencies[b];
					}
					writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
					actions.push({ action: "quarantine-bundles", detail: `已隔离 ${broken.join(", ")}（备份 ${backup}）` });
					this.log("fixProfile", `quarantined bundles: ${broken.join(", ")}`);
				}
				const patchPath = join(this.location.directory, PATCH_FILENAME);
				if (existsSync(patchPath)) {
					let patchOk = true;
					// parseDocument 收集错误不抛异常；不能在此用 require("yaml")（host bundle 无 require）
					const patchDoc = parseDocument(readFileSync(patchPath, "utf8"));
					if (patchDoc.errors.length > 0 || !Array.isArray(patchDoc.toJS())) {
						patchOk = false;
					}
					if (!patchOk) {
						const backup = `${patchPath}.rescue-bak-${Date.now()}`;
						writeFileSync(backup, readFileSync(patchPath, "utf8"), "utf8");
						writeFileSync(patchPath, "# restored by drydock rescue\n[]\n", "utf8");
						actions.push({ action: "restore-patch", detail: `cordis.patch.yml 已还原为空（备份 ${backup}）` });
						this.log("fixProfile", "restored cordis.patch.yml");
					}
				}
				this.profileDeps = readProfileDeps(this.location);
				if (actions.length === 0) actions.push({ action: "none", detail: "未发现问题" });
				return { ok: true, actions, message: actions.length > 1 ? "已修复，重启引擎后生效。" : null };
			});
		}
		//#endregion
		/**
		 * 批量更新的"可合并"预判（只读）：只对「registry 源 + 确有更新 + 已解析到目标版本」的包返回目标；
		 * 其余（未托管 / 管理器自身 / link·file / github 源 / 无版本 / 已最新）返回 null，
		 * 交给 `updateOne` 走原有单包路径（错误文案、下载器、回滚都不变）。
		 */
		async resolveBatchTarget(packageName) {
			const spec = this.profileDeps[packageName];
			if (spec === void 0 || packageName === SELF_MODULE || /^(link:|workspace:)/.test(spec)) return null;
			const installed = packageInfoOf(packageName, this.baseUrl).installedVersion;
			let best = LATEST_CACHE.get(packageName);
			if (best === void 0 || best.version === null) {
				best = await refreshLatest(packageName, this.sources, { force: true });
			}
			if (best.version === null) return null;
			if (installed !== null && compareVersions(best.version, installed) <= 0) return null;
			const found = this.bestSourceOf(best);
			if (found.source === void 0 || found.source.type !== "registry") return null;
			return { packageName, version: best.version, source: found.source };
		}
		/**
		 * 更新（内置下载器路径，registry 源 pnpm 直装；github 源走通用下载器）。
		 *
		 * 1.1.0 性能收口（审查 P2「批量更新 = N 次串行 pnpm」）：同一 registry 源的多包更新先合并成
		 * **一次** `pnpm add a@v1 b@v2 …`；合并失败再按包拆分重试（失败原因逐包呈现，不丢信息）。
		 * github 源 / 无法合并的包仍走 `updateOne`（下载器路径不与 pnpm 混跑）。
		 */
		async update(packageNames) {
			if (this.dd.current().form === "desktop") return await this.desktopUpdate(packageNames);
			return await this.serializeGuarded(async () => {
				const names = (packageNames ?? []).filter((name) => typeof name === "string");
				const items = new Array(names.length).fill(null);
				// 1.1.6（item 2）：整轮更新挂进度状态机（updateProgress RPC 供客户端 1.5s 轮询）；
				// 状态机不可用只退化为「无进度」，绝不影响更新本身。
				const progressOn = await this.progressBegin(names.length, names);
				const candidates = [];
				for (let i = 0; i < names.length; i++) {
					let target = null;
					try {
						target = await this.resolveBatchTarget(names[i]);
					} catch {
						target = null;
					}
					if (target !== null) {
						candidates.push({ name: target.packageName, version: target.version, registry: target.source.url, index: i });
					}
				}
				const groups = groupRegistryInstalls(candidates);
				for (const group of groups) {
					const specs = group.items.map((item) => `${item.name}@${item.version}`);
					// 1.1.1 宿主兼容门禁：整组先过一遍（宿主维度：形态 / 内核）
					// 1.1.6（item 6）目标维度补强：拉目标版本完整清单校验 engines.dsh / peerDependencies 范围
					const gateRefusals = await this.hostGateRefusals("update", group.items);
					// 1.2.0 A4：probe 门禁（默认关）。整组一起试跑；失败项按 name 回填到 allRefusals。
					const probeGate = await this.probeGateRefusals("update", group.items.map((item) => ({ ...item, spec: `${item.name}@${item.version}` })));
					const rangeGate = await this.assessUpdateTargets(group.registry, group.items);
					const allRefusals = [
						...gateRefusals.map((refusal) => ({ ...refusal, code: "host-gate-refused" })),
						...probeGate.refused.map((refusal) => ({ ...refusal, code: refusal.code ?? "install-probe-failed" })),
						...rangeGate.refusals.map((refusal) => ({ ...refusal, code: refusal.code || "version-range-refused" }))
					];
					if (allRefusals.length > 0) {
						for (const refusal of allRefusals) {
							const item = group.items.find((entry) => entry.name === refusal.name);
							if (item === void 0) continue;
							items[item.index] = { packageName: item.name, status: "failed", code: refusal.code, message: refusal.message, installedVersion: packageInfoOf(item.name, this.baseUrl).installedVersion, latestVersion: item.version };
							this.progressAdvance(item.name, "failed", refusal.message);
						}
						this.log("update", `兼容门禁/版本范围校验拦下 ${allRefusals.length} 个包（本组不执行 pnpm add）`);
						continue;
					}
					// 1.1.6（item 5）：更新前记下旧精确版本，成功后写「可一键回滚」的操作历史
					const oldVersions = new Map(group.items.map((item) => [item.name, packageInfoOf(item.name, this.baseUrl).installedVersion]));
					const result = await spawnPnpm(["add", ...specs, "--registry", group.registry], this.location.directory);
					if (result.status === 0) {
						for (const item of group.items) {
							PACKAGE_CACHE.delete(`${this.baseUrl}\0${item.name}`);
							README_INTRO_CACHE.delete(item.name);
							const newInstalled = packageInfoOf(item.name, this.baseUrl).installedVersion;
							const notes = rangeGate.warnings.filter((entry) => entry.name === item.name).map((entry) => entry.message).join("；");
							items[item.index] = {
								packageName: item.name,
								status: "updated",
								message: "已更新到 " + (newInstalled ?? item.version) + "，重启 profile 后生效。" + (notes !== "" ? `（注意：${notes}）` : "") + "（可在「历史」里一键回滚本次更新。）",
								installedVersion: newInstalled,
								latestVersion: item.version
							};
							this.progressAdvance(item.name, "updated", items[item.index].message);
							const oldInstalled = oldVersions.get(item.name) ?? null;
							await this.recordHistory(
								"update",
								`更新 ${item.name}（${oldInstalled ?? "?"} → ${newInstalled ?? item.version}）`,
								`registry 源 pnpm 直装 @ ${group.registry}`,
								{ type: "restore-version", packageName: item.name, spec: oldInstalled },
								"ok"
							);
						}
						VERSION_CACHE.clear();
						this.log("update", `batch pnpm add（${group.items.length} 包）@ ${group.registry} -> ok`);
					} else {
						this.log("update", `batch pnpm add @ ${group.registry} 失败（${result.error ?? `exit ${result.status}`}）：按包拆分重试`);
					}
				}
				for (let i = 0; i < names.length; i++) {
					if (items[i] !== null) continue;
					const item = await this.updateOne(names[i]);
					this.log("update", `${names[i]} -> ${item.status}`);
					items[i] = item;
					this.progressAdvance(item.packageName ?? names[i], item.status, item.message);
				}
				if (progressOn) {
					const updated = items.filter((item) => item?.status === "updated").length;
					const failed = items.filter((item) => item?.status === "failed").length;
					if (names.length > 0 && failed === names.length) this.progressFail(`${failed} 个包全部更新失败`);
					else this.progressFinish(`${updated}/${names.length} 个包已更新`);
				}
				this.profileDeps = readProfileDeps(this.location);
				return { items, snapshot: this.snapshot() };
			});
		}
		//#region 1.1.6 更新体验：进度轮询（item 2）+ 目标版本范围校验（item 6）
		/**
		 * 进度状态机：begin。若上一轮还在 running（不该发生，防御并发/嵌套），沿用现有轮次并返回 false
		 * ——调用方据此决定是否需要 finish/fail 收尾。
		 */
		async progressBegin(total, names) {
			try {
				const { createUpdateProgress } = await loadUpdateProgressModule();
				if (this.progressTracker === void 0 || this.progressTracker === null) this.progressTracker = createUpdateProgress();
				if (this.progressTracker.snapshot().state === "running") return false;
				this.progressTracker.begin(total, names);
				return true;
			} catch {
				return false;
			}
		}
		/** 进度推进 / 收尾：任何异常都吞掉——进度反馈绝不能让更新本身失败。 */
		progressAdvance(packageName, status, message) {
			try { this.progressTracker?.advance(packageName, { status, message }); } catch { /* 进度不可用不算错 */ }
		}
		progressFinish(summary) {
			try { this.progressTracker?.finish(summary); } catch { /* 同上 */ }
		}
		progressFail(reason) {
			try { this.progressTracker?.fail(reason); } catch { /* 同上 */ }
		}
		/** `updateProgress` RPC：客户端在长更新期间轮询这个快照做可见反馈。 */
		async updateProgress() {
			try {
				if (this.progressTracker === void 0 || this.progressTracker === null) {
					const { createUpdateProgress } = await loadUpdateProgressModule();
					this.progressTracker = createUpdateProgress();
				}
				return this.progressTracker.snapshot();
			} catch (error) {
				return {
					state: "idle", total: 0, done: 0, current: null, items: [],
					summary: null, reason: `进度状态机不可用: ${error instanceof Error ? error.message : String(error)}`,
					startedAt: null, finishedAt: null
				};
			}
		}
		/**
		 * 宿主安装树里某个包的已装版本（peer 裁决用回退）。
		 *
		 * 官方内建件（如 `@deepseek-ai/cordis`）装在本机 dsh 的 node_modules 里，**不在** profile 依赖中；
		 * `packageInfoOf` 只查 profile，于是更新门禁/预演体检会把「已装的 peer」误报成缺失。
		 * 这里以 dsh 自己的入口（`process.argv[1]`）为解析锚点，查得到就返回版本，查不到返回 null（结论不变）。
		 */
		hostInstalledVersion(name) {
			try {
				const entry = process.argv[1];
				if (typeof entry !== "string" || entry === "") return null;
				const file = nodeModule.createRequire(entry).resolve(`${name}/package.json`);
				const pkg = JSON.parse(readFileSync(file, "utf8"));
				return typeof pkg?.version === "string" && pkg.version !== "" ? pkg.version : null;
			} catch {
				return null;
			}
		}
		/**
		 * 1.1.6（item 6）：registry 目标版本的真实范围校验。
		 * 背景：缩略 packument 只有 dist-tags，宿主门禁拿不到目标版的 engines/peers → 只能 warn 不拦；
		 * 这里改用 `{registry}/{pkg}/{version}` 全量单版清单端点，按 update-gate 的裁决硬拦。
		 * fail-open：校验器不可用 / 清单取不到 → 只产 warning 放行（与 hostGateRefusals 语义一致）。
		 */
		async assessUpdateTargets(registryUrl, targets) {
			const refusals = [];
			const warnings = [];
			try {
				const gate = await loadUpdateGateModule();
				let kernelVersion = null;
				try {
					const preflight = await import("./preflight.mjs");
					kernelVersion = preflight.detectHostKernelVersion(this.location?.directory ?? null)?.version ?? null;
				} catch { /* 内核版本探测失败 → 交给 gate 按 null 处理 */ }
				// 1.2.5（P2-8）：逐包串行的 registry 单版清单请求（组合上限 20 包时最坏 20 × 8s = 160s，
				// 而且直接阻塞在「点预演/点更新」的 RPC 响应里）→ 限流并行（4 路）+ 2 分钟裁决缓存。
				const list = Array.isArray(targets)
					? targets.filter((target) => target !== null && typeof target?.name === "string" && typeof target?.version === "string")
					: [];
				const cache = this.updateGateCache instanceof Map ? this.updateGateCache : (this.updateGateCache = new Map());
				const CACHE_TTL_MS = 2 * 60 * 1000;
				const now = Date.now();
				const verdicts = new Array(list.length);
				const pending = [];
				list.forEach((target, index) => {
					const cacheKey = `${registryUrl}|${target.name}@${target.version}|${kernelVersion ?? ""}`;
					const hit = cache.get(cacheKey);
					if (hit !== void 0 && hit !== null && now - hit.at <= CACHE_TTL_MS) {
						verdicts[index] = hit.verdict;
					} else {
						pending.push({ index, target, cacheKey });
					}
				});
				const CONCURRENCY = 4;
				let next = 0;
				const worker = async () => {
					for (;;) {
						const item = pending[next++];
						if (item === void 0) return;
						let verdict;
						try {
							verdict = await gate.assessUpdateTarget({
								registryUrl,
								packageName: item.target.name,
								version: item.target.version,
								kernelVersion,
								// 1.1.6（复核修复）：先查 profile 依赖，查不到再查**宿主安装树**——
								// `@deepseek-ai/cordis` 这类官方内建件装在 dsh 自己的 node_modules 里，
								// 只查 profile 会误报「宿主里没有安装 …」（体检时把已装 peer 说成缺失）。
								peersInstalled: (name) => packageInfoOf(name, this.baseUrl).installedVersion ?? this.hostInstalledVersion(name)
							});
						} catch {
							// 单包失败只降级该包（fail-open，与原整体 catch 语义一致，不再连坐其余包）
							verdict = { refusals: [], warnings: [] };
						}
						verdicts[item.index] = verdict;
						if (cache.size >= 200) cache.clear();
						cache.set(item.cacheKey, { at: Date.now(), verdict });
					}
				};
				await Promise.all(Array.from({ length: Math.min(CONCURRENCY, pending.length) }, () => worker()));
				list.forEach((target, index) => {
					const verdict = verdicts[index] ?? { refusals: [], warnings: [] };
					for (const refusal of verdict.refusals ?? []) refusals.push({ ...refusal, name: target.name });
					for (const warning of verdict.warnings ?? []) warnings.push({ ...warning, name: target.name });
				});
			} catch (error) {
				this.log("update", `版本范围校验不可用，按放行处理：${error instanceof Error ? error.message : String(error)}`);
			}
			return { refusals, warnings };
		}
		/**
		 * 1.1.6（复核修复）：**预演前**先跑与真正更新同一个版本范围裁决。
		 *
		 * 真机问题：dsh-thinking-levels@4.13.6 在隔离环境里装得上、起得来（预演 pass），
		 * 但点「立即更新」时被更新门禁拒掉 —— 用户看到的是「先通过、再失败」。
		 * 版本范围是静态可判的（目标清单里的 engines.dsh / peerDependencies 对内核与已装版本），
		 * 所以在预演入口就用 `assessUpdateTargets` 判一次：不满足直接 fail，不白等 3 分钟隔离安装。
		 */
		async shadowPreflightRefusals(pairs) {
			const targets = (Array.isArray(pairs) ? pairs : []).filter((pair) => pair !== null && typeof pair?.name === "string" && typeof pair?.version === "string");
			if (targets.length === 0) return { refusals: [], warnings: [] };
			return this.assessUpdateTargets("https://registry.npmjs.org", targets);
		}
		//#endregion
		//#region 管理器自身的更新（1.1.0）
		/**
		 * 转发 `bin/drydock-update.mjs`：**逻辑只有一处**（权威源校验 / 暂存 / 现在-稍后 / detached worker），
		 * host 只负责把结果投影给 UI。桌面形态由 CLI 自己拒绝并给出提示。
		 */
		selfUpdateBinPath() {
			return join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "drydock-update.mjs");
		}
		/** 跑一次 `drydock-update`，返回 { ok, code, json, stdout, stderr }（管道收集 + 超时杀进程）。 */
		runSelfUpdateCli(cliArgs, { timeoutMs = 180000 } = {}) {
			const profileName = this.location?.profileName ?? "web";
			const argv = [this.selfUpdateBinPath(), "--profile", profileName, "--json", ...cliArgs];
			return new Promise((resolvePromise) => {
				let done = false;
				const chunks = [];
				const errChunks = [];
				let child;
				let timer = null;
				const finish = (code) => {
					if (done) return;
					done = true;
					if (timer !== null) clearTimeout(timer);
					const stdout = Buffer.concat(chunks).toString("utf8");
					let json = null;
					try {
						json = JSON.parse(stdout);
					} catch {
						json = null;
					}
					resolvePromise({ ok: code === 0, code, json, stdout, stderr: Buffer.concat(errChunks).toString("utf8") });
				};
				try {
					// 1.2.5（P2-4/W-4）：CLI（以及它拉起的 detached worker）不能随宿主进程组退出。
					// Windows 下 detached 只给新进程组，脱离宿主 Job 还需 worker 侧配合（self-update.mjs 的 WMI 回退）；
					// 这里至少不让 Unix 的终端/进程组信号把升级链带走。
					child = spawn(process.execPath, argv, { cwd: this.location?.directory, windowsHide: true, detached: true });
				} catch (error) {
					resolvePromise({ ok: false, code: -1, json: null, stdout: "", stderr: error instanceof Error ? error.message : String(error) });
					return;
				}
				child.stdout?.on("data", (c) => chunks.push(c));
				child.stderr?.on("data", (c) => errChunks.push(c));
				child.on("error", (error) => {
					errChunks.push(Buffer.from(String(error?.message ?? error)));
					finish(-1);
				});
				child.on("exit", (code) => finish(code === null ? -1 : code));
				timer = setTimeout(() => {
					try {
						child.kill();
					} catch {
						/* 已退出 */
					}
					finish(-2);
				}, timeoutMs);
				if (typeof timer?.unref === "function") timer.unref();
			});
		}
		/**
		 * 状态 → RPC 的 `pending` 投影（1.1.3 语义，1.1.4 抽成公共函数给进程内读取复用）：
		 * stale（目标 ≤ 已装）与 applied 都代表「没有待处理更新」——旧实现把它们投影成 pending，
		 * 管理台于是又显示「1.1.3 → 1.1.3」和「现在/稍后」按钮（用户看到的就是"误报"）。
		 */
		selfUpdatePendingOf(state) {
			if (state === null || state === void 0 || state.stale === true || state.phase === "applied") return null;
			return {
				targetVersion: String(state.targetVersion ?? ""),
				currentVersion: String(state.currentVersion ?? ""),
				channel: String(state.channel ?? ""),
				phase: String(state.phase ?? ""),
				decision: state.decision === null || state.decision === void 0 ? null : String(state.decision),
				stagedFile: state.stagedFile === null || state.stagedFile === void 0 ? null : String(state.stagedFile),
				source: state.source === null || state.source === void 0 ? null : String(state.source),
				fetchedAt: state.fetchedAt === null || state.fetchedAt === void 0 ? null : String(state.fetchedAt)
			};
		}
		/**
		 * 当前加载的 drydock 自己的 manifest（自身版本的唯一权威来源）。
		 * 不能走 packageInfoOf(SELF_MODULE, baseUrl)：DSH 0.3 宿主的模块解析会优先命中引擎根目录沿用的
		 * 旧 dsh-drydock（实测 1.1.7-desktop.1），而不是当前 profile 的 node_modules/dsh-drydock（1.3.2）；
		 * 该旧值还会进入 PACKAGE_CACHE，清缓存后下次仍被同一解析器重新读回来。
		 * 以 import.meta.url 定位当前正在运行的包根，读不到时才直接读当前 profile 的 node_modules 落点（不经解析器）。
		 */
		selfManifestInfo() {
			const readOwn = (path) => {
				try {
					const manifest = JSON.parse(readFileSync(path, "utf8"));
					if (manifest?.name === SELF_MODULE && typeof manifest.version === "string" && manifest.version.trim() !== "") return manifest;
				} catch { /* 下一个权威候选 */ }
				return null;
			};
			try {
				const own = readOwn(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"));
				if (own !== null) return own;
			} catch { /* 当前模块 URL 不可读时走 profile 直接安装位置 */ }
			const profileDir = typeof this.location?.directory === "string" ? this.location.directory : "";
			if (profileDir !== "") {
				const installed = readOwn(join(profileDir, "node_modules", SELF_MODULE, "package.json"));
				if (installed !== null) return installed;
			}
			return null;
		}
		/** 当前正在运行的管理器版本：与自更新状态、检查结果、预演目标共用上面的权威 manifest。 */
		selfInstalledVersion() {
			const manifest = this.selfManifestInfo();
			return manifest !== null ? manifest.version : null;
		}
		/**
		 * 读首启画像里的宿主形态（与 CLI `--status` 的 resolveForm 同源：同一份
		 * `<DSH_HOME>/.drydock/host-profile.json`，不做 TTL 判断）。
		 * 为什么需要：`canApply` 必须按**当前机器**的形态裁决（桌面形态不给「现在升级」按钮），
		 * 而 `prompt` 按状态里记录的形态渲染 —— 两者在 CLI 里本来就是分开的，这里保持一致。
		 */
		hostFormOf(dshHome) {
			if (typeof dshHome !== "string" || dshHome === "") return null;
			try {
				const parsed = JSON.parse(readFileSync(join(dshHome, ".drydock", "host-profile.json"), "utf8"));
				const form = parsed?.form;
				return form === "web" || form === "desktop" || form === "unknown" ? form : null;
			} catch {
				return null;
			}
		}
		/**
		 * 当前宿主形态（1.2.3-desktop.1：随 snapshot 暴露给客户端做桌面门控；与 lib/capabilities.mjs 的 web/desktop 表同口径）。
		 * 优先用引擎事实（runProfile 设置的 `DSH_USER_AGENT_SUFFIX = dsh-profile/<profile>` 与 profile 名）：
		 * 只有官方桌面独占的 `desktop` profile 算 desktop；其它 profile 一律按 web —— 不拿机器级画像覆盖
		 * 同机另一个 profile（否则共用 DSH_HOME 时网页 profile 会被误判成桌面、跳过接管导致没有插件页）。
		 * 读不到 profile 名时才回落到首启画像缓存（`<DSH_HOME>/.drydock/host-profile.json`）。
		 */
		hostFormForSnapshot() {
			// 这里只认当前 Host 的运行事实，不读 DSH_DRYDOCK_HOST 覆盖：覆盖只服务诊断/画像，
			// 若让它改了 snapshot.hostForm 而 patch 的 !!js 仍按 profileContext 判定，会出现「两边都没有插件页」。
			if (process.env.DSH_USER_AGENT_SUFFIX === "dsh-profile/desktop") return "desktop";
			const profile = typeof this.location?.profileName === "string" ? this.location.profileName.trim().toLowerCase() : "";
			if (profile === "desktop") return "desktop";
			if (profile !== "") return "web";
			const dshHome = (() => { try { return resolveDshHome(); } catch { return null; } })();
			return this.hostFormOf(dshHome) ?? "unknown";
		}
		/**
		 * 1.2.3-desktop.1：官方桌面没有 open-boot 首启入口，首启画像改由宿主启动时补写一次
		 * （只写 `<DSH_HOME>/.drydock/host-profile.json` 侧车，不碰 profile / 锁）。
		 * 必须惰性 import：lib/index.js 的静态本地导入白名单（test-isolation.mjs）不许拖入 envprobe/host-profile。
		 */
		async ensureHostFormProfile() {
			try {
				const mod = await import("./host-profile.mjs");
				if (typeof mod.ensureHostProfile === "function") mod.ensureHostProfile();
			} catch (error) {
				this.log("hostProfile", `ensure failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		/** 把 CLI 的 `--status --json` 输出映射成 RPC 契约（缺字段补空，绝不让 UI 拿到 undefined）。 */
		selfUpdateProject(run) {
			const json = run?.json ?? null;
			const state = json?.state ?? null;
			const ok = run?.ok === true;
			const current = this.selfInstalledVersion();
			return {
				ok,
				message: ok ? "自更新状态已读取" : `自更新命令失败（退出码 ${run?.code ?? "?"}）：${String(run?.stderr ?? "").trim().slice(0, 300) || "无错误输出"}`,
				currentVersion: current ?? (typeof json?.currentVersion === "string" ? json.currentVersion : "unknown"),
				channel: typeof json?.channel === "string" ? json.channel : "latest",
				form: typeof json?.form === "string" ? json.form : "unknown",
				canApply: json?.canApply === true,
				pending: this.selfUpdatePendingOf(state),
				prompt: typeof json?.prompt === "string" ? json.prompt : "",
				// 1.2.0 B2：升级回执（旧的 CLI/宿主没有该字段 → null，客户端不渲染）
				receipt: json?.receipt ?? null
			};
		}
		/** 把进程内 `readSelfUpdateStatus()` 的返回投影成同一份 RPC 契约（1.1.4 A1）。 */
		selfUpdateProjectStatus(status) {
			const current = this.selfInstalledVersion();
			return {
				ok: true,
				message: "自更新状态已读取",
				currentVersion: current ?? (typeof status?.currentVersion === "string" ? status.currentVersion : "unknown"),
				channel: typeof status?.channel === "string" ? status.channel : "latest",
				form: typeof status?.form === "string" ? status.form : "unknown",
				canApply: status?.canApply === true,
				pending: this.selfUpdatePendingOf(status?.state ?? null),
				prompt: typeof status?.prompt === "string" ? status.prompt : "",
				// 1.2.0 B2：升级回执（只读；回执文件不存在时 null）
				receipt: status?.receipt ?? null
			};
		}
		/**
		 * 只读：当前版本 + 是否有待安装更新 + 提示文案（UI 挂载时调用）。
		 *
		 * 1.1.4（A1）：**进程内读取**，不再 spawn `bin/drydock-update.mjs --status`。
		 * 依据：该 CLI 干的活是「读 self-update.json + 纯函数格式化」，实测 113–243ms/次，全是 node 启动与模块加载；
		 * 逻辑已收进 `lib/self-update.mjs` 的 `readSelfUpdateStatus()`，与 CLI 同源。写盘/联网/worker 仍只在 CLI 里。
		 */
		/** 1.3.2-rc.2（B）：当前是否桌面 delegated 且 selfUpdate 能力已放行（管理器契约成立）。 */
		desktopSelfUpdateDelegated() {
			const view = this.dd.current();
			return view.form === "desktop" && view.capabilities?.selfUpdate?.allow === true;
		}
		/** 桌面 delegated 下调整自更新投影：canApply=true，prompt 换成「经官方插件管理器更新」的文案。 */
		async selfUpdateProjectedForHost(projected, state) {
			if (!this.desktopSelfUpdateDelegated()) return projected;
			let prompt = projected.prompt;
			try {
				const mod = await loadSelfUpdateModule();
				if (typeof mod.desktopDelegatedPromptText === "function") prompt = mod.desktopDelegatedPromptText(state);
			} catch { /* 文案生成失败时保留原 prompt */ }
			return { ...projected, form: "desktop", canApply: true, prompt };
		}
		/**
		 * 1.3.2-rc.2（B）：桌面 delegated 下的自更新状态投影（进程内读，不经 CLI）：
		 * canApply=true、prompt 用桌面委托文案、form=desktop，其余与 selfUpdateStatus 同源。
		 */
		async selfUpdateDelegatedStatus(overrides = {}) {
			const dshHome = (() => { try { return resolveDshHome(); } catch { return null; } })();
			const base = {
				ok: false,
				message: "",
				currentVersion: this.selfInstalledVersion() ?? "unknown",
				channel: "latest",
				form: "desktop",
				canApply: true,
				pending: null,
				prompt: "",
				receipt: null
			};
			if (typeof dshHome !== "string" || dshHome === "") return { ...base, ...overrides };
			const mod = await loadSelfUpdateModule();
			const status = mod.readSelfUpdateStatus({ dshHome, currentVersion: this.selfInstalledVersion(), form: "desktop" });
			const projected = this.selfUpdateProjectStatus(status);
			return {
				...projected,
				form: "desktop",
				canApply: true,
				prompt: typeof mod.desktopDelegatedPromptText === "function" ? mod.desktopDelegatedPromptText(status.state) : "",
				...overrides
			};
		}
		async selfUpdateStatus() {
			try {
				const mod = await loadSelfUpdateModule();
				const dshHome = (() => { try { return resolveDshHome(); } catch { return null; } })();
				if (typeof dshHome !== "string" || dshHome === "") {
					return { ok: false, message: "无法确定 DSH_HOME，自更新状态不可读。", currentVersion: this.selfInstalledVersion() ?? "unknown", channel: "latest", form: "unknown", canApply: false, pending: null, prompt: "" };
				}
				const hostForm = this.hostFormOf(dshHome);
				const status = mod.readSelfUpdateStatus({ dshHome, currentVersion: this.selfInstalledVersion(), form: hostForm });
				// 1.3.2-rc.2（B）：桌面 delegated 下 canApply=true、prompt 换成「经官方插件管理器更新」的文案。
				const projected = await this.selfUpdateProjectedForHost(this.selfUpdateProjectStatus(status), status.state);
				// 演示专用（1.1.5）：`DSH_DRYDOCK_DEMO_PENDING=1` 时在**没有真实待更新**的宿主上
				// 合成一条 pending，用于给用户演示「预演通过 → 出现可用的安装按钮」这个交互。
				// 默认永不开：只影响状态展示，不写盘、不改安装链路。
				if (projected.pending === null && process.env.DSH_DRYDOCK_DEMO_PENDING === "1") {
					return {
						...projected,
						canApply: process.env.DSH_DRYDOCK_DEMO_DESKTOP === "1" ? false : true,
						pending: {
							targetVersion: "1.1.5（演示）",
							currentVersion: projected.currentVersion,
							channel: "latest",
							phase: "pending",
							decision: null,
							stagedFile: null,
							source: "demo",
							fetchedAt: null
						},
						prompt: "演示：预演通过后这个按钮才会出现；真实安装要等 1.1.5 发布到 registry。"
					};
				}
				return projected;
			} catch (error) {
				return {
					ok: false,
					message: `读取自更新状态失败：${error instanceof Error ? error.message : String(error)}`,
					currentVersion: this.selfInstalledVersion() ?? "unknown",
					channel: "latest",
					form: "unknown",
					canApply: false,
					pending: null,
					prompt: ""
				};
			}
		}
		/** 查权威源 + 下载校验 + 暂存（耗时长，UI 要转圈）；完成后返回带 pending 的状态。 */
		async selfUpdatePrepare() {
			return await this.serialize(async () => {
				const prepared = await this.runSelfUpdateCli(["--fetch"], { timeoutMs: 300000 });
				this.log("selfUpdate", `prepare -> ${prepared.ok ? "ok" : `failed(${prepared.code})`}`);
				// 1.3.2-rc.2（B）：桌面 delegated 只跑只读网络 + 暂存（--fetch），随后进程内读状态（canApply=true / 委托文案），
				// 不再用 CLI --status 的 canApply=false 投影。
				if (this.desktopSelfUpdateDelegated()) {
					const delegated = await this.selfUpdateDelegatedStatus();
					const failed = this.selfUpdateProject(prepared);
					return {
						...delegated,
						ok: prepared.ok && delegated.ok,
						message: prepared.ok
							? delegated.pending === null
								? "已是最新版本，无需更新"
								: `已校验并暂存 ${delegated.pending.targetVersion}，等你决定「现在 / 稍后」`
							: failed.message
					};
				}
				const status = await this.runSelfUpdateCli(["--status"], { timeoutMs: 30000 });
				const projected = this.selfUpdateProject(status.ok ? status : prepared);
				return {
					...projected,
					ok: prepared.ok && projected.ok,
					message: prepared.ok
						? projected.pending === null
							? "已是最新版本，无需更新"
							: `已校验并暂存 ${projected.pending.targetVersion}，等你决定「现在 / 稍后」`
						: projected.message
				};
			});
		}
		/**
		 * 1.2.5（P1-1/W-1）：把自更新预演结果写回 `.drydock/self-update.json` 的 `testResult`（仅作展示/留痕）。
		 * 1.2.5 安全修复 B-02：`testResult` 落在同用户可写的 JSON 文件里，**不能作为跳过 Phase 1 的授权依据**；
		 * worker 已不再据此跳过隔离预演（host 也不再传 `--already-tested`）。写入时带 `authoritative:false`。
		 * 只有目标 spec 与待安装版本一致时才记 ok=true（本地 tgz/自测 spec 一律 ok=false）。
		 */
		async writeSelfUpdateTestResult(state, spec) {
			try {
				const dshHome = resolveDshHome();
				if (typeof dshHome !== "string" || dshHome === "") return;
				const mod = await loadSelfUpdateModule();
				if (typeof mod?.readState !== "function" || typeof mod?.writeState !== "function") return;
				const current = mod.readState({ dshHome });
				if (current === null || current === void 0) return;
				const expected = typeof mod.selfUpdateTestSpec === "function"
					? mod.selfUpdateTestSpec(current)
					: (typeof current.targetVersion === "string" ? `dsh-drydock@${current.targetVersion}` : null);
				const matches = typeof expected === "string" && expected !== "" && spec === expected;
				const testResult = {
					ok: state?.ok === true && matches,
					spec: typeof spec === "string" ? spec : null,
					at: Date.now(),
					timeoutMs: Number.isFinite(state?.timeoutMs) ? state.timeoutMs : null,
					// B-02：明确标记「仅留痕、不自证」；旧版本无此字段一律按不可复用处理
					authoritative: false
				};
				const written = mod.writeState({ ...current, testResult }, { dshHome });
				if (written?.ok !== true) this.log("selfUpdateTest", `testResult 写入失败：${written?.error ?? "未知错误"}`);
			} catch (error) {
				this.log("selfUpdateTest", `testResult 写入异常（不影响预演结果）：${error instanceof Error ? error.message : String(error)}`);
			}
		}
		/**
		 * 1.2.5（P1-1/W-1）：宿主侧预判 worker 会不会认这份预演结果（与 worker 的校验条件保持一致）。
		 * 1.2.5 安全修复 B-02：持久化 state.testResult 可被本机任意改写，不能自证 → 恒 false（保留方法兼容调用方/测试）。
		 */
		async selfUpdateTestResultReusable() {
			return false;
		}
		/** 记录决策：now=立刻起 worker（会重启引擎）；later=留着下次再问。 */
		async selfUpdateDecide(decision) {
			const wanted = String(decision ?? "");
			if (wanted !== "now" && wanted !== "later") {
				return { ok: false, message: `decision 只能是 now / later，收到 ${JSON.stringify(decision)}`, currentVersion: "", channel: "", form: "unknown", canApply: false, pending: null, prompt: "" };
			}
			// 1.2.5 安全修复 B-02：host 不再因持久化 state.testResult 传 `--already-tested`；
			// 每次「现在」都由 worker 在本进程内真实跑完隔离预演（fail-closed）。
			if (wanted === "now") this.assertAgentSessionsIdle();
			// 1.3.2-rc.2（B）：桌面 delegated 的「现在」不跑 CLI --now（桌面不自装），改走官方 pluginManager.updateBundle。
			if (wanted === "now" && this.desktopSelfUpdateDelegated()) return await this.desktopSelfUpdateDecideNow();
			const cliArgs = [wanted === "now" ? "--now" : "--later"];
			const run = await this.runSelfUpdateCli(cliArgs, { timeoutMs: 60000 });
			this.log("selfUpdate", `decide ${wanted} -> ${run.ok ? "ok" : `failed(${run.code})`}`);
			const status = await this.runSelfUpdateCli(["--status"], { timeoutMs: 30000 });
			const projected = this.selfUpdateProject(status.ok ? status : run);
			// 失败时必须把 CLI 的真实原因带回（例如"没有待处理更新"），不能只报"状态已读取"。
			const failureText = String(run.stderr ?? "").trim().split(/\r?\n/).filter(Boolean).pop();
			return {
				...projected,
				ok: run.ok && projected.ok,
				message: run.ok ? (wanted === "now" ? "已开始升级：引擎会短暂重启，完成后请刷新本页面" : "已记下「稍后」：下次启动会再提醒一次") : `决策失败：${failureText ?? `退出码 ${run.code}`}`
			};
		}
		/**
		 * 1.3.2-rc.2（B）：桌面 delegated 的「现在」——不跑 CLI --now，改为官方 pluginManager.updateBundle('dsh-drydock', targetVersion)。
		 * 成功：把 .drydock/self-update.json 的 phase 置 applied（pending 消失）+ 清缓存/重读已装版本；
		 * 失败：保留 pending，message 带官方原因；官方在移除旧版后失败会自己尝试恢复（restore），在 message 里如实写明。
		 */
		async desktopSelfUpdateDecideNow() {
			this.assertAgentSessionsIdle();
			let status;
			try {
				status = await this.selfUpdateDelegatedStatus();
			} catch (error) {
				return {
					ok: false,
					message: `读取自更新状态失败：${error instanceof Error ? error.message : String(error)}`,
					currentVersion: this.selfInstalledVersion() ?? "unknown",
					channel: "latest", form: "desktop", canApply: true, pending: null, prompt: ""
				};
			}
			if (status.pending === null || status.pending === void 0) {
				return { ...status, ok: false, message: "没有待处理的更新：请先检查更新并暂存新版本。" };
			}
			const targetVersion = status.pending.targetVersion;
			const manager = this.desktopManager();
			let rows = null;
			try {
				rows = await manager.listBundles({ names: [SELF_MODULE] });
			} catch (error) {
				return { ...status, ok: false, message: `读取官方 bundle 清单失败：${describeThrown(error).message}` };
			}
			const row = Array.isArray(rows) ? rows.find((entry) => entry?.name === SELF_MODULE) : undefined;
			if (row === undefined || row === null || row.update !== "registry") {
				return { ...status, ok: false, message: "当前 drydock 不是 registry 来源的官方 bundle（例如本地 tgz），官方 updateBundle 不处理这种安装；请到官方插件页重新安装。待处理更新保留，稍后仍可再试。" };
			}
			let updateResult;
			try {
				updateResult = await manager.updateBundle(SELF_MODULE, targetVersion);
			} catch (error) {
				this.log("selfUpdate", `[desktop delegated] updateBundle ${targetVersion} failed: ${describeThrown(error).message}`);
				return { ...status, ok: false, message: `官方更新失败：${describeThrown(error).message} 待处理更新保留。` };
			}
			const outcome = describeChange(updateResult?.result);
			const restore = updateResult?.restore;
			const restoreOutcome = restore !== undefined && restore !== null ? describeChange(restore) : null;
			if (!outcome.ok) {
				let message = `官方更新失败：${outcome.message}`;
				if (restoreOutcome !== null) {
					message += restoreOutcome.ok
						? " 官方已自动尝试恢复旧版（恢复成功）。"
						: ` 官方已自动尝试恢复旧版，但恢复失败：${restoreOutcome.message}`;
				}
				this.log("selfUpdate", `[desktop delegated] updateBundle ${targetVersion} -> failed (${outcome.code})`);
				return { ...status, ok: false, message: `${message} 待处理更新保留。` };
			}
			// 成功：官方已持久化并应用/待重启。更新 .drydock/self-update.json 为 applied，让 pending 消失。
			let stateNote = "";
			try {
				const dshHome = resolveDshHome();
				const mod = await loadSelfUpdateModule();
				if (typeof dshHome === "string" && dshHome !== "" && typeof mod.readState === "function" && typeof mod.writeState === "function") {
					const raw = mod.readState({ dshHome });
					if (raw !== null && raw !== void 0) {
						const appliedAt = new Date().toISOString();
						const next = { ...raw, phase: "applied", decision: "now", appliedAt, finishedAt: appliedAt };
						delete next.lastError;
						const written = mod.writeState(next, { dshHome });
						if (written?.ok !== true) stateNote = "（注意：self-update.json 状态写回失败，界面可能仍显示待处理更新。）";
					}
				}
			} catch (error) {
				stateNote = `（注意：self-update.json 状态写回失败：${error instanceof Error ? error.message : String(error)}。）`;
			}
			// 清缓存并按实际已装版本重读（drydock 可能已被官方替换；packageInfoOf 只认真实 manifest，读不到回退模块版本）。
			if (this.officialCache !== null) { try { this.officialCache.invalidate("desktop selfUpdate"); } catch { /* 忽略 */ } }
			PACKAGE_CACHE.clear();
			clearReadmeIntroCache();
			DEPENDENCY_CACHE.at = 0;
			DEPENDENCY_CACHE.data = null;
			this.profileDeps = readProfileDeps(this.location);
			const message = `已通过官方插件管理器更新 drydock 到 ${targetVersion}。${outcome.restartRequired ? outcome.message : "官方已完成应用；如未刷新请重新打开页面。"}${stateNote}`;
			this.log("selfUpdate", `[desktop delegated] updateBundle ${targetVersion} -> ok`);
			let refreshed;
			try {
				refreshed = await this.selfUpdateDelegatedStatus({ ok: true, message, pending: null });
			} catch {
				refreshed = { ...status, ok: true, message, pending: null, currentVersion: this.selfInstalledVersion() ?? status.currentVersion };
			}
			// 成功后 currentVersion 必须读「现在」已装的版本（selfInstalledVersion），不能沿用更新前的投影。
			return { ...refreshed, ok: true, message, pending: null, currentVersion: this.selfInstalledVersion() ?? refreshed.currentVersion };
		}
		//#endregion

		//#region 自更新预演（1.1.5：隔离环境「完整装一次 + 起一次」，不动正在跑的引擎）
		/** 预演状态投影（字段与 remote.js 的 selfUpdateTestResult 严格对齐）。 */
		selfUpdateTestProject() {
			return this.shadowTestProjectOf(this.selfUpdateTestState ?? {});
		}
		/** 预演状态 → 投影的纯映射（自更新与用户 mod 预演共用）。 */
		shadowTestProjectOf(s) {
			const steps = Array.isArray(s.steps) ? s.steps : [];
			return {
				state: typeof s.state === "string" ? s.state : "idle",
				ok: typeof s.ok === "boolean" ? s.ok : null,
				phase: typeof s.phase === "string" ? s.phase : null,
				ms: Number.isFinite(s.ms) ? s.ms : null,
				port: Number.isFinite(s.port) ? s.port : null,
				profile: typeof s.profile === "string" ? s.profile : null,
				spec: typeof s.spec === "string" ? s.spec : null,
				reason: typeof s.reason === "string" ? s.reason : null,
				logTail: typeof s.logTail === "string" ? s.logTail : null,
				startedAt: typeof s.startedAt === "string" ? s.startedAt : null,
				finishedAt: typeof s.finishedAt === "string" ? s.finishedAt : null,
				steps: steps.slice(0, 40).map((step) => ({
					phase: typeof step?.phase === "string" ? step.phase : "",
					ok: step?.ok === true,
					ms: Number.isFinite(step?.ms) ? step.ms : 0,
					detail: typeof step?.detail === "string" ? step.detail : ""
				}))
			};
		}
		/** 只读：当前预演状态（客户端 1.5s 轮询一次）。 */
		async selfUpdateTestStatus() {
			return this.selfUpdateTestProject();
		}
		/**
		 * 启动一次预演（立即返回 running 状态，真正结果由 `selfUpdateTestStatus()` 轮询拿到）。
		 *
		 * 目标版本：有「待安装更新」就测待装版本，否则测当前已装版本；也可显式传 `{ spec }`。
		 * 隔离目录固定在 `<DSH_HOME>/.drydock/shadow/`，端口由模块从 33090 起挑空闲（3080/3081/33080 一律拒绝）。
		 */
		async selfUpdateTest(options = {}) {
			if (this.selfUpdateTestState?.state === "running") return this.selfUpdateTestProject();
			// 1.2.5（P1-4）：跨入口单飞 —— 别的入口（mod/市场预演）正在跑就不排队、直接拒绝（隔离端口/目录是共享资源）
			if (this.shadowFlightTaken()) {
				return { ...this.selfUpdateTestProject(), state: "fail", ok: false, reason: `另一场预演正在进行（${this.shadowFlightLabel()}），请等它结束或稍后重试。` };
			}
			const dshHome = (() => {
				try {
					return resolveDshHome();
				} catch {
					return null;
				}
			})();
			const empty = this.selfUpdateTestState;
			if (typeof dshHome !== "string" || dshHome === "") {
				empty.state = "fail";
				empty.ok = false;
				empty.reason = "无法确定 DSH_HOME，预演不可用。";
				return this.selfUpdateTestProject();
			}
			let spec = typeof options?.spec === "string" && options.spec.trim() !== "" ? options.spec.trim() : null;
			// 排障/演示用：强制预演目标（本地 tgz 或尚未上 registry 的版本）。
			// 与 `drydock-update --test --spec` 同义；只影响"预演装哪个包"，不影响正式升级链路。
			if (spec === null && typeof process.env.DSH_DRYDOCK_SELFTEST_SPEC === "string" && process.env.DSH_DRYDOCK_SELFTEST_SPEC.trim() !== "") {
				spec = process.env.DSH_DRYDOCK_SELFTEST_SPEC.trim();
			}
			if (spec === null) {
				let target = null;
				try {
					const mod = await loadSelfUpdateModule();
					const status = mod.readSelfUpdateStatus({ dshHome, currentVersion: this.selfInstalledVersion(), form: this.hostFormOf(dshHome) });
					if (typeof status?.state?.targetVersion === "string") target = status.state.targetVersion;
				} catch {
					/* 读不到状态就按当前版本测 */
				}
				spec = `dsh-drydock@${typeof target === "string" && target !== "" ? target : (this.selfInstalledVersion() ?? "latest")}`;
			}
			// 1.1.6（复核修复）：自更新预演同样先做版本范围裁决（与真正更新共用同一判据）
			const selfAt = spec.lastIndexOf("@");
			if (selfAt > 0) {
				const selfRange = await this.shadowPreflightRefusals([{ name: spec.slice(0, selfAt), version: spec.slice(selfAt + 1) }]);
				if (selfRange.refusals.length > 0) {
					const reason = `版本范围不匹配，已在预演前拦下（未做隔离安装）：${selfRange.refusals.map((refusal) => refusal.message).join("；")}`;
					const blocked = this.selfUpdateTestState;
					Object.assign(blocked, {
						state: "fail", ok: false, phase: "prepare", ms: 0, port: null, profile: null, spec,
						reason, logTail: null,
						startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
						steps: [{ phase: "prepare", ok: false, ms: 0, detail: reason }]
					});
					// 1.2.5（P1-1）：这次预演被拦下 → 覆盖旧 testResult，别让 worker 拿上一次的 pass 复用
					await this.writeSelfUpdateTestResult(blocked, spec);
					return this.selfUpdateTestProject();
				}
			}
			// 1.2.5（P1-4）：预检（网络）期间可能已有别的入口抢占单飞 → 再查一次，避免同时起两场
			if (this.shadowFlightTaken()) {
				return { ...this.selfUpdateTestProject(), state: "fail", ok: false, reason: `另一场预演正在进行（${this.shadowFlightLabel()}），请等它结束或稍后重试。` };
			}
			const timeoutGiven = Number.isFinite(options?.timeoutMs) ? Math.min(Math.max(Number(options.timeoutMs), 30000), 3600000) : null;
			const keep = options?.keep === true;
			const state = this.selfUpdateTestState;
			if (!this.claimShadowFlight("selfUpdateTest", "self", spec)) {
				return { ...this.selfUpdateTestProject(), state: "fail", ok: false, reason: `另一场预演正在进行（${this.shadowFlightLabel()}），请等它结束或稍后重试。` };
			}
			Object.assign(state, {
				state: "running",
				ok: null,
				phase: "prepare",
				ms: null,
				port: null,
				profile: null,
				spec,
				timeoutMs: timeoutGiven,
				reason: null,
				logTail: null,
				startedAt: new Date().toISOString(),
				finishedAt: null,
				steps: []
			});
			// 预演跑批体抽成共享方法（1.1.6 起用户 mod 隔离预演复用同一条链路）。
			const runner = this.runShadowBootTest(state, spec, { timeoutMs: timeoutGiven, keep }, "selfUpdateTest");
			Promise.resolve(runner).finally(() => this.releaseShadowFlight("selfUpdateTest", "self"));
			return this.selfUpdateTestProject();
		}
		/** 1.2.5（P1-4）：当前是否有预演在跑（跨入口单飞：selfUpdateTest / modShadowTest / marketRehearse 共用）。 */
		shadowFlightTaken() {
			return this.shadowFlight !== null && this.shadowFlight !== void 0;
		}
		/** 1.2.5（P1-4）：占位描述（报错文案用）。 */
		shadowFlightLabel() {
			const f = this.shadowFlight;
			if (f === null || f === void 0) return "未知预演";
			const target = typeof f.spec === "string" && f.spec !== "" ? f.spec.slice(0, 60) : "?";
			return `${f.entry}（${target}）`;
		}
		/** 1.2.5（P1-4）：抢占单飞槽；已被占用返回 false（必须同步调用、中间不 await）。 */
		claimShadowFlight(entry, key, spec) {
			if (this.shadowFlightTaken()) return false;
			this.shadowFlight = { entry, key, spec: typeof spec === "string" ? spec : null, startedAt: Date.now() };
			return true;
		}
		/** 1.2.5（P1-4）：释放单飞槽（只释放自己占的那个）。 */
		releaseShadowFlight(entry, key) {
			const f = this.shadowFlight;
			if (f !== null && f !== void 0 && f.entry === entry && f.key === key) this.shadowFlight = null;
		}
		/**
		 * 预演跑批体（后台 async，不 await）：shadow-boot 装 spec + 起引擎，结果收敛进 state。
		 * 自更新预演与用户 mod 预演（1.1.6 item 1）共用；调用方负责先把 state 置 running。
		 * `specs` 为数组时走组合预演（shadow-boot 的 specs 路径，同一隔离环境逐个装完再起）。
		 * `fullDeps`（1.1.7）非空时走全环境预演（整份 profile 依赖集一次装完再起）。
		 * `rehearsed`（1.3.2-rc.2 delegated 预演）：本次预演实际覆盖的 `[{name, version}]`；通过后记为
		 * 「已预演」凭据，供 host 侧桌面 delegated 更新的闸门核对（同包同版本）。
		 */
		runShadowBootTest(state, spec, { timeoutMs, keep } = {}, logTag = "selfUpdateTest", specs = null, fullDeps = null, rehearsed = null, removePackages = null, uninstallPlan = null) {
			return (async () => {
				try {
					// 测试注入：实例上 `__runShadowBoot` 为函数时替代真实 shadow-boot（只用于单测走完整状态机）。
					const runShadowBoot = typeof this.__runShadowBoot === "function" ? this.__runShadowBoot : (await loadShadowBootModule()).runShadowBoot;
					const result = await runShadowBoot({
						spec,
						...(Array.isArray(specs) && specs.length > 0 ? { specs } : {}),
						...(fullDeps !== null && typeof fullDeps === "object" ? { fullDeps } : {}),
						// 1.3.2（卸载预演）：隔离 profile 装完后移除的包名列表（只动隔离目录）。
						...(Array.isArray(removePackages) && removePackages.length > 0 ? { removePackages } : {}),
						// 1.3.0（2026-12-24）：把当前 profile 的 0.3 兼容豁免（compatibility.json）带进临时 profile——
						// 不带的话全环境/组合预演会被 0.3 的 plugin add 兼容门禁拒绝（qoder 1.27.1 实测）。
						...(typeof this.location?.directory === "string" && this.location.directory !== "" ? { compatibilityFrom: this.location.directory } : {}),
						// 隔离目录交给 `lib/shadow-boot.mjs` 的默认值（`os.tmpdir()/dsh-drydock-shadow`）。
						// **不要**传 `<DSH_HOME>/.drydock/shadow`：那在用户真实 `~/.dsh` 里，模块守卫会正确拒绝
						// （1.1.5 装机复测时就是这样 0s 失败的）。
						...(timeoutMs === null || timeoutMs === void 0 ? {} : { timeoutMs }),
						keep,
						onPhase: (phase) => {
							if (typeof phase === "string" && phase !== "") state.phase = phase;
						}
					});
					const leftovers = Array.isArray(result?.cleanup?.leftovers) ? result.cleanup.leftovers.filter((item) => typeof item === "string") : [];
					state.state = result?.ok === true ? "pass" : "fail";
					state.ok = result?.ok === true;
					if (state.ok === true) state.passedAt = Date.now();
					state.phase = typeof result?.phase === "string" ? result.phase : state.phase;
					state.ms = Number.isFinite(result?.ms) ? result.ms : null;
					state.port = Number.isFinite(result?.port) ? result.port : null;
					state.profile = typeof result?.profile === "string" ? result.profile : null;
					state.logTail = typeof result?.logTail === "string" ? result.logTail : null;
					state.steps = Array.isArray(result?.steps) ? result.steps : [];
					state.warnings = Array.isArray(result?.warnings) ? result.warnings.filter((item) => typeof item === "string") : [];
					state.reason =
						typeof result?.reason === "string" && result.reason !== ""
							? result.reason
							: leftovers.length > 0
								? `预演${state.ok ? "通过" : "失败"}，但隔离目录未清理干净（${leftovers.length} 项）：${leftovers.join("、")}`
								: null;
					// 1.3.2-rc.2（delegated 预演）：只有真正 pass 才登记「同包同版本」的预演凭据；失败/异常不登记。
					if (state.state === "pass") this.recordModShadowPasses(rehearsed);
					// 1.3.2：卸载预演通过 → 登记「同移除计划」的一次性凭据（供 uninstallPackages 硬闸门核对）。
					// 记录时刻固定为本次预演的通过时刻（passedAt = 启动前/结束时写），不随后续 RPC 重读漂移。
					if (state.state === "pass" && Array.isArray(uninstallPlan) && uninstallPlan.length > 0) {
						const planKey = typeof state.planOwner === "string" ? state.planOwner : null;
						if (planKey !== null) this.recordUninstallRehearsalPass(planKey, uninstallPlan, Number.isFinite(state.passedAt) ? state.passedAt : Date.now());
					}
					this.log(logTag, `${state.state} spec=${spec} ms=${state.ms ?? "?"} phase=${state.phase ?? "?"}`);
				} catch (error) {
					state.state = "fail";
					state.ok = false;
					state.reason = `预演异常：${error instanceof Error ? error.message : String(error)}`;
					this.log(logTag, `failed: ${state.reason}`);
				} finally {
					// 1.2.5（P1-1/W-1）：自更新预演结果写进 self-update.json（供 --now 复用）；写在 finishedAt 前，
					// 保证轮询看到 pass 时状态文件里已经有 testResult。
					if (logTag === "selfUpdateTest") await this.writeSelfUpdateTestResult(state, spec);
					state.finishedAt = new Date().toISOString();
				}
			})();
		}
		//#endregion

		//#region 1.3.2：卸载预演（把隔离预演推广到卸载插件）
		/** 每包一份卸载预演状态（与 modShadowTestStates 分开，避免同包撞槽）。 */
		uninstallRehearsalStateFor(packageName) {
			if (!(this.uninstallRehearsalStates instanceof Map)) this.uninstallRehearsalStates = new Map();
			let state = this.uninstallRehearsalStates.get(packageName);
			if (state === undefined) {
				if (this.uninstallRehearsalStates.size >= 64) {
					for (const [oldKey, oldState] of [...this.uninstallRehearsalStates.entries()]) {
						if (this.uninstallRehearsalStates.size < 64) break;
						if (oldKey === packageName || oldState?.state === "running") continue;
						this.uninstallRehearsalStates.delete(oldKey);
					}
				}
				state = { state: "idle", ok: null, phase: null, ms: null, port: null, profile: null, spec: null, targets: [], plan: [], reason: null, logTail: null, startedAt: null, finishedAt: null, steps: [], warnings: [] };
				this.uninstallRehearsalStates.set(packageName, state);
			}
			return state;
		}
		/** 卸载预演状态投影（shadowTestResult 同形 + packageName）。 */
		uninstallRehearsalProject(key, displayName = key) {
			const state = this.uninstallRehearsalStateFor(key);
			return {
				...this.shadowTestProjectOf(state),
				packageName: displayName,
				plan: Array.isArray(state.plan) ? state.plan.slice() : [],
				warnings: Array.isArray(state.warnings) ? state.warnings.filter((item) => typeof item === "string") : []
			};
		}
		/** 只读：某包的卸载预演状态。 */
		async modUninstallRehearseStatus(packageName) {
			if (typeof packageName !== "string" || packageName.trim() === "") {
				return { ...this.shadowTestProjectOf({}), packageName: null, warnings: [] };
			}
			return this.uninstallRehearsalProject(packageName.trim());
		}
		/**
		 * 卸载预演的依赖集：把 profile 依赖还原成隔离 profile 可安装的「名字 → 精确版本 / 本地 tgz 绝对路径」。
		 * - registry 依赖用**已安装精确版本**（不让范围升级混进预演）；拿不到就退回原 spec（非本地类）。
		 * - file: 依赖解析成绝对路径（本地 tgz/目录）；不存在则跳过并记录。
		 * - link:/workspace:/git/URL 无法在隔离目录还原，跳过并记录（与原 profile 的差异写进 skipped）。
		 */
		buildUninstallRehearsalDeps() {
			const deps = {};
			const skipped = [];
			for (const [name, rawSpec] of Object.entries(this.profileDeps ?? {})) {
				if (typeof rawSpec !== "string" || rawSpec.trim() === "") {
					skipped.push(name);
					continue;
				}
				const spec = rawSpec.trim();
				if (/^(?:link:|workspace:)/i.test(spec) || /^(?:git\+|git:|github:)/i.test(spec) || /^https?:/i.test(spec)) {
					skipped.push(name);
					continue;
				}
				if (/^file:/i.test(spec)) {
					const local = spec.replace(/^file:/i, "").trim();
					let resolvedLocal = local;
					if (!/^[A-Za-z]:[\\/]/.test(local) && !local.startsWith("/") && !/^\\\\/.test(local)) {
						try { resolvedLocal = resolve(this.location.directory, local); } catch { resolvedLocal = local; }
					}
					try {
						if (existsSync(resolvedLocal)) deps[name] = resolvedLocal;
						else skipped.push(name);
					} catch { skipped.push(name); }
					continue;
				}
				if (/^(?:\.{0,2}[\\/]|[A-Za-z]:[\\/])/.test(spec)) {
					try {
						const resolvedLocal = resolve(this.location.directory, spec);
						if (existsSync(resolvedLocal)) deps[name] = resolvedLocal;
						else skipped.push(name);
					} catch { skipped.push(name); }
					continue;
				}
				const installed = packageInfoOf(name, this.baseUrl).installedVersion;
				if (typeof installed === "string" && installed !== "") deps[name] = installed;
				else deps[name] = spec;
			}
			return { deps, skipped };
		}
		/**
		 * 启动一次卸载隔离预演（立即返回 running，结果由 `modUninstallRehearseStatus()` 轮询）。
		 *
		 * 预演在隔离 DSH_HOME + 临时端口里还原当前 profile 的依赖集（含待卸载目标），安装完成后执行
		 * `dsh plugin remove <目标...>` 并核对卸载后置条件（依赖 / bundles / patch / 目录 / verify 新增问题）。
		 * 只动隔离目录，绝不动当前 profile、不杀当前引擎。全部通过才记 state=pass。
		 */
		async modUninstallRehearse(packageName, options = null) {
			const single = typeof packageName === "string" ? packageName.trim() : "";
			if (single === "") {
				return { ...this.shadowTestProjectOf({ state: "fail", ok: false, reason: "缺少要预演卸载的包名" }), packageName: null, warnings: [] };
			}
			const cascade = options?.cascade === true;
			const state = this.uninstallRehearsalStateFor(single);
			if (state.state === "running") return this.uninstallRehearsalProject(single);
			const failEarly = (reason) => {
				Object.assign(state, { state: "fail", ok: false, phase: "prepare", ms: 0, reason, logTail: null, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), steps: [{ phase: "prepare", ok: false, ms: 0, detail: reason }], warnings: [] });
				return this.uninstallRehearsalProject(single);
			};
			const specInDeps = this.profileDeps?.[single];
			if (specInDeps === undefined) return failEarly(`不是本 profile 的依赖（${single}），没有可预演卸载的内容。`);
			if (single === SELF_MODULE) return failEarly("管理器自身不支持在线卸载预演（请在 3081 兜底页或命令行处理）。");
			if (this.shadowFlightTaken()) return failEarly(`另一场预演正在进行（${this.shadowFlightLabel()}），请等它结束或稍后重试。`);
			const dshHome = (() => { try { return typeof this.__resolveDshHome === "function" ? this.__resolveDshHome() : resolveDshHome(); } catch { return null; } })();
			if (typeof dshHome !== "string" || dshHome === "") return failEarly("无法确定 DSH_HOME，预演不可用。");
			// 与真实卸载同一份计划：主目标 + （cascade 时）直接依赖它的可卸载包（与 uninstallRemovalPlan 同源）
			let preview;
			try {
				preview = await this.uninstallPreviewOne(single);
			} catch (error) {
				return failEarly(`读取卸载影响失败：${error instanceof Error ? error.message : String(error)}`);
			}
			if (preview?.canUninstall !== true) return failEarly(`不是本 profile 的依赖（${single}），没有可预演卸载的内容。`);
			const removal = this.uninstallRemovalPlan([single], cascade);
			if (removal.length === 0) return failEarly(`不是本 profile 的依赖（${single}），没有可预演卸载的内容。`);
			const built = this.buildUninstallRehearsalDeps();
			const skippedNames = [...built.skipped];
			const missingRemoval = removal.filter((name) => built.deps[name] === undefined);
			if (missingRemoval.length > 0) {
				return failEarly(`以下待卸载包是本地/工作区/git 等无法在隔离环境还原的依赖：${missingRemoval.join("、")}，未做卸载预演。`);
			}
			if (Object.keys(built.deps).length === 0) return failEarly("profile 没有可在隔离环境还原的依赖，无法预演卸载。");
			if (this.shadowFlightTaken()) return failEarly(`另一场预演正在进行（${this.shadowFlightLabel()}），请等它结束或稍后重试。`);
			const label = `uninstall:${single}${removal.length > 1 ? `+${removal.length - 1}` : ""}`;
			if (!this.claimShadowFlight("modUninstallRehearse", single, label)) {
				return failEarly(`另一场预演正在进行（${this.shadowFlightLabel()}），请等它结束或稍后重试。`);
			}
			const timeoutGiven = Number.isFinite(options?.timeoutMs) ? Math.min(Math.max(Number(options.timeoutMs), 30000), 3600000) : 360000;
			const fullDeps = built.deps;
			Object.assign(state, {
				state: "running", ok: null, phase: "prepare", ms: null, port: null, profile: null,
				spec: label + `（隔离还原 ${Object.keys(fullDeps).length} 个依赖${skippedNames.length > 0 ? `，跳过 ${skippedNames.length} 个本地/非 registry 依赖` : ""}）`,
				targets: removal.slice(), plan: removal.slice(), planOwner: single, reason: null, logTail: null,
				startedAt: new Date().toISOString(), finishedAt: null, steps: [], warnings: []
			});
			const runner = this.runShadowBootTest(state, `uninstall:${single}`, { timeoutMs: timeoutGiven, keep: options?.keep === true }, "modUninstallRehearse", null, fullDeps, null, removal, removal.slice());
			Promise.resolve(runner).finally(() => this.releaseShadowFlight("modUninstallRehearse", single));
			return this.uninstallRehearsalProject(single);
		}
		//#endregion

		//#region 用户 mod 隔离预演（1.1.6 item 1：把自更新预演推广到任意可更新的用户 mod）
		/** 每包一份预演状态（keyed 单飞：同一个包同时只跑一场，不同包可并行）。 */
		modShadowTestStateFor(packageName) {
			if (this.modShadowTestStates === void 0 || this.modShadowTestStates === null) this.modShadowTestStates = new Map();
			let state = this.modShadowTestStates.get(packageName);
			if (state === void 0) {
				// 1.2.5（HS-13）：状态表常驻内存、键随包名增长 → 新建条目超过 64 个时，先淘汰最旧的已结束条目（running 永不淘汰）
				if (this.modShadowTestStates.size >= 64) {
					for (const [oldKey, oldState] of [...this.modShadowTestStates.entries()]) {
						if (this.modShadowTestStates.size < 64) break;
						if (oldKey === packageName || oldState?.state === "running") continue;
						this.modShadowTestStates.delete(oldKey);
					}
				}
				state = { state: "idle", ok: null, phase: null, ms: null, port: null, profile: null, spec: null, targets: [], reason: null, logTail: null, startedAt: null, finishedAt: null, steps: [] };
				this.modShadowTestStates.set(packageName, state);
			}
			return state;
		}
		/** mod 预演状态投影（selfUpdateTestResult 同形 + packageName；remote.js 的 shadowTestResult 对齐）。 */
		modShadowTestProject(key, displayName = key) {
			return { ...this.shadowTestProjectOf(this.modShadowTestStateFor(key)), packageName: displayName };
		}
		/** 只读：某包（组合键 / 全环境键）的预演状态（客户端 1.5s 轮询）。 */
		async modShadowTestStatus(packageName) {
			if (typeof packageName === "string" && packageName.trim() === "__combined__") return this.modShadowTestProject("__combined__");
			// 1.1.7：全环境预演单独一个槽（与组合预演互不覆盖）
			if (typeof packageName === "string" && packageName.trim() === "__full__") return { ...this.modShadowTestProject("__full__"), packageName: "全环境" };
			if (typeof packageName !== "string" || packageName.trim() === "") return { ...this.shadowTestProjectOf({}), packageName: null };
			return this.modShadowTestProject(packageName.trim());
		}
		/**
		 * 1.1.7：全环境预演要装的依赖集（名字 → 精确版本或原 spec）。
		 *
		 * 规则：
		 *   · 整份 `profileDeps`（含**未更新**的插件）都进隔离环境，这才是“全环境”；
		 *   · 待更新包用缓存里的目标版本，其余用**已装精确版本**（尽量复刻当前环境，不让范围升级混进来）；
		 *   · `link:` / `workspace:` / `file:` / git / URL 依赖没法在隔离 home 里还原 → 跳过并在 step 里说明；
		 *   · 极端 profile 兜底：解析不到目标版本的待更新包也跳过（由预演前版本范围裁决给出原因）。
		 */
		buildFullEnvDeps(targetNames, resolvedVersions = null) {
			const targets = new Map((targetNames ?? []).filter((name) => typeof name === "string" && name !== "").map((name) => [name, true]));
			const deps = {};
			const skipped = [];
			for (const [name, rawSpec] of Object.entries(this.profileDeps ?? {})) {
				if (typeof rawSpec !== "string" || rawSpec.trim() === "") {
					skipped.push(name);
					continue;
				}
				const spec = rawSpec.trim();
				// 非 registry 依赖（本地路径/工作区/文件/git/URL）不在隔离环境里还原
				if (/^(link:|workspace:|file:|git\+|git:|github:|https?:|\.{0,2}[\\/])/i.test(spec) || /^[A-Za-z]:[\\/]/.test(spec)) {
					skipped.push(name);
					continue;
				}
				let version = null;
				if (targets.has(name)) {
					// 1.3.2-rc.2（delegated 预演）：桌面形态由 modShadowTest 先按 desktopLatestTarget 解析目标版本再传进来。
					const resolved = resolvedVersions instanceof Map ? resolvedVersions.get(name) : null;
					version = typeof resolved === "string" && resolved !== "" ? resolved : null;
					if (version === null) {
						const best = LATEST_CACHE.get(name);
						version = typeof best?.version === "string" && best.version !== "" ? best.version : null;
						if (version === null) version = packageInfoOf(name, this.baseUrl).installedVersion;
					}
					if (version === null) {
						skipped.push(name);
						continue;
					}
				} else {
					version = packageInfoOf(name, this.baseUrl).installedVersion;
				}
				deps[name] = version === null || version === "" ? spec : version;
			}
			return { deps, skipped };
		}
		/**
		 * 启动一次用户 mod 的隔离预演（立即返回 running，结果由 `modShadowTestStatus()` 轮询拿到）。
		 *
		 * - `packageName` 为字符串：单独预演该包（目标 spec：显式 `options.spec` > 缓存最新版 > 当前已装 > latest）。
		 * - `packageName` 为数组：**组合预演** —— 同一隔离环境把列表里的包一起装一遍再起一遍
		 *   （用户从批量工具栏发起；link:/workspace: 的包自动跳过并在结果里说明）。
		 * - `options.mode === "full"`（1.1.7）：**全环境预演** —— 整份 profile 依赖集 + 目标版本一起装、一起起；
		 *   键为 `__full__`。1.2.5（P1-4）起预演是**跨入口全局单飞**：selfUpdateTest / modShadowTest / marketRehearse
		 *   任一在跑时，另一入口直接拒绝（Ports/隔离目录/引擎启动都是共享资源，并行只会互相抢）。
		 * 预演不动正在跑的引擎；端口由 shadow-boot 从 33090 起挑空闲（3080/3081/33080 一律拒绝）。
		 */
		async modShadowTest(packageName, options = {}) {
			const combined = Array.isArray(packageName) ? packageName.filter((n) => typeof n === "string" && n.trim() !== "").map((n) => n.trim()) : null;
			const single = combined === null && typeof packageName === "string" ? packageName.trim() : null;
			if (combined !== null && combined.length === 0) return { ...this.shadowTestProjectOf({}), packageName: null };
			if (combined === null && (single === null || single === "")) return { ...this.shadowTestProjectOf({}), packageName: null };
			// 1.1.7：全环境模式（只有名单形式有意义；单包 + full 按单元素名单处理）
			const fullMode = options?.mode === "full";
			// 1.3.2-rc.2（delegated 预演）：桌面形态的预演目标版本必须与 desktopUpdateOne 将要安装的版本同源。
			// 桌面 host 可用 DSH_INSTALL_DIR / Electron-as-node 跑内置 dsh 引擎做隔离预演（shadow-boot 已适配）。
			const desktopForm = this.dd.current().form === "desktop";
			const requestNames = combined !== null ? combined : [single];
			const key = fullMode ? "__full__" : combined !== null ? "__combined__" : single;
			const displayName = fullMode ? "全环境" : combined !== null ? combined.join(" + ") : single;
			const state = this.modShadowTestStateFor(key);
			// 1.2.5（P1-3）：1.1.7 引入的全环境模式要装整份 profile 依赖集，上限是 200（remote.js 同步放宽）；
			// 组合/单包仍 20。超过时给一句人话，别让客户端拿到一串校验原文且「重试」必然再失败。
			const maxTargets = fullMode ? 200 : 20;
			if (requestNames.length > maxTargets) {
				const limitText = fullMode ? "全环境预演一次最多 200 个待更新包" : "预演一次最多 20 个包";
				return { ...this.shadowTestProjectOf({ ...state, state: "fail", ok: false, reason: `${limitText}（本次 ${requestNames.length} 个）：请减少勾选后重试。` }), packageName: displayName };
			}
			if (state.state === "running") {
				// 1.1.6（复核修复 H1）：组合/全环境共用的执行槽都是“全局单槽”——上一场还在跑时，新一场必须拒绝复用，
				// 否则新一场会拿到上一场的 running/pass（等于让「从没预演过的包」直接更新）。
				const runningTargets = Array.isArray(state.targets) ? state.targets : [];
				const requested = requestNames;
				const sameBatch = runningTargets.length === requested.length && requested.every((name) => runningTargets.includes(name));
				if (!sameBatch) {
					return { ...this.shadowTestProjectOf({ ...state, state: "fail", ok: false, reason: `上一次预演仍在进行（目标：${runningTargets.join("、") || "未知"}），与本批不是同一组；请等它结束或稍后重试。` }), packageName: displayName };
				}
				return this.modShadowTestProject(key, displayName);
			}
			// 1.2.5（P1-4）：跨入口单飞 —— 备注：同 key 的 running 在上面已作为「续看」返回，不在这里拦。
			if (this.shadowFlightTaken()) {
				return { ...this.shadowTestProjectOf({ ...state, state: "fail", ok: false, reason: `另一场预演正在进行（${this.shadowFlightLabel()}），请等它结束或稍后重试。` }), packageName: displayName };
			}
			const dshHome = (() => {
				try {
					return resolveDshHome();
				} catch {
					return null;
				}
			})();
			if (typeof dshHome !== "string" || dshHome === "") {
				state.state = "fail";
				state.ok = false;
				state.reason = "无法确定 DSH_HOME，预演不可用。";
				return this.modShadowTestProject(key, displayName);
			}
			let specs = null;
			// 1.1.7：全环境预演的依赖集（名字 → 版本）；单包/组合模式保持 null
			let fullDeps = null;
			// 1.1.6（复核修复）：解析出的目标（name/version）—— 交给预演前的版本范围裁决
			let pairs = [];
			let spec = typeof options?.spec === "string" && options.spec.trim() !== "" ? options.spec.trim() : null;
			if (fullMode) {
				// 全环境预演：整份 profile 依赖集一起装（待更新包用目标版本，其余用已装精确版本）
				// 1.3.2-rc.2（delegated 预演）：桌面形态先解析本批目标版本（与真正更新同一份版本事实），解析不到就明说、不预演旧版。
				const resolvedVersions = new Map();
				if (desktopForm) {
					const unresolved = [];
					for (const name of requestNames) {
						const latest = await this.desktopLatestTarget(name);
						if (latest.version === null) unresolved.push(`${name}（${latest.reason}）`);
						else resolvedVersions.set(name, latest.version);
					}
					if (unresolved.length > 0) {
						state.state = "fail";
						state.ok = false;
						state.reason = `无法解析最新版本（${unresolved.join("、")}），未做隔离预演。`;
						return this.modShadowTestProject(key, displayName);
					}
				}
				const built = this.buildFullEnvDeps(requestNames, resolvedVersions);
				fullDeps = built.deps;
				specs = null;
				if (Object.keys(fullDeps).length === 0) {
					state.state = "fail";
					state.ok = false;
					state.reason = "全环境预演没有可安装的 profile 依赖（全部是本地/工作区/file: 依赖）。";
					return this.modShadowTestProject(key, displayName);
				}
				for (const name of requestNames) {
					if (typeof fullDeps[name] !== "string") continue;
					pairs.push({ name, version: fullDeps[name] });
				}
				spec = "full-env:" + String(Object.keys(fullDeps).length) + (built.skipped.length > 0 ? `（已跳过本地/非 registry 依赖：${built.skipped.join("、")}）` : "");
			} else if (combined !== null) {
				// 组合预演：逐包解析目标版本；本地/工作区依赖跳过（registry 上没有可装版本）
				specs = [];
				pairs = [];
				const skipped = [];
				for (const name of combined) {
					const currentSpec = this.profileDeps[name];
					if (typeof currentSpec === "string" && /^(link:|workspace:)/.test(currentSpec)) {
						skipped.push(name);
						continue;
					}
					let targetVersion;
					if (desktopForm) {
						const latest = await this.desktopLatestTarget(name);
						if (latest.version === null) {
							state.state = "fail";
							state.ok = false;
							state.reason = `无法解析 ${name} 的最新版本（${latest.reason}），未做隔离预演。`;
							return this.modShadowTestProject(key, displayName);
						}
						targetVersion = latest.version;
					} else {
						const best = LATEST_CACHE.get(name);
						const fallbackVersion = packageInfoOf(name, this.baseUrl).installedVersion ?? "latest";
						targetVersion = typeof best?.version === "string" && best.version !== "" ? best.version : fallbackVersion;
					}
					pairs.push({ name, version: targetVersion });
					specs.push(`${name}@${targetVersion}`);
				}
				if (specs.length === 0) {
					state.state = "fail";
					state.ok = false;
					state.reason = "所选包都是本地/工作区依赖（link:/workspace:），没有可预演的 registry 版本。";
					return this.modShadowTestProject(key, displayName);
				}
				spec = specs.join(" + ") + (skipped.length > 0 ? `（已跳过本地依赖：${skipped.join("、")}）` : "");
			} else if (spec === null) {
				// link:/workspace: 是本地路径依赖，registry 上没有对应版本，预演无从装起 —— 直接明说，不给用户一个 4 分钟的黑盒失败。
				const currentSpec = this.profileDeps[single];
				if (typeof currentSpec === "string" && /^(link:|workspace:)/.test(currentSpec)) {
					state.state = "fail";
					state.ok = false;
					state.reason = `本地/工作区依赖（${currentSpec}）没有可预演的 registry 版本。`;
					return this.modShadowTestProject(key, displayName);
				}
				let targetVersion;
				if (desktopForm) {
					const latest = await this.desktopLatestTarget(single);
					if (latest.version === null) {
						state.state = "fail";
						state.ok = false;
						state.reason = `无法解析最新版本（${latest.reason}），未做隔离预演。`;
						return this.modShadowTestProject(key, displayName);
					}
					targetVersion = latest.version;
				} else {
					const best = LATEST_CACHE.get(single);
					const fallbackVersion = packageInfoOf(single, this.baseUrl).installedVersion ?? "latest";
					targetVersion = typeof best?.version === "string" && best.version !== "" ? best.version : fallbackVersion;
				}
				pairs = [{ name: single, version: targetVersion }];
				spec = `${single}@${targetVersion}`;
			} else if (pairs.length === 0) {
				// 显式 options.spec（调用方直接指定目标）：拆出 name@version 供范围裁决
				const at = spec.lastIndexOf("@");
				if (at > 0) pairs = [{ name: spec.slice(0, at), version: spec.slice(at + 1) }];
			}
			// 1.1.6（复核修复）：版本范围先判 —— 与「立即更新」用的同一裁决，不满足就别开隔离安装
			const rangeGate = await this.shadowPreflightRefusals(pairs);
			if (rangeGate.refusals.length > 0) {
				const verdict = rangeGate.refusals.map((refusal) => refusal.message).join("；");
				const reason = `版本范围不匹配，已在预演前拦下（未做隔离安装）：${verdict}`;
				Object.assign(state, {
					state: "fail",
					ok: false,
					phase: "prepare",
					ms: 0,
					port: null,
					profile: null,
					spec,
					targets: requestNames.slice(),
					reason,
					logTail: null,
					startedAt: new Date().toISOString(),
					finishedAt: new Date().toISOString(),
					steps: [{ phase: "prepare", ok: false, ms: 0, detail: reason }]
				});
				this.log("update", `预演前版本范围裁决拦下：${spec}`);
				return this.modShadowTestProject(key, displayName);
			}
			// 1.2.5（P1-4）：版本范围裁决是异步的（最坏 N×8s），期间别的入口可能已抢占单飞 → 再查一次
			if (this.shadowFlightTaken()) {
				return { ...this.shadowTestProjectOf({ ...state, state: "fail", ok: false, reason: `另一场预演正在进行（${this.shadowFlightLabel()}），请等它结束或稍后重试。` }), packageName: displayName };
			}
			// 1.2.5（P1-4）：占单飞槽（同步，抢不到就拒绝；不覆盖 state 的 running）
			if (!this.claimShadowFlight("modShadowTest", key, spec)) {
				return { ...this.shadowTestProjectOf({ ...state, state: "fail", ok: false, reason: `另一场预演正在进行（${this.shadowFlightLabel()}），请等它结束或稍后重试。` }), packageName: displayName };
			}
			// 1.1.7：全环境首次装整份依赖集（含下载）可能超过默认 3 分钟预算 → 默认放宽到 6 分钟
			const timeoutGiven = Number.isFinite(options?.timeoutMs)
				? Math.min(Math.max(Number(options.timeoutMs), 30000), 3600000)
				: fullMode ? 360000 : null;
			const keep = options?.keep === true;
			Object.assign(state, {
				state: "running",
				ok: null,
				phase: "prepare",
				ms: null,
				port: null,
				profile: null,
				spec,
				// 1.1.6（复核修复 H1）：记住这一场预演覆盖哪些包，下一次同 key 请求要核对是不是同一批
				targets: requestNames.slice(),
				reason: null,
				logTail: null,
				startedAt: new Date().toISOString(),
				finishedAt: null,
				steps: []
			});
			const runner = this.runShadowBootTest(state, spec, { timeoutMs: timeoutGiven, keep }, fullMode ? "modShadowTestFull" : combined !== null ? "modShadowTestCombined" : "modShadowTest", specs, fullDeps, pairs);
			Promise.resolve(runner).finally(() => this.releaseShadowFlight("modShadowTest", key));
			return this.modShadowTestProject(key, displayName);
		}
		//#endregion

		/** 浏览器下载模式（优先）：解析每个包的下载链接，由浏览器/NDM 下载后自动拾取并安装。 */
		async updateBrowser(packageNames) {
			return await this.serialize(async () => {
				const items = [];
				// 1.1.6（item 2）：浏览器路径同样挂进度（need-download 的包等 checkDownloads 安装后再 advance）
				const list = (packageNames ?? []).filter((name) => typeof name === "string");
				const progressOn = await this.progressBegin(list.length, list);
				for (const packageName of packageNames ?? []) {
					const spec = this.profileDeps[packageName];
					if (spec === void 0) {
						items.push({ packageName, status: "not-managed", url: null, sourceName: null, installedVersion: null, latestVersion: null, message: "不是本 profile 的依赖（随 dsh 安装提供）。" });
						continue;
					}
					if (packageName === SELF_MODULE) {
						items.push({ packageName, status: "not-managed", url: null, sourceName: null, installedVersion: null, latestVersion: null, message: "管理器自身不支持在线更新，请用 dsh plugin add 安装新版。" });
						continue;
					}
					if (/^(link:|workspace:)/.test(spec)) {
						items.push({ packageName, status: "not-managed", url: null, sourceName: null, installedVersion: null, latestVersion: null, message: "本地开发链接（link:/workspace:），请用 dsh plugin --profile <name> add 更新。" });
						continue;
					}
					// v0.8：file: 安装包（vendor tgz/目录）也联网更新，仅管理器自身仍走 dsh plugin add
					const installed = packageInfoOf(packageName, this.baseUrl).installedVersion;
					let best = LATEST_CACHE.get(packageName);
					if (best === void 0 || best.version === null) {
						// 显式手势（点更新）：force 穿透失败合流窗口与退避，保证真的再联网一次
						best = await refreshLatest(packageName, this.sources, { force: true });
					}
					if (best.version === null) {
						const failure = versionFailureText(best.reason);
						items.push({ packageName, status: failure.status, reason: best.reason, url: null, sourceName: null, installedVersion: installed, latestVersion: null, message: failure.message });
						continue;
					}
					if (installed !== null && compareVersions(best.version, installed) <= 0) {
						items.push({ packageName, status: "up-to-date", url: null, sourceName: null, installedVersion: installed, latestVersion: best.version, message: null });
						continue;
					}
					const found = this.bestSourceOf(best);
					if (found.source === void 0) {
						items.push({ packageName, status: "failed", url: null, sourceName: null, installedVersion: installed, latestVersion: best.version, message: found.message });
						continue;
					}
					const source = found.source;
					if (source.type === "registry") {
						// registry 源直接用内置 pnpm 路径更可靠
						this.assertAgentSessionsIdle();
						const item = await this.updateOne(packageName);
						items.push({ packageName, status: item.status === "updated" ? "up-to-date" : item.status === "failed" ? "failed" : "need-download", url: null, sourceName: source.name, installedVersion: item.installedVersion, latestVersion: item.latestVersion, message: item.message });
						continue;
					}
					const target = await resolveSourceDownloadUrl(source, best, { allowUnverifiedFallback: this.security.unverifiedDownloads === "allow" });
					if (target === null) {
						items.push({ packageName, status: "failed", url: null, sourceName: source.name, installedVersion: installed, latestVersion: best.version, message: "无法解析下载链接（该源未提供发布资产）。" });
						continue;
					}
					// C-01：默认 deny 时不可验证的来源不给下载链接、不写 pendingDownloads
					if (target.url === null) {
						const blockedMessage = target.note ?? "该来源无法校验完整性，按默认安全策略已拒绝下载。";
						this.log("updateBrowser", `${packageName} blocked: ${blockedMessage}`);
						items.push({ packageName, status: "failed", url: null, sourceName: source.name, installedVersion: installed, latestVersion: best.version, message: blockedMessage });
						continue;
					}
					this.log("updateBrowser", `${packageName} -> ${target.url.slice(0, 120)}`);
					// provenance：把本次下载的期望记进侧车，checkDownloads 只认这些记录
					this.rememberPendingDownload({ url: target.url, packageName, version: best.version, sourceName: source.name, expect: target.expect, unverified: target.allowUnverified === true });
					const downloadMessage = target.note === undefined ? "已生成下载链接，请用浏览器/NDM 下载后自动安装。" : `已生成下载链接，请用浏览器/NDM 下载后自动安装。注意：${target.note}`;
					this.progressAdvance(packageName, "need-download", downloadMessage);
					items.push({ packageName, status: "need-download", url: target.url, sourceName: source.name, installedVersion: installed, latestVersion: best.version, message: downloadMessage });
				}
				if (progressOn) this.progressFinish(items.filter((item) => item.status === "need-download").length > 0 ? "等待浏览器/NDM 下载并自动安装" : "浏览器更新请求已处理");
				await writeSidecarState(this.location, this.sidecar);
				return { items, snapshot: this.snapshot() };
			});
		}
		//#region 官方内置清单（1.1.5：宿主缓存 + 写代理，把 ~650ms 的 listBundles 挡在 UI 之外）
		/**
		 * 给引擎自带服务调用套一层「永不挂起」的保护。
		 *
		 * 边界要写清：`listBundles()` 是**同步**重建清单（~650ms），事件循环被占住时定时器也无法触发，
		 * 所以这层只能兜住「返回 pending promise 但永不 settle」的情况，挡不住同步长阻塞本身
		 * （那是引擎侧的问题，已作为上游建议记录在 docs/FAQ.md §六）。
		 */
		wrapOfficialService(service, timeoutMs = 20000) {
			const call = (method, ...args) => {
				const fn = service?.[method];
				if (typeof fn !== "function") return Promise.reject(new Error(`引擎未提供 pluginManager.${method}()`));
				let timer = null;
				const timeout = new Promise((_, reject) => {
					timer = setTimeout(() => reject(new Error(`pluginManager.${method}() 超时：${timeoutMs}ms 内没有返回`)), timeoutMs);
					if (typeof timer?.unref === "function") timer.unref();
				});
				const run = Promise.resolve().then(() => fn.apply(service, args));
				return Promise.race([run, timeout]).finally(() => {
					if (timer !== null) clearTimeout(timer);
				});
			};
			return {
				listBundles: () => call("listBundles"),
				listVersionExemptions: () => call("listVersionExemptions"),
				setBundleEnabled: (name, enabled) => call("setBundleEnabled", name, enabled),
				setVersionExemption: (packageVersion, runtimeVersion, enabled, acceptRisk) => call("setVersionExemption", packageVersion, runtimeVersion, enabled, acceptRisk)
			};
		}
		// 1.3.1（顺带修 1.3.0 的 wire 类型 bug）：缓存内部用毫秒数，RPC/客户端要 ISO 字符串或 null。
		cacheForWire(snapshot) {
			const time = snapshot.cachedAt;
			const stamp = typeof time === "number" && Number.isFinite(time) ? new Date(time).toISOString() : null;
			return { ...snapshot, cachedAt: stamp };
		}
		/** 缓存不可用时的统一结果（字段与 remote.js 的 officialBundlesResult 对齐）。 */
		officialCacheUnavailable(reason) {
			return {
				ok: false,
				available: false,
				bundles: [],
				exemptions: {},
				cachedAt: null,
				ageMs: null,
				stale: false,
				fromCache: false,
				degraded: false,
				reason: typeof reason === "string" && reason !== "" ? reason : "官方插件服务不可用",
				ms: 0,
				calls: 0,
				refreshing: false
			};
		}
		/**
		 * 快读：官方内置清单（命中缓存 ~0.2ms，过期则先返回旧数据并后台刷新）。
		 * 客户端「官方内置」页优先用它；拿不到时自动回落到引擎的 official remote。
		 */
		async officialBundles() {
			if (this.officialCache === null) {
				return this.officialCacheUnavailable("这台宿主没有可用的官方插件服务（旧版引擎或 plugin-manager 被禁用）：请在「全部插件」页管理。");
			}
			try {
				return this.cacheForWire(await this.officialCache.read());
			} catch (error) {
				return this.officialCacheUnavailable(`读取官方清单失败：${error instanceof Error ? error.message : String(error)}`);
			}
		}
		/** 强制刷新（用户点「刷新」时用；绕过 TTL，失败保留旧数据）。 */
		async officialBundlesRefresh() {
			if (this.officialCache === null) return this.officialCacheUnavailable("这台宿主没有可用的官方插件服务。");
			try {
				return this.cacheForWire(await this.officialCache.read({ force: true }));
			} catch (error) {
				return this.officialCacheUnavailable(`刷新官方清单失败：${error instanceof Error ? error.message : String(error)}`);
			}
		}
		/** 写代理：启用/停用官方可选包（走引擎服务 → 成功后让缓存失效）。 */
		async officialSetBundleEnabled(name, enabled) {
			if (this.dd.current().form === "desktop") return await this.desktopOfficialSetBundleEnabled(name, enabled);
			if (this.officialCache === null) return { ok: false, message: "这台宿主没有可用的官方插件服务，无法操作官方可选包。" };
			this.assertAgentSessionsIdle();
			const result = await this.officialCache.setEnabled(name, enabled);
			this.log("officialCache", `setBundleEnabled ${name}=${enabled} -> ${result.ok ? "ok" : "failed"}`);
			return { ok: result.ok === true, message: typeof result.message === "string" ? result.message : "" };
		}
		/** 写代理：撤销版本豁免（走引擎服务 → 成功后让缓存失效）。 */
		async officialSetVersionExemption(packageVersion, runtimeVersion) {
			if (this.dd.current().form === "desktop") return await this.desktopOfficialSetVersionExemption(packageVersion, runtimeVersion);
			if (this.officialCache === null) return { ok: false, message: "这台宿主没有可用的官方插件服务，无法撤销版本豁免。" };
			this.assertAgentSessionsIdle();
			const result = await this.officialCache.revokeExemption(packageVersion, runtimeVersion);
			this.log("officialCache", `revokeExemption ${packageVersion}@${runtimeVersion} -> ${result.ok ? "ok" : "failed"}`);
			return { ok: result.ok === true, message: typeof result.message === "string" ? result.message : "" };
		}
		//#endregion

		//#region 插件市场（1.1.6 重构：搜索即用，不再预加载精选目录）
		/** 把 npm registry 搜索命中喂成市场条目（客户端只认这一种形状）。 */
		normalizeSearchHit(hit) {
			const pkg = hit?.package ?? {};
			const name = typeof pkg.name === "string" ? pkg.name.trim() : "";
			if (name === "") return null;
			const links = pkg.links ?? {};
			const text = (value) => (typeof value === "string" && value !== "" ? value : null);
			return {
				name,
				version: text(pkg.version),
				description: text(pkg.description),
				updatedAt: typeof pkg.date === "string" ? pkg.date.slice(0, 10) : null,
				publisher: typeof pkg.publisher?.username === "string" ? pkg.publisher.username : null,
				npm: name,
				repository: text(links.repository),
				homepage: text(links.homepage),
				keywords: Array.isArray(pkg.keywords) ? pkg.keywords.filter((k) => typeof k === "string").slice(0, 12) : [],
				// npm 搜索不带 star 数：显式给 null，避免客户端 `!== null` 判断把 undefined 当数字渲染成裸 ★
				stars: null
			};
		}
		/** 精确包名直查（packument）：保证「搜完整包名」必中，不被搜索排序挤出前 N。 */
		async marketExactHit(packageName) {
			try {
				const response = await fetch(`https://registry.npmjs.org/${packageName.replaceAll("/", "%2F")}`, {
					signal: AbortSignal.timeout(8000),
					headers: { accept: "application/vnd.npm.install-v1+json, application/json", "user-agent": "dsh-drydock" }
				});
				if (!response.ok) return null;
				const meta = await response.json();
				if (meta?.name !== packageName) return null;
				const text = (value) => (typeof value === "string" && value !== "" ? value : null);
				return {
					name: packageName,
					version: typeof meta["dist-tags"]?.latest === "string" ? meta["dist-tags"].latest : null,
					description: text(meta.description),
					updatedAt: typeof meta.time?.modified === "string" ? meta.time.modified.slice(0, 10) : null,
					publisher: null,
					npm: packageName,
					repository: text(meta.repository?.url),
					homepage: text(meta.homepage),
					keywords: Array.isArray(meta.keywords) ? meta.keywords.filter((k) => typeof k === "string").slice(0, 12) : [],
					// npm 搜索不带 star 数：显式给 null，避免客户端 `!== null` 判断把 undefined 当数字渲染成裸 ★
					stars: null
				};
			} catch {
				return null;
			}
		}
		/**
		 * 1.1.6（重构）：市场搜索 —— 按关键词查 npm registry，不再一次拉全量精选目录。
		 *
		 * 查询构造：`<q> keywords:dsh-plugin`（用户自带 `keywords:` / `scope:` / `author:` 等限定词时原样用）。
		 * 补强：① 完整包名再直查 packument 补一条，保证「搜准确包名」必中；
		 *      ② registry 不可用/零命中时退回 GitHub `topic:dsh-plugin` 搜索并按关键词本地过滤。
		 * @returns {query, source, items, hasMore, notice}
		 */
		async marketSearch(query, options = {}) {
			const q = typeof query === "string" ? query.trim() : "";
			const size = Math.min(Math.max(Number(options?.size) || 20, 1), 50);
			const from = Math.max(Number(options?.from) || 0, 0);
			if (q === "") return { query: "", source: "idle", items: [], hasMore: false, notice: null };
			return this.dedupe(`marketSearch:${q}:${from}:${size}`, async () => {
				const notices = [];
				let dshmarketNotice = null;
				// 1.3.0 B/D（用户 2026-12-24 建议）：搜包优先用 dshmarket 公共目录（dshmarket.com/index.json），
				// 目录不可用/零命中再降级回原来的 npm registry 搜索。
				// 停用条件：显式 env 关闭（测试用桩网络时也由测试设 env）。
				// 1.3.0 真机（2026-12-24 17:54）：**不再**用「globalThis.fetch 被替换过」自动关 dshmarket ——
				// 0.3 宿主加载插件后会包装 globalThis.fetch，这个判据在真机上恒为 true，
				// 搜包永远悄悄退回 npm（source=npm-search，notice=null 用户完全看不出）。
				// 带 `keywords:`/`scope:` 等限定词的查询是 npm 语法，直接走 npm。
				const npmQualified = /(keywords|scope|author|maintainer|publisher):/i.test(q);
				const dshmarketOff = process.env.DSH_DRYDOCK_NO_DSHMARKET === "1";
				if (!dshmarketOff && !npmQualified) {
					const catalog = await fetchDshmarketCatalog({ timeoutMs: DSHMARKET_TIMEOUT_MS });
					if (catalog.ok) {
						const found = searchDshmarket(catalog.items, q, { from, size });
						if (found.total > 0) {
							// title 只用于本地搜索评分（GitHub repo 别名），不进 RPC 结果（schema 只认既有字段）。
							const clean = (item) => { if (item && typeof item === "object" && "title" in item) { const { title: _title, ...rest } = item; return rest; } return item; };
							let outItems = found.items.map(clean);
							let hasMore = found.hasMore;
							// 完整包名补一条 npm 最新版本（目录快照可能滞后）；npm 不可用不影响目录结果。
							if (from === 0 && /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/i.test(q)) {
								const exact = await this.marketExactHit(q);
								if (exact !== null) {
									const merged = mergeDshmarketExactHit(outItems, clean(exact), size);
									outItems = merged.items;
									if (merged.added) hasMore = hasMore || found.total >= size;
								}
							}
							this.log("marketSearch", `${q} -> ${outItems.length} 条（dshmarket-index）`);
							return { query: q, source: "dshmarket-index", items: outItems, hasMore, notice: null };
						}
						dshmarketNotice = "dshmarket 目录无命中，已改用 npm 搜索";
					} else {
						dshmarketNotice = `dshmarket 目录不可用（${catalog.error ?? "未知"}），已改用 npm 搜索`;
					}
				}
				let items = [];
				let source = "npm-search";
				try {
					const text = /(keywords|scope|author|maintainer|publisher):/i.test(q) ? q : `${q} keywords:${MARKET_KEYWORD}`;
					const url = `${MARKET_SEARCH_BASE}?text=${encodeURIComponent(text)}&size=${size}&from=${from}`;
					const response = await fetch(url, { signal: AbortSignal.timeout(10000), headers: { accept: "application/json", "user-agent": "dsh-drydock" } });
					if (response.ok) {
						const data = await response.json();
						items = (Array.isArray(data?.objects) ? data.objects : []).map((hit) => this.normalizeSearchHit(hit)).filter((item) => item !== null);
					} else {
						notices.push(`npm 搜索返回 ${response.status}`);
					}
				} catch (error) {
					notices.push(`npm 搜索不可用（${error instanceof Error ? error.message : String(error)}）`);
				}
				// ① 完整包名直查补一条（仅首页）
				if (from === 0 && /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/i.test(q) && !items.some((item) => item.name === q)) {
					const exact = await this.marketExactHit(q);
					if (exact !== null) items = [exact, ...items].slice(0, size);
				}
				// ② registry 零命中/不可用 → GitHub topic 兜底（按关键词本地过滤；只在首页做，翻页不再重复拉）
				if (items.length === 0 && from === 0) {
					try {
						const response = await fetch(`https://api.github.com/search/repositories?q=${encodeURIComponent(MARKET_GITHUB_TOPIC)}&sort=stars&order=desc&per_page=50`, {
							signal: AbortSignal.timeout(10000),
							headers: { "user-agent": "dsh-drydock", accept: "application/vnd.github+json" }
						});
						if (response.ok) {
							const data = await response.json();
							const needle = q.toLocaleLowerCase();
							items = (data?.items ?? [])
								.map((repo) => this.normalizeGithubEntry(repo))
								.filter((item) => item !== null && (item.name.toLocaleLowerCase().includes(needle) || (item.description ?? "").toLocaleLowerCase().includes(needle)));
							if (items.length > 0) source = "github-fallback";
						}
					} catch { /* 全部失败：按零结果返回 */ }
				}
				// ③ 相关度排序 + **过滤零分结果**（否则搜什么词都返回一屏热门插件，空态与直装兜底永远不可达）。
				//    跳过条件：查询本身带 `keywords:`/`scope:` 等限定词（那是"浏览"语义，不该被关键词打分淘汰）。
				if (items.length > 0) {
					const browsing = /(keywords|scope|author|maintainer|publisher):/i.test(q);
					const ranked = this.rankMarketItems(items, q);
					items = browsing ? ranked : ranked.filter((item) => marketRelevance(item, q) > 0);
				}
				if (notices.length > 0) notices.push(source === "github-fallback" ? "已改用 GitHub 搜索兜底。" : "本次结果可能不完整。");
				this.log("marketSearch", `${q} -> ${items.length} 条（${source}）`);
				// GitHub 兜底没有翻页能力（一次 50 条、无 offset）→ 不再声称 hasMore，避免「加载更多」无限重复
				const hasMore = source === "github-fallback" ? false : items.length >= size;
				const combinedNotice = [dshmarketNotice, notices.length > 0 ? notices.join("；") : null].filter(Boolean).join("；");
				return { query: q, source, items, hasMore, notice: combinedNotice === "" ? null : combinedNotice };
			});
		}
		/**
		 * 规范化 GitHub 搜索兜底条目 —— **必须与搜索条目同形**（客户端只认一种形状）：
		 * description 是字符串（不是 {en} 对象，否则 React 直接抛 "Objects are not valid as a React child"）、
		 * repository 给仓库地址（安装按钮据此走 GitHub 下载，而不是空 url 被宿主拒成「不支持的来源」）、
		 * version/npm 为 null、stars 用 stargazers_count。
		 */
		normalizeGithubEntry(repo) {
			const fullName = typeof repo?.full_name === "string" ? repo.full_name.trim() : "";
			if (fullName === "") return null;
			const url = `https://github.com/${fullName}`;
			return {
				name: fullName,
				version: null,
				npm: null,
				repository: url,
				homepage: null,
				publisher: fullName.split("/")[0],
				updatedAt: typeof repo.updated_at === "string" ? repo.updated_at.slice(0, 10) : null,
				description: typeof repo.description === "string" && repo.description.trim() !== "" ? repo.description.trim() : null,
				keywords: Array.isArray(repo.topics) ? repo.topics.filter((t) => typeof t === "string").slice(0, 12) : [],
				stars: Number.isFinite(repo.stargazers_count) ? repo.stargazers_count : null
			};
		}
		/** 市场结果相关度排序（纯函数 rankMarketResults 的薄包装，见模块顶部）。 */
		rankMarketItems(items, query) {
			return rankMarketResults(items, query);
		}
		/**
		 * 市场一键安装。target 来自搜索结果（客户端传入），host 侧白名单：
		 * npm 包名 -> registry 直装（预构建 tarball，最可靠）；否则 GitHub 下载
		 * （release .tgz -> codeload 兜底）。带 pnpm 11 陷阱恢复（hoist 漂移重建、
		 * minimumReleaseAge 跳过）与装后防砖校验（无 dsh 清单/产物自动卸载）。
		 * dryRun 只解析不安装。
		 */
		marketInstall(target, dryRun) {
			return this.serialize(async () => {
				const prepared = await this.prepareMarketTarget(target, { dryRun: dryRun === true });
				if (!prepared.ok) return prepared.result;
				if (dryRun !== true) this.assertAgentSessionsIdle();
				try {
					return await this.installPreparedMarketTarget(prepared.prepared);
				} finally {
					await this.cleanupPreparedMarketTarget(prepared.prepared);
				}
			});
		}
		/**
		 * 1.2.4（W14）：市场目标解析 + 预检 helper。marketInstall 与 marketRehearse 共用同一份：
		 * 目标白名单校验、已安装检测、GitHub 仓库清单与 dsh 预检、npm 精确版本解析、
		 * hostGate/probeGate、GitHub 下载/摘要/provenance。
		 * 成功返回 `{ ok: true, prepared }`；不满足返回 `{ ok: false, result }`（与 marketInstall 同形）。
		 */
		async prepareMarketTarget(target, options = {}) {
			const dryRun = options?.dryRun === true;
			const name = typeof target?.name === "string" ? target.name : "";
			const url = typeof target?.url === "string" ? target.url : "";
			if (name === "") return { ok: false, result: { status: "failed", code: "unsupported-source", packageName: null, url: null, method: null, message: "缺少市场条目。" } };
			const npm = typeof target?.npm === "string" && /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/.test(target.npm) ? target.npm : null;
			const repo = /^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\/tree\/.+)?\/?$/.exec(url);
			if (npm === null && repo === null) {
				return { ok: false, result: { status: "failed", code: "unsupported-source", packageName: null, url: null, method: null, message: `不支持的来源：${url.slice(0, 120)}` } };
			}
			const method = npm !== null ? "npm" : "github";
			const packageName = npm ?? name;
			// 1) 已安装检测（loader 条目 + profile 依赖）
			const installedNames = new Set(Object.keys(this.profileDeps));
			for (const entry of this.ctx.loader.entries()) {
				if (!entry.options.group) installedNames.add(packageRoot(entry.options.name));
			}
			if (installedNames.has(packageName)) {
				return { ok: false, result: { status: "already-installed", code: "already-installed", packageName, url: npm !== null ? `https://registry.npmjs.org/${npm}` : url, method, message: `${packageName} 已安装。` } };
			}
			// 2) GitHub 路径：先读仓库清单拿真实包名 + dsh 预检（无 dsh.bundle/client 直接拒绝）
			let githubManifest = null;
			if (npm === null) {
				try {
					const response = await fetch(`https://raw.githubusercontent.com/${repo[1]}/HEAD/package.json`, {
						signal: AbortSignal.timeout(8000),
						headers: { "user-agent": "dsh-drydock" }
					});
					if (response.ok) githubManifest = await response.json();
				} catch { /* 清单不可读 -> 装后校验兜底 */ }
				const realName = githubManifest?.name;
				if (typeof realName === "string" && realName !== "" && installedNames.has(realName)) {
					return { ok: false, result: { status: "already-installed", code: "already-installed", packageName: realName, url, method, message: `${realName} 已安装。` } };
				}
				if (githubManifest !== null && githubManifest?.dsh?.bundle?.patch === void 0 && githubManifest?.dsh?.client === void 0) {
					return { ok: false, result: { status: "failed", code: "unsupported-source", packageName: name, url, method: null, message: "该仓库未声明 dsh 清单（dsh.bundle / dsh.client），无法作为插件安装。" } };
				}
			}
			// 3) 解析安装来源
			const installUrl = npm !== null ? `https://registry.npmjs.org/${npm}` : url;
			if (dryRun) {
				return { ok: false, result: { status: "dry-run", packageName, url: installUrl, method, message: `将安装 ${packageName}（${method === "npm" ? "npm registry" : "GitHub"}）。` } };
			}
			// 3.2) 版本/制品钉死：npm 解析 registry latest（或采用 target.version）；GitHub 版本取仓库清单
			let version = null;
			if (npm !== null) {
				const wanted = typeof target?.version === "string" ? target.version.trim() : "";
				if (wanted !== "" && /^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(wanted)) {
					version = wanted;
				} else {
					const hit = await this.marketExactHit(npm);
					const latest = typeof hit?.version === "string" ? hit.version.trim() : "";
					if (latest === "") {
						return { ok: false, result: { status: "failed", code: "source-download-failed", packageName, url: installUrl, method, message: `无法解析 ${npm} 的最新版本，请稍后重试。` } };
					}
					version = latest;
				}
			} else if (typeof githubManifest?.version === "string" && githubManifest.version !== "") {
				version = githubManifest.version;
			}
			const installSpecForNpm = npm !== null ? `${npm}@${version}` : null;
			// 3.5) 1.1.1 宿主兼容门禁：market 也走安装路径，同样在 pnpm 之前判定（GitHub 路径能读到仓库清单就一并校验 requirements）
			const gateTarget = npm !== null || githubManifest === null
				? { name: npm ?? packageName, version }
				: { name: githubManifest.name ?? packageName, version: githubManifest.version ?? version, engines: githubManifest.engines ?? null, peerDependencies: githubManifest.peerDependencies ?? null };
			const marketRefusals = await this.hostGateRefusals("install", [gateTarget]);
			if (marketRefusals.length > 0) return { ok: false, result: { status: "failed", code: "host-gate-refused", packageName, url: installUrl, method, message: marketRefusals[0].message } };
			// 1.2.0 A4：probe 门禁（默认关）。npm 源钉 name@version；GitHub 源钉 `github:owner/repo`。
			const marketProbeGate = await this.probeGateRefusals("install", [{ ...gateTarget, spec: npm !== null ? installSpecForNpm : `github:${repo[1]}` }]);
			if (marketProbeGate.refused.length > 0) return { ok: false, result: { status: "failed", code: marketProbeGate.refused[0].code ?? "install-probe-failed", packageName, url: installUrl, method, message: marketProbeGate.refused[0].message } };
			// 4) 制品获取（GitHub 下载到临时文件，prepared 持有它供预演与 commit 使用）
			let artifactPath = null;
			let digest = null;
			if (npm === null) {
				const [owner, repoName] = repo[1].split("/");
				// CWE-494：市场一键安装同样要过完整性校验。能拿到 release 资产的 digest 就强制校验；
				// 拿不到（无 digest / 只能回退源码归档）时按 security.unverifiedDownloads 决定放不放行。
				const allowUnverified = this.security.unverifiedDownloads === "allow";
				let downloadUrl = null;
				let expect;
				let unverifiedNote = "该仓库没有可校验的 release 资产，回退到源码归档下载（分支内容随时可被替换）";
				try {
					const release = await fetchGitHubRelease(repo[1]);
					if (release !== null) {
						const tgz = (release.assets ?? []).find((a) => /\.(tgz|tar\.gz)$/i.test(a.name ?? ""));
						if (tgz?.browser_download_url) {
							downloadUrl = tgz.browser_download_url;
							expect = assetExpectOf(tgz) ?? undefined;
							if (expect === undefined) unverifiedNote = "该 release 资产没有摘要（digest）";
						}
					}
					if (downloadUrl === null) downloadUrl = `https://codeload.github.com/${owner}/${repoName}/tar.gz/refs/heads/main`;
				} catch {
					downloadUrl = `https://codeload.github.com/${owner}/${repoName}/tar.gz/refs/heads/main`;
				}
				const noteForUser = expect !== undefined
					? ""
					: allowUnverified
						? `（注意：${unverifiedNote}，本次下载未做完整性校验）`
						: `（${unverifiedNote}，按默认安全策略已拒绝下载：如需继续，请在 profile 的 cordis.patch.yml 里为 dsh-drydock 设置 security.unverifiedDownloads: allow）`;
				this.log("marketInstall", `${packageName} downloading ${downloadUrl.slice(0, 120)}${noteForUser}`);
				if (expect === undefined && !allowUnverified) {
					return { ok: false, result: { status: "failed", code: "provenance-required", packageName, url: installUrl, method, message: `${unverifiedNote}，按默认安全策略已拒绝下载。如确需继续，请在 profile 的 cordis.patch.yml 里为 dsh-drydock 设置 security.unverifiedDownloads: allow。` } };
				}
				const dl = await downloadPluginUrl(downloadUrl, (line) => this.log("market-download", line), {
					expect,
					allowUnverified: expect === undefined && allowUnverified
				});
				if (dl.status !== "downloaded" || dl.file === null) {
					return { ok: false, result: { status: "failed", code: "source-download-failed", packageName, url: installUrl, method, message: dl.message ?? "下载失败" } };
				}
				artifactPath = dl.file;
				digest = typeof expect?.integrity === "string" ? expect.integrity : null;
			}
			const displaySpec = npm !== null ? `${npm}@${version}` : `GitHub ${repo[1]}${version === null ? "" : `@${version}`}`;
			const prepared = {
				packageName,
				realName: githubManifest?.name ?? packageName,
				method,
				version,
				url: installUrl,
				sourceUrl: url,
				installSpec: npm !== null ? installSpecForNpm : artifactPath,
				artifactPath,
				digest,
				githubManifest,
				target: { name, npm, url, version },
				displaySpec,
				stagedFiles: [],
				keepStaged: false
			};
			return { ok: true, prepared };
		}
		/** 1.2.4（W14）：用 prepared 的同一份解析结果执行真实安装（pnpm + 装后校验/自动卸载）。 */
		async installPreparedMarketTarget(prepared) {
			const { packageName, method, url: installUrl } = prepared;
			const failed = (code, message, nameOverride) => ({ status: "failed", ...(code ? { code } : {}), packageName: nameOverride ?? packageName, url: installUrl, method, message });
			if (method === "npm") {
				// 1.2.5（P2-7）：预演已把该 npm 包下进隔离 store，真实安装优先离线命中（避免同版本再下一遍）
				const result = await this.runPnpmWithRecovery(["add", prepared.installSpec, "--prefer-offline"]);
				if (result.status !== 0) return failed("commit-failed", result.error ?? "安装失败");
			} else {
				// 落到 profile 内的稳定位置再安装：临时目录的路径会被写进 dependencies，
				// 装完就删会让下一次 pnpm install 直接 ENOENT。
				const staged = this.stageArchiveForInstall(prepared.artifactPath, `${packageName}.tgz`);
				cleanupDownload(prepared.artifactPath);
				prepared.artifactPath = null;
				prepared.stagedFiles.push(staged);
				const result = await this.runPnpmWithRecovery(["add", staged]);
				if (result.status !== 0) {
					for (const stagedFile of prepared.stagedFiles) this.releaseStagedArchiveIfUnreferenced(stagedFile);
					prepared.stagedFiles = [];
					this.pruneVendorDownloads();
					return failed("commit-failed", result.error ?? "安装失败");
				}
			}
			// 5) 装后防砖校验：必须声明 dsh 清单（bundle 或 client），否则自动卸载
			this.profileDeps = readProfileDeps(this.location);
			PACKAGE_CACHE.clear();
			clearReadmeIntroCache();
			DEPENDENCY_CACHE.at = 0;
			DEPENDENCY_CACHE.data = null;
			const realInstalledName = prepared.realName ?? packageName;
			const root = join(this.location.directory, "node_modules", realInstalledName);
			let dshManifest = null;
			try {
				dshManifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))?.dsh ?? null;
			} catch { /* 未找到包目录 */ }
			if (dshManifest === null || (dshManifest?.bundle === void 0 && dshManifest?.client === void 0)) {
				const remove = await spawnPnpm(["remove", realInstalledName, "--config.minimumReleaseAge=0"], this.location.directory);
				for (const staged of prepared.stagedFiles) this.releaseStagedArchiveIfUnreferenced(staged);
				prepared.stagedFiles = [];
				this.pruneVendorDownloads();
				this.profileDeps = readProfileDeps(this.location);
				this.log("marketInstall", `${realInstalledName}: no dsh manifest after install — auto-removed (${remove.status})`);
				return failed("commit-failed", "安装成功但该包未声明 dsh 清单（缺少 dsh.bundle/dsh.client），已自动卸载，避免下次启动失败。", realInstalledName);
			}
			this.log("marketInstall", `installed ${realInstalledName} via ${method}`);
			// 建议四：安装时提示缺失的推荐依赖（dependencies/peerDependencies/可选 dsh.recommendedDeps）
			let missingDeps = [];
			try {
				const installedManifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
				const declared = {
					...(typeof installedManifest?.dependencies === "object" && installedManifest.dependencies !== null ? installedManifest.dependencies : {}),
					...(typeof installedManifest?.peerDependencies === "object" && installedManifest.peerDependencies !== null ? installedManifest.peerDependencies : {})
				};
				if (typeof installedManifest?.dsh?.recommendedDeps === "object" && installedManifest.dsh.recommendedDeps !== null) {
					for (const dep of Object.keys(installedManifest.dsh.recommendedDeps)) declared[dep] = installedManifest.dsh.recommendedDeps[dep];
				}
				const installedNames = new Set(Object.keys(this.profileDeps));
				for (const entry of this.ctx.loader.entries()) {
					if (!entry.options.group) installedNames.add(packageRoot(entry.options.name));
				}
				missingDeps = Object.keys(declared).filter((dep) => !installedNames.has(dep)).slice(0, 8);
			} catch { /* 清单不可读 -> 无提示 */ }
			const hint = missingDeps.length > 0 ? ` 提示：该插件依赖以下未安装包：${missingDeps.join(", ")}（可用市场/更新源安装）` : "";
			prepared.keepStaged = true;
			return { status: "installed", packageName: realInstalledName, url: installUrl, method, message: `${realInstalledName} 已安装，重启 profile 后生效。${hint}` };
		}
		/** 1.2.4（W14）：释放 prepared 持有的临时制品 / 失败时回收暂存归档。 */
		async cleanupPreparedMarketTarget(prepared) {
			if (prepared === null || prepared === void 0) return;
			if (typeof prepared.artifactPath === "string" && prepared.artifactPath !== "") {
				try { cleanupDownload(prepared.artifactPath); } catch { /* 临时文件清理失败不影响结果 */ }
				prepared.artifactPath = null;
			}
			if (prepared.keepStaged !== true && Array.isArray(prepared.stagedFiles) && prepared.stagedFiles.length > 0) {
				for (const staged of prepared.stagedFiles) {
					try { this.releaseStagedArchiveIfUnreferenced(staged); } catch { /* 回收失败留待启动清理 */ }
				}
				prepared.stagedFiles = [];
				try { this.pruneVendorDownloads(); } catch { /* 同上 */ }
			}
		}
		/** 1.2.4（W14）：市场安装预演的初始状态。 */
		marketRehearsalStateFor(key) {
			if (this.marketRehearsalStates === void 0 || this.marketRehearsalStates === null) this.marketRehearsalStates = new Map();
			let state = this.marketRehearsalStates.get(key);
			if (state === void 0) {
				state = { key, state: "idle", ok: null, phase: null, ms: null, port: null, profile: null, spec: null, reason: null, logTail: null, startedAt: null, finishedAt: null, steps: [], packageName: null, method: null, version: null, code: null, expiresAt: null, prepared: null };
				this.marketRehearsalStates.set(key, state);
			}
			return state;
		}
		/** 1.2.4（W14）：预演状态投影（字段与 remote.js 的 marketRehearseResult 对齐）。 */
		marketRehearsalProject(state) {
			const project = this.shadowTestProjectOf(state ?? {});
			return {
				key: typeof state?.key === "string" ? state.key : null,
				...project,
				packageName: typeof state?.packageName === "string" ? state.packageName : null,
				method: typeof state?.method === "string" ? state.method : null,
				version: typeof state?.version === "string" ? state.version : null,
				code: typeof state?.code === "string" ? state.code : null,
				expiresAt: typeof state?.expiresAt === "string" ? state.expiresAt : null
			};
		}
		/** 1.2.4（W14）：把一条通过但已过期的预演置为 stale 并释放 prepared。 */
		expireMarketRehearsal(state) {
			if (state === null || state === void 0) return;
			if (state.prepared !== null && state.prepared !== void 0) {
				void this.cleanupPreparedMarketTarget(state.prepared);
				state.prepared = null;
			}
			state.state = "fail";
			state.ok = false;
			state.code = "rehearsal-stale";
			state.reason = "预演结果已过期或目标已变化，请重新预演。";
			state.finishedAt = new Date().toISOString();
			state.expiresAt = new Date(Date.now() + (this.marketRehearsalTtlMs ?? 600000)).toISOString();
		}
		/** 1.2.4（W14）：清理过期预演状态与制品（TTL 到期后释放临时文件）。 */
		pruneMarketRehearsals() {
			if (!(this.marketRehearsalStates instanceof Map)) return;
			const now = Date.now();
			const timeoutMs = this.marketRehearsalTimeoutMs ?? 180000;
			for (const [key, state] of [...this.marketRehearsalStates.entries()]) {
				// B-07：running 状态超时（预演本身崩溃/未收敛）也要能回收，避免永久占住单飞槽
				if (state.state === "running") {
					const startedAt = typeof state.startedAt === "string" ? Date.parse(state.startedAt) : NaN;
					const stale = !Number.isFinite(startedAt) || now - startedAt > timeoutMs + 30000;
					if (!stale) continue;
					if (state.prepared !== null && state.prepared !== void 0) {
						void this.cleanupPreparedMarketTarget(state.prepared);
						state.prepared = null;
					}
					this.releaseShadowFlight("marketRehearse", key);
					Object.assign(state, {
						state: "fail",
						ok: false,
						phase: null,
						code: "rehearsal-timeout",
						reason: "预演超时未完成，已回收；请重新预演。",
						finishedAt: new Date(now).toISOString(),
						expiresAt: new Date(now + (this.marketRehearsalTtlMs ?? 600000)).toISOString()
					});
					this.log("marketRehearse", `reclaimed stale running key=${key}`);
					continue;
				}
				const expiresAt = typeof state.expiresAt === "string" ? Date.parse(state.expiresAt) : NaN;
				if (!Number.isFinite(expiresAt) || expiresAt > now) continue;
				if (state.state === "pass" && state.prepared !== null && state.prepared !== void 0) {
					this.expireMarketRehearsal(state);
					continue;
				}
				if (state.prepared !== null && state.prepared !== void 0) void this.cleanupPreparedMarketTarget(state.prepared);
				state.prepared = null;
				this.marketRehearsalStates.delete(key);
			}
		}
		/**
		 * 1.2.4（W14）：市场安装预演（方案 B）。
		 * 立即返回状态；解析/预检失败直接返回 fail（不抛错），通过后由用户调 marketCommitInstall。
		 * 全局单飞：同一时间最多 1 个 running；预演不动真实 profile。
		 */
		async marketRehearse(target) {
			this.pruneMarketRehearsals();
			if (!(this.marketRehearsalStates instanceof Map)) this.marketRehearsalStates = new Map();
			for (const existing of this.marketRehearsalStates.values()) {
				if (existing.state === "running") {
					return {
						...this.marketRehearsalProject({}),
						key: null,
						state: "fail",
						ok: false,
						code: "rehearsal-busy",
						reason: "上一次安装预演仍在进行，请等它结束或稍后重试。"
					};
				}
			}
			// 1.2.5（P1-4）：跨入口单飞 —— selfUpdateTest / modShadowTest 正在预演时，市场预演直接拒绝
			if (this.shadowFlightTaken()) {
				return {
					...this.marketRehearsalProject({}),
					key: null,
					state: "fail",
					ok: false,
					code: "rehearsal-busy",
					reason: `另一场预演正在进行（${this.shadowFlightLabel()}），请等它结束或稍后重试。`
				};
			}
			const key = `mkt-${Date.now().toString(36)}-${(this.marketRehearsalSeq = (this.marketRehearsalSeq ?? 0) + 1).toString(36)}`;
			const state = this.marketRehearsalStateFor(key);
			Object.assign(state, {
				key,
				state: "running",
				ok: null,
				phase: "prepare",
				ms: null,
				port: null,
				profile: null,
				spec: null,
				reason: null,
				logTail: null,
				startedAt: new Date().toISOString(),
				finishedAt: null,
				steps: [],
				packageName: typeof target?.name === "string" ? target.name : null,
				method: null,
				version: typeof target?.version === "string" && target.version.trim() !== "" ? target.version.trim() : null,
				code: null,
				expiresAt: null,
				prepared: null
			});
			// B-07：prepareMarketTarget 抛错（解析/下载/网络异常）不能把 state 留在 running
			let prep;
			try {
				prep = await this.prepareMarketTarget(target);
			} catch (error) {
				const message = `预检异常：${error instanceof Error ? error.message : String(error)}`;
				Object.assign(state, {
					state: "fail",
					ok: false,
					phase: null,
					code: "rehearsal-failed",
					reason: message,
					finishedAt: new Date().toISOString(),
					expiresAt: new Date(Date.now() + (this.marketRehearsalTtlMs ?? 600000)).toISOString(),
					prepared: null
				});
				this.log("marketRehearse", `preflight threw: ${message}`);
				return this.marketRehearsalProject(state);
			}
			if (!prep.ok) {
				const hit = prep.result ?? {};
				const message = typeof hit.message === "string" && hit.message !== "" ? hit.message : "安装目标预检未通过。";
				Object.assign(state, {
					state: "fail",
					ok: false,
					phase: null,
					reason: message,
					code: hit.code ?? (hit.status === "already-installed" ? "already-installed" : "rehearsal-failed"),
					packageName: typeof hit.packageName === "string" ? hit.packageName : state.packageName,
					method: typeof hit.method === "string" ? hit.method : state.method,
					finishedAt: new Date().toISOString(),
					expiresAt: new Date(Date.now() + (this.marketRehearsalTtlMs ?? 600000)).toISOString(),
					prepared: null
				});
				this.log("marketRehearse", `preflight failed: ${state.code ?? "?"} ${message}`);
				return this.marketRehearsalProject(state);
			}
			// 1.2.5（P1-4）：prepareMarketTarget 是异步的（解析/下载），期间可能已有别的入口开跑 → 占单飞槽
			if (!this.claimShadowFlight("marketRehearse", key, prep.prepared.displaySpec)) {
				void this.cleanupPreparedMarketTarget(prep.prepared);
				Object.assign(state, {
					state: "fail",
					ok: false,
					phase: null,
					code: "rehearsal-busy",
					reason: `另一场预演正在进行（${this.shadowFlightLabel()}），请等它结束或稍后重试。`,
					finishedAt: new Date().toISOString(),
					prepared: null
				});
				return this.marketRehearsalProject(state);
			}
			const prepared = prep.prepared;
			state.packageName = prepared.packageName;
			state.method = prepared.method;
			state.version = prepared.version;
			state.spec = prepared.displaySpec;
			state.prepared = prepared;
			// B-07：runShadowBootTest 同步抛错时也要释放单飞槽并收敛状态，不能留给上面的 then 链
			let runner;
			try {
				runner = this.runShadowBootTest(state, prepared.installSpec, { timeoutMs: this.marketRehearsalTimeoutMs ?? 180000 }, "marketRehearse");
			} catch (error) {
				this.releaseShadowFlight("marketRehearse", key);
				void this.cleanupPreparedMarketTarget(prepared);
				Object.assign(state, {
					state: "fail",
					ok: false,
					phase: null,
					code: "rehearsal-failed",
					reason: `预演异常：${error instanceof Error ? error.message : String(error)}`,
					finishedAt: new Date().toISOString(),
					expiresAt: new Date(Date.now() + (this.marketRehearsalTtlMs ?? 600000)).toISOString(),
					prepared: null
				});
				this.log("marketRehearse", `runner threw: ${error instanceof Error ? error.message : String(error)}`);
				return this.marketRehearsalProject(state);
			}
			Promise.resolve(runner).then(() => {
				if (state.state === "pass") {
					state.expiresAt = new Date(Date.now() + (this.marketRehearsalTtlMs ?? 600000)).toISOString();
					state.code = null;
					this.log("marketRehearse", `pass key=${key} spec=${prepared.displaySpec}`);
				} else {
					if (state.code === null || state.code === void 0) {
						state.code = typeof state.reason === "string" && /超时|timeout/i.test(state.reason) ? "rehearsal-timeout" : "rehearsal-failed";
					}
					state.prepared = null;
					void this.cleanupPreparedMarketTarget(prepared);
					state.expiresAt = new Date(Date.now() + (this.marketRehearsalTtlMs ?? 600000)).toISOString();
					this.log("marketRehearse", `fail key=${key} code=${state.code} reason=${state.reason ?? "?"}`);
				}
			}).finally(() => {
				// 1.2.5（P1-4）：释放单飞槽（无论 pass/fail）
				this.releaseShadowFlight("marketRehearse", key);
			}).catch((error) => {
				// runner 不应 reject；兜底释放 + 把状态收敛成 fail，避免永久 running
				this.log("marketRehearse", `runner 异常：${error instanceof Error ? error.message : String(error)}`);
				if (state.state === "running") {
					state.state = "fail";
					state.ok = false;
					state.code = "rehearsal-failed";
					state.reason = `预演异常：${error instanceof Error ? error.message : String(error)}`;
					state.finishedAt = new Date().toISOString();
					state.prepared = null;
					void this.cleanupPreparedMarketTarget(prepared);
				}
			});
			return this.marketRehearsalProject(state);
		}
		/** 1.2.4（W14）：只读轮询市场安装预演状态。 */
		async marketRehearseStatus(key) {
			this.pruneMarketRehearsals();
			const k = typeof key === "string" ? key.trim() : "";
			const state = k !== "" && this.marketRehearsalStates instanceof Map ? this.marketRehearsalStates.get(k) : void 0;
			if (state === void 0 || state === null) {
				return {
					...this.marketRehearsalProject({}),
					key: k === "" ? null : k,
					state: "fail",
					ok: false,
					code: "rehearsal-stale",
					reason: "预演结果已过期或目标已变化，请重新预演。"
				};
			}
			if (state.state === "pass" && typeof state.expiresAt === "string" && Date.parse(state.expiresAt) <= Date.now()) {
				this.expireMarketRehearsal(state);
			}
			return this.marketRehearsalProject(state);
		}
		/** 1.2.4（W14）：预演通过后，用同一份 prepared 制品执行真实安装。 */
		marketCommitInstall(key) {
			return this.serialize(async () => {
				this.pruneMarketRehearsals();
				const k = typeof key === "string" ? key.trim() : "";
				const state = k !== "" && this.marketRehearsalStates instanceof Map ? this.marketRehearsalStates.get(k) : void 0;
				const expired = state !== void 0 && state !== null && typeof state.expiresAt === "string" && Date.parse(state.expiresAt) <= Date.now();
				if (state === void 0 || state === null || state.state !== "pass" || state.prepared === null || state.prepared === void 0 || expired) {
					if (state !== void 0 && state !== null && state.state === "pass" && expired) this.expireMarketRehearsal(state);
					return { status: "failed", code: "rehearsal-stale", packageName: state?.packageName ?? null, url: null, method: state?.method ?? null, message: "预演结果已过期或目标已变化，请重新预演。" };
				}
				this.assertAgentSessionsIdle();
				const prepared = state.prepared;
				state.prepared = null;
				let result;
				try {
					result = await this.installPreparedMarketTarget(prepared);
				} catch (error) {
					result = { status: "failed", code: "commit-failed", packageName: prepared.packageName, url: prepared.url, method: prepared.method, message: error instanceof Error ? error.message : String(error) };
				} finally {
					await this.cleanupPreparedMarketTarget(prepared);
				}
				state.finishedAt = new Date().toISOString();
				state.expiresAt = new Date(Date.now() + (this.marketRehearsalTtlMs ?? 600000)).toISOString();
				if (result.status === "installed") {
					state.ok = true;
					state.code = null;
				} else {
					state.state = "fail";
					state.ok = false;
					state.code = result.code ?? "commit-failed";
					state.reason = result.message ?? state.reason;
				}
				return result;
			});
		}
		/** pnpm 安装带已知陷阱恢复：hoist 漂移 -> 重建 modules 重试一次；minimumReleaseAge -> 跳过重试一次。 */
		async runPnpmWithRecovery(args) {
			let result = await spawnPnpm(args, this.location.directory);
			if (result.status === 0) return result;
			const output = `${result.error ?? ""}`;
			if (/hoist[- ]pattern[- ]diff/i.test(output)) {
				this.log("marketInstall", "pnpm modules dir drifted — rebuilding once and retrying");
				await spawnPnpm(["install", "--no-frozen-lockfile"], this.location.directory);
				result = await spawnPnpm(args, this.location.directory);
				if (result.status === 0) return result;
			}
			if (/minimumReleaseAge|too young|ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL/i.test(output)) {
				this.log("marketInstall", "fresh release age gate — retrying once with minimumReleaseAge=0");
				result = await spawnPnpm(["--config.minimumReleaseAge=0", ...args], this.location.directory);
			}
			return result;
		}
		//#endregion
		async updateOne(packageName) {
			const spec = this.profileDeps[packageName];
			if (spec === void 0) {
				return {
					packageName,
					status: "not-managed",
					message: "不是本 profile 的依赖（随 dsh 安装提供），请通过更新 dsh 安装本体获取新版本。",
					installedVersion: packageInfoOf(packageName, this.baseUrl).installedVersion,
					latestVersion: null
				};
			}
			if (packageName === SELF_MODULE) {
				return {
					packageName,
					status: "not-managed",
					message: "管理器自身不支持在线更新，请用 dsh plugin add 安装新版。",
					installedVersion: packageInfoOf(packageName, this.baseUrl).installedVersion,
					latestVersion: null
				};
			}
			if (/^(link:|workspace:)/.test(spec)) {
				return {
					packageName,
					status: "not-managed",
					message: "本地开发链接（link:/workspace:），请用 dsh plugin --profile <name> add <新包> 更新。",
					installedVersion: packageInfoOf(packageName, this.baseUrl).installedVersion,
					latestVersion: null
				};
			}
			// v0.8：file: 安装包（vendor tgz/目录）也联网更新，仅管理器自身仍走 dsh plugin add
			const installed = packageInfoOf(packageName, this.baseUrl).installedVersion;
			let best = LATEST_CACHE.get(packageName);
			if (best === void 0 || best.version === null) {
				// 显式手势（点更新/重试）：force 穿透失败合流窗口与退避，保证真的再联网一次
				best = await refreshLatest(packageName, this.sources, { force: true });
			}
			if (best.version === null) {
				const failure = versionFailureText(best.reason);
				return {
					packageName,
					status: failure.status,
					reason: best.reason,
					message: failure.message,
					installedVersion: installed,
					latestVersion: null
				};
			}
			if (installed !== null && compareVersions(best.version, installed) <= 0) {
				return {
					packageName,
					status: "up-to-date",
					message: null,
					installedVersion: installed,
					latestVersion: best.version
				};
			}
			const found = this.bestSourceOf(best);
			if (found.source === void 0) {
				return {
					packageName,
					status: "not-managed",
					message: found.message,
					installedVersion: installed,
					latestVersion: best.version
				};
			}
			const source = found.source;
			// 1.1.6（item 6）：目标版本范围校验结果（github 源不适用——它已在宿主门禁用真清单判过）
			let rangeGate = { refusals: [], warnings: [] };
			// github 源：解析下载链接 -> 通用下载器（HTTP 直链 / magnet / torrent，支持 P2P）
			// 注意：这里不再接受 dshfind —— 它的实现与默认源已随 CWE-494 修复移除，
			// 旧侧车里的 dshfind 条目在读取时就被剔除，不会走到这个分支。
			if (source.type === "github") {
				const target = await resolveSourceDownloadUrl(source, best, { allowUnverifiedFallback: this.security.unverifiedDownloads === "allow" });
				if (target === null) {
					return {
						packageName,
						status: "not-managed",
						message: "无法解析该源的下载链接。",
						installedVersion: installed,
						latestVersion: best.version
					};
				}
				// C-01：默认 deny 时不可验证的来源不下载
				if (target.url === null) {
					return {
						packageName,
						status: "failed",
						message: target.note ?? "该来源无法校验完整性，按默认安全策略已拒绝下载。",
						installedVersion: installed,
						latestVersion: best.version
					};
				}
				this.log("update", `${packageName}: downloading via ${source.type} from ${target.url.slice(0, 120)}${target.note === undefined ? "" : `（${target.note}）`}`);
				// CWE-494：能拿到摘要就强制校验；拿不到时由 resolveSourceDownloadUrl 显式标 allowUnverified，
				// 下载器默认对「无从校验」一律拒绝（fail-closed），不会静默放行。
				const dl = await downloadPluginUrl(target.url, (line) => this.log("download", line), {
					expect: target.expect,
					allowUnverified: target.allowUnverified === true
				});
				if (dl.status !== "downloaded" || dl.file === null) {
					return {
						packageName,
						status: "failed",
						message: dl.message ?? "下载失败",
						installedVersion: installed,
						latestVersion: best.version
					};
				}
				// 稳定暂存后安装（临时目录路径会被写进 dependencies，删掉就会让下次 install 失败）
				const staged = this.stageArchiveForInstall(dl.file, `${packageName}.tgz`);
				cleanupDownload(dl.file);
				// 1.1.1 宿主兼容门禁：归档里能读到清单 → 目标维度一并校验；读不到 → warn 不拦
				const githubRefusals = await this.hostGateRefusals("update", [readArchivePackageManifest(staged) ?? { name: packageName, version: best.version }]);
				if (githubRefusals.length > 0) {
					this.releaseStagedArchiveIfUnreferenced(staged);
					return { packageName, status: "failed", code: "host-gate-refused", message: githubRefusals[0].message, installedVersion: installed, latestVersion: best.version };
				}
				// 1.2.0 A4：probe 门禁（默认关；本地暂存归档就是这次要装的字节）
				const githubProbeGate = await this.probeGateRefusals("update", [{ ...(readArchivePackageManifest(staged) ?? { name: packageName, version: best.version }), spec: staged }]);
				if (githubProbeGate.refused.length > 0) {
					this.releaseStagedArchiveIfUnreferenced(staged);
					return { packageName, status: "failed", code: githubProbeGate.refused[0].code ?? "install-probe-failed", message: githubProbeGate.refused[0].message, installedVersion: installed, latestVersion: best.version };
				}
				const result = await spawnPnpm(["add", staged], this.location.directory);
				if (result.status !== 0) {
					this.releaseStagedArchiveIfUnreferenced(staged);
					return {
						packageName,
						status: "failed",
						message: result.error ?? "pnpm 更新失败",
						installedVersion: installed,
						latestVersion: best.version
					};
				}
			} else {
				const pnpmArgs = [`add`, `${packageName}@${best.version}`, "--registry", source.url];
				// 1.1.1 宿主兼容门禁（宿主维度）；1.1.6（item 6）目标维度：拉目标版本完整清单硬校验 engines/peers
				const registryRefusals = await this.hostGateRefusals("update", [{ name: packageName, version: best.version }]);
				if (registryRefusals.length > 0) return { packageName, status: "failed", code: "host-gate-refused", message: registryRefusals[0].message, installedVersion: installed, latestVersion: best.version };
				// 1.2.0 A4：probe 门禁（默认关）
				const registryProbeGate = await this.probeGateRefusals("update", [{ name: packageName, version: best.version, spec: `${packageName}@${best.version}` }]);
				if (registryProbeGate.refused.length > 0) return { packageName, status: "failed", code: registryProbeGate.refused[0].code ?? "install-probe-failed", message: registryProbeGate.refused[0].message, installedVersion: installed, latestVersion: best.version };
				rangeGate = await this.assessUpdateTargets(source.url, [{ name: packageName, version: best.version }]);
				if (rangeGate.refusals.length > 0) {
					return { packageName, status: "failed", code: rangeGate.refusals[0].code || "version-range-refused", message: rangeGate.refusals[0].message, installedVersion: installed, latestVersion: best.version };
				}
				this.progressAdvance(packageName, "installing", `正在安装 ${packageName}@${best.version}…`);
				const result = await spawnPnpm(pnpmArgs, this.location.directory);
				if (result.status !== 0) {
					return {
						packageName,
						status: "failed",
						message: result.error ?? "pnpm 更新失败",
						installedVersion: installed,
						latestVersion: best.version
					};
				}
			}
			// 更新成功：清缓存并重读已装版本（简介也要重探，包内容变了）
			PACKAGE_CACHE.delete(`${this.baseUrl}\0${packageName}`);
			README_INTRO_CACHE.delete(packageName);
			VERSION_CACHE.clear();
			LATEST_CACHE.set(packageName, { ...best, at: Date.now() });
			const newInstalled = packageInfoOf(packageName, this.baseUrl).installedVersion;
			// 1.1.6（item 5）：更新成功写「可一键回滚」历史（undo.restore-version 指向更新前的精确版本）；
			// item 2：把结果推进度（update() 回退到本函数时客户端轮询能看到 per 包结果）。
			const updateNotes = rangeGate.warnings.map((entry) => entry.message).join("；");
			const updatedMessage = "已更新到 " + (newInstalled ?? best.version) + "，重启 profile 后生效。"
				+ (updateNotes !== "" ? `（注意：${updateNotes}）` : "")
				+ "（可在「历史」里一键回滚本次更新。）";
			this.progressAdvance(packageName, "updated", updatedMessage);
			await this.recordHistory(
				"update",
				`更新 ${packageName}（${installed ?? "?"} → ${newInstalled ?? best.version}）`,
				source.type === "github" ? "github 源下载安装" : `registry 源 pnpm 直装 @ ${source.url}`,
				{ type: "restore-version", packageName, spec: installed },
				"ok"
			);
			return {
				packageName,
				status: "updated",
				message: updatedMessage,
				installedVersion: newInstalled,
				latestVersion: best.version
			};
		}
		snapshot() {
			let manifest = null;
			try { manifest = this.readManifestNow(); } catch { /* 清单读不到：照常列 loader entries */ }
			let ownerRows = [];
			try { ownerRows = readUserBundleOwnerRows(manifest, this.location.directory); } catch { /* 退回按 packageName 聚合 */ }
			const entries = [];
			for (const entry of this.ctx.loader.entries()) {
				if (entry.options.group) continue;
				entries.push(this.project(entry, ownerRows));
			}
			// 1.1.0：把「清单里有、loader 没有」的名字补成只读行 —— 否则 3080 只列已启用的，
			// 而 3081 兜底页列 dependencies ∪ bundles，两页数量永远对不上（用户报的就是这个）。
			try {
				entries.push(...mergeProfileOnlyBundles(entries, manifest));
			} catch {
				// 清单读不到就不补：列表本身仍然可用，不因一行补录失败把整页拖挂。
			}
			entries.sort((left, right) => {
				const order = { core: 0, recommended: 1, optional: 2 };
				const diff = (order[left.necessity] ?? 1) - (order[right.necessity] ?? 1);
				return diff !== 0 ? diff : left.configId.localeCompare(right.configId);
			});
			return {
				profileName: this.location.profileName,
				// 1.2.3-desktop.1：宿主形态（客户端据此跳过桌面版的三处插件页槽位；旧客户端忽略该可选字段）
				hostForm: this.hostFormForSnapshot(),
				// 1.3.1：与 policyStatus 同源（每次取最新判定的快照）。
				policy: this.dd.snapshot(),
				entries,
				// 1.0.3：official/authoritative/insecure 都在这里按服务端规则重算一遍，
				// 保证请求体/侧车里的自报 official 永远驱动不了「官方」徽标与信任层。
				sources: this.sources.map((source) => {
					const url = normalizeSourceUrl(source?.url);
					const official = isBuiltinAuthoritativeUrl(url);
					return { ...source, url, official, insecure: isInsecureSourceUrl(url), authoritative: source?.authoritative === true || official };
				}),
				// 1.1.0 M3：官方目录（保护集 17 / 隐藏集 8 / 模板 5 / 默认 bundle），
				// source=official 表示真的从 @deepseek-ai/dsh-official-bundles 读到；fallback 时 reason 说明原因。
				official: wireOfficialCatalog(OFFICIAL_CATALOG),
				// C-03/C-04：最近一次「检查更新」的预算执行结果（客户端据此提示「网络慢、已按预算中止」）
				lastRefresh: this.lastRefresh ?? null
			};
		}
		project(entry, ownerRows = null) {
			const self = entry.options.name === SELF_MODULE;
			const archived = ARCHIVED_IDS.has(entry.options.id);
			const protectedById = this.protectedIds.has(entry.options.id);
			const protectsManager = this.isManagerAncestor(entry);
			const protectionReason = self ? "管理器不能在自身管理界面中停用自己；如需禁用或卸载，请前往启动器兜底页（/plugins）或使用 dsh 命令行——兜底页独立于引擎存活，禁用后仍可恢复。" : protectsManager ? "该条目承载插件管理器的生命周期。" : archived ? "架构保留：由浏览器端/其它层提供，启用会破坏架构并导致界面崩坏，禁止开关。" : UI_CRITICAL_IDS.has(entry.options.id) ? "界面必需插件：停用会导致界面崩坏，禁止开关。" : protectedById ? "该条目是 Web 管理界面/会话恢复所必需的。" : null;
			const fiber = entry.fiber;
			const configId = entry.options.id;
			const packageName = packageRoot(entry.options.name);
			// 1.3.2：用户安装 bundle 的顶层 insert 行归属。仅作卡片聚合键；origin / managed 等
			// 安装与更新语义仍按真实 profile 依赖计算（子包不是可独立卸载的包）。
			let bundleName = null;
			try {
				const rows = ownerRows ?? readUserBundleOwnerRows(this.readManifestNow(), this.location.directory);
				bundleName = ownerBundleOfEntry(rows, { configId, moduleName: entry.options.name });
			} catch { /* 归属未知 → 客户端退回 packageName */ }
			const info = packageInfoOf(entry.options.name, this.baseUrl);
			const installed = info.installedVersion;
			const latestEntry = LATEST_CACHE.get(packageName);
			const latest = latestEntry?.version ?? null;
			const spec = this.profileDeps[packageName];
			const managed = spec !== void 0 && !/^(link:|workspace:)/.test(spec) && packageName !== SELF_MODULE;
			// 来源：人工修正优先，否则按 spec/仓库声明推导
			const sourceOverride = this.sidecar.overrides.source[packageName] ?? null;
			const source = sourceOverride ?? deriveSourceOf(spec, info.repository);
			let needsUpdate = null;
			if (info.isNpmPackage && installed !== null && latest !== null) {
				needsUpdate = compareVersions(latest, installed) > 0;
			}
			// 简介：官方 locale meta.description 优先（按界面语言 map）；其次内置目录；再无则从包 README（zh 优先）/ package.json.description 提取
			let description = DESCRIPTIONS[configId];
			let descriptionFull = description;
			let descriptionByLocale = null;
			let descriptionFullByLocale = null;
			// P-02：结果级缓存（含负结果）—— 修复前这里每次都要 4~6 次 existsSync + 1 次 statSync。
			// 有 locale 时即使命中内置 DESCRIPTIONS 也要取：否则英文界面仍显示内置中文短句。
			let intro = readmeIntroInfoCached(packageName, this.readmeRoots());
			// 1.3.2：包根下找不到时，再按完整 moduleName 试一次（同一包的多个子路径 entry 共享同一份简介）
			if (intro === null) intro = readmeIntroInfoCached(entry.options.name, this.readmeRoots());
			if (intro?.locales !== undefined) {
				description = intro.short;
				// 展开摘要需要完整文本：description 保留 80 字短简介给紧凑列表，descriptionFull 不截断。
				descriptionFull = intro.full;
				descriptionByLocale = intro.locales.short;
				descriptionFullByLocale = intro.locales.full;
			} else if (description === void 0) {
				description = intro?.short ?? "（无简介）";
				descriptionFull = intro?.full ?? description;
			}
			// 1.3.2：仓库链接（卡片折叠菜单的「仓库跳转」用）。来自已读 package.json repository.url；只接受 http(s)，没有就 null（客户端退回 npm 包页）。
			const repositoryUrl = typeof info.repository === "string" && /^https?:\/\//i.test(info.repository) ? info.repository : null;
			const origin = spec !== void 0 ? "user" : "builtin";
			return {
				entryId: entry.id,
				configId,
				moduleName: entry.options.name,
				packageName,
				bundleName,
				description,
				descriptionFull,
				// 1.3.2：「摘要跟随界面语言」——只投影 locale meta.description 可得的语言 map；
				// 无 locale 元数据时不带这两个字段（客户端回退到旧 description/descriptionFull 语义）。
				...(descriptionByLocale === null ? {} : { descriptionByLocale, descriptionFullByLocale }),
				necessity: NECESSITY[configId] ?? "recommended",
				enabled: !entry.disabled,
				phase: fiber === void 0 ? null : FIBER_PHASE[fiber.state] ?? null,
				error: fiberErrorText(fiber, entry),
				protected: protectionReason !== null,
				protectionReason,
				archived,
				origin,
				// 1.1.0 M3：host 侧三分区判定（client 现有 sectionKeyOfEntry 的等价物，官方隐藏集已接入）
				section: sectionOfEntry(packageName, origin),
				source,
				sourceOverride,
				installedVersion: installed,
				latestVersion: latest,
				updateSource: latestEntry?.sourceName ?? null,
				// 1.3.2：仓库地址（http(s)；无则 null；客户端仅允许 http(s) 并退回 npm 包页）
				repositoryUrl,
				// 安全修复（CWE-494）：版本来自哪一层信任 —— authoritative=服务端判定的权威源
				// （内置白名单或显式升级）；fallback=权威源都没给出版本时用非权威源兜底
				// （updateDegraded=true，UI 应提示「版本来自非权威源、未经 npm 校验」）。
				// 旧缓存条目无此字段 → null/false。
				updateSourceTrust: latestEntry?.sourceTrust ?? null,
				updateDegraded: latestEntry?.degraded === true,
				// C-09：把「为什么没有版本信息」也带上（network/timeout/not-found/backoff），UI 才能说实话
				updateReason: latestEntry?.reason ?? null,
				needsUpdate,
				managed
			};
		}
		/**
		 * 简介提取的候选 node_modules 根：profile 本地 > profiles 共享 > 全局 npm > 全局 DSH 的嵌套 node_modules。
		 * 最后一项是官方内置包（如 @deepseek-ai/dsh-agent）的真实安装位置；不加入它，
		 * 内置包永远读不到自己的 locale/*.json → 英文界面仍回退到只含中文的 DESCRIPTIONS。
		 */
		readmeRoots() {
			const roots = [join(this.location.directory, "node_modules")];
			try {
				roots.push(join(resolveDshHome(), "profiles", "node_modules"));
			} catch { /* ignore */ }
			for (const root of npmGlobalRoots()) {
				roots.push(root);
				roots.push(join(root, "@deepseek-ai", "dsh", "node_modules"));
			}
			return roots;
		}
		/**
		 * 自动隔离前的保护判定（H3 修复）。
		 * 与手动开关路径（change()/quarantine()）共用同一套保护集：
		 * RESCUE_NEVER（救援必需）、ARCHIVED_IDS（架构保留）、
		 * this.protectedIds（DEFAULT_PROTECTED_IDS + UI_CRITICAL_IDS + 配置项）、
		 * project().protected（含管理器祖先链）；管理器自身永不自动禁用。
		 */
		canAutoQuarantine(entry, configId) {
			if (entry === void 0 || entry === null) return false;
			if (typeof configId !== "string" || configId === "") return false;
			if (entry.options?.group === true) return false;
			if (configId === SELF_MODULE || entry.options?.name === SELF_MODULE) return false;
			if (RESCUE_NEVER.has(configId)) return false;
			if (ARCHIVED_IDS.has(configId)) return false;
			if (UI_CRITICAL_IDS.has(configId)) return false;
			if (this.protectedIds.has(configId)) return false;
			let projected;
			try {
				projected = this.project(entry);
			} catch {
				// 投影失败（例如引擎字段缺失）时宁可不隔离，避免误伤
				return false;
			}
			return projected.protected !== true && projected.archived !== true;
		}
		async change(entry, enabled) {
			if (entry.protected) return {
				entryId: entry.entryId,
				status: "skipped",
				message: entry.protectionReason
			};
			if (entry.enabled === enabled) return {
				entryId: entry.entryId,
				status: "unchanged",
				message: null
			};
			if (this.hasAmbiguousConfigId(entry)) return {
				entryId: entry.entryId,
				status: "failed",
				message: `配置 id ${entry.configId} 在该 Loader 树中不唯一。`
			};
			try {
				await writeDesiredState(this.location, entry.configId, entry.moduleName, enabled);
			} catch (error) {
				return {
					entryId: entry.entryId,
					status: "failed",
					message: error instanceof Error ? error.message : String(error)
				};
			}
			const settled = await this.waitFor(entry.entryId, enabled);
			if (settled.settled) return {
				entryId: entry.entryId,
				status: "changed",
				message: null
			};
			return {
				entryId: entry.entryId,
				status: "restart-required",
				message: `期望状态已写入 ${PATCH_FILENAME}，但运行期未在 ${settled.waitedMs}ms 内收敛（本引擎只在启动时套用该文件），重启 ${this.location.profileName} profile 后生效。`
			};
		}
		isManagerAncestor(candidate) {
			const manager = [...this.ctx.loader.entries()].find((entry) => entry.options.name === SELF_MODULE);
			if (manager === void 0) return false;
			let ancestor = manager.parent.ctx.fiber.entry;
			while (ancestor !== void 0) {
				if (ancestor === candidate) return true;
				ancestor = ancestor.parent.ctx.fiber.entry;
			}
			return false;
		}
		hasAmbiguousConfigId(target) {
			return this.snapshot().entries.filter((entry) => entry.configId === target.configId).length > 1;
		}
		/**
		 * 条目是否已收敛到期望启停状态（H1 修复）。
		 * 只用引擎真实存在的字段：`Entry.disabled`（=options.disabled，含 `!!js` 表达式求值）
		 * 与 `Entry._initTask` / `fiber.state`（1=loading、5=unloading）。
		 * 不再读 `Entry._disposing` —— cordis-plugin-loader 1.0.5 的 Entry 没有该字段，
		 * 旧判据恒为 false，导致每次开关都等满 settleTimeoutMs 后谎报「未收敛」。
		 */
		isSettledTo(entry, enabled) {
			if (entry === void 0 || entry === null) return false;
			const actual = entry.disabled ?? false;
			if (actual !== !enabled) return false;
			if (entry._initTask !== void 0) return false;
			const state = entry.fiber?.state;
			return state === void 0 || (state !== 1 && state !== 5);
		}
		/**
		 * 等待运行期收敛；返回是否真的收敛（不再抛异常）。
		 * patch 行写入成功 ≠ 运行期收敛：0.1.7 的 dsh-app-boot 只在启动时套用 cordis.patch.yml，
		 * 没有文件监听，因此调用方必须能区分「已生效」与「已持久化、待重启」。
		 */
		async waitFor(entryId, enabled) {
			const started = Date.now();
			const deadline = started + this.settleTimeoutMs;
			while (Date.now() < deadline) {
				if (this.isSettledTo(this.ctx.loader.resolve(entryId), enabled)) return { settled: true, waitedMs: Date.now() - started };
				await new Promise((resolve) => setTimeout(resolve, 25));
			}
			return { settled: this.isSettledTo(this.ctx.loader.resolve(entryId), enabled), waitedMs: Date.now() - started };
		}
		/**
		 * C-04：按 key 去重 —— 同一 key 的并发调用共享同一个 Promise，网络只打一次；
		 * 与 mutationTail（全局 FIFO）**无关**，因此不会被排队的长任务顶成假超时。
		 */
		async dedupe(key, operation) {
			const existing = this.inflight.get(key);
			if (existing !== void 0) return existing;
			const promise = (async () => {
				try {
					return await operation();
				} finally {
					this.inflight.delete(key);
				}
			})();
			this.inflight.set(key, promise);
			return promise;
		}
		async serialize(operation) {
			const previous = this.mutationTail;
			let release;
			this.mutationTail = new Promise((resolve) => {
				release = resolve;
			});
			await previous;
			try {
				// 1.3.1：排队期间策略/指纹可能已变（向导热改 safe、别人刚装完插件）→ 真正执行前再断言一次。
				checkQueued(this.dd);
				return await operation();
			} finally {
				release();
			}
		}
		/** 操作日志（进入 host 的 web 日志，便于排查）。 */
		log(action, detail) {
			const message = `[drydock] ${action}${detail !== void 0 ? `: ${detail}` : ""}`;
			
			try {
				// 尝试使用宿主logger
				this.ctx.logger?.info(message);
			} catch (loggerError) {
				// 宿主logger失败，尝试控制台输出
				try {
					console.info(`[drydock-fallback] ${action}${detail !== void 0 ? `: ${detail}` : ""}`);
				} catch (consoleError) {
					// 控制台输出也失败，写入临时日志文件
					try {
						const logDir = tmpdir();
						const logFile = join(logDir, 'dsh-drydock.log');
						const timestamp = new Date().toISOString();
						const logEntry = `[${timestamp}] INFO ${message}\n`;
						
						// 简单的追加写入，不依赖复杂的文件系统操作
						appendFileSync(logFile, logEntry, 'utf8');
					} catch (fileError) {
						// 所有日志记录方式都失败，至少保留错误信息
						console.error(`[drydock] 所有日志记录方式均失败:`, loggerError?.message || consoleError?.message || fileError?.message);
					}
				}
			}
		}
	};
})();

/** 装饰器运行时辅助（与 Typert 协议生成的宿主一致）。 */
function __esDecorate(ctor, descriptorIn, decorators, contextIn, initializers, extraInitializers) {
	function accept(f) {
		if (f !== void 0 && typeof f !== "function") throw new Error("Function expected");
		return f;
	}
	var kind = contextIn.kind, key = kind === "getter" ? "get" : kind === "setter" ? "set" : "value";
	var target = !descriptorIn && ctor ? contextIn["static"] ? ctor : ctor.prototype : null;
	var descriptor = descriptorIn || (target ? Object.getOwnPropertyDescriptor(target, contextIn.name) : {});
	var _, done = false;
	for (var i = decorators.length - 1; i >= 0; i--) {
		var context = {};
		for (var p in contextIn) context[p] = p === "access" ? {} : contextIn[p];
		context.addInitializer = function(f) {
			if (done) throw new Error("Cannot add initializers after decoration has completed");
			extraInitializers.push(accept(f || null));
		};
		var result = (0, decorators[i])(kind === "accessor" ? {
			get: descriptor.get,
			set: descriptor.set
		} : descriptor[key], context);
		if (kind === "accessor") {
			if (result === void 0) continue;
			if (result === null || typeof result !== "object") throw new Error("Object expected");
			if (_ = accept(result.get)) descriptor.get = _;
			if (_ = accept(result.set)) descriptor.set = _;
			if (_ = accept(result.init)) initializers.unshift(_);
		} else if (_ = accept(result)) {
			if (kind === "field") initializers.unshift(_);
			else descriptor[key] = _;
		}
	}
	if (target) Object.defineProperty(target, contextIn.name, descriptor);
	done = true;
}

var __runInitializers = function(thisArg, initializers, value) {
	var useValue = arguments.length > 2;
	for (var i = 0; i < initializers.length; i++) value = useValue ? initializers[i].call(thisArg, value) : initializers[i].call(thisArg);
	return useValue ? value : void 0;
};

/* Config 必须是 zod Standard Schema（.default({})），否则 cordis loader 启动即崩。
 * 见 dev-docs/DSH插件开发指南.md §2.2。 */
export const Config = z.object({
	/** 额外受保护条目 id 列表（不会被管理器开关/隔离）。 */
	protectedEntries: z.array(z.string()).default([]),
	/** 开关状态变更后等待运行期收敛的超时（毫秒）；0.1.7 引擎不热重载 cordis.patch.yml，故收紧默认值。 */
	settleTimeoutMs: z.number().min(100).max(120000).default(2500),
	/**
	 * 下载完整性策略（CWE-494，1.0.2 起）。
	 *
	 * 默认 `deny`（fail-closed）：**拿不到可校验摘要的下载一律拒绝**，并给出可操作的中文提示。
	 * 这是安全默认值 —— 更新模块允许自定义更新源，某些自建/老仓库确实不提供 digest，
	 * 所以留了 `allow` 开关：显式开启后放行，但下载回执与界面会标注「未校验来源」。
	 *
	 * **以下两条不受此开关影响，永远拒绝**：
	 *   · 摘要不匹配（integrity / size 对不上）—— 内容已被篡改，没有任何理由放行；
	 *   · 明文 `http://`（含 https→http 重定向降级）—— 传输可被中间人替换。
	 */
	security: z.object({
		unverifiedDownloads: z.enum(["deny", "allow"]).default("deny")
	}).default({})
}).default({});

/** 仅测试用内部工具（不参与 Cordis 装配，见 tools/test-host-fixes.mjs）。 */
export const __internals = {
	quoteCmdArg,
	pnpmSpawnSpec,
	fiberErrorText,
	AUTO_QUARANTINE_STREAK,
	/** 1.1.0 M3：三分区判定的生产路径（纯函数委托 lib/bundles-official.mjs）。 */
	classifyBundle,
	sectionOfEntry,
	// 1.1.0：把「清单里有、loader 没有」的名字补成只读行（3080 与 3081 列表成员一致的唯一实现）
	mergeProfileOnlyBundles,
	/** 1.3.2：用户 bundle 顶层 insert 行的归属读取（只读、带签名缓存）及测试清缓存入口。 */
	readUserBundleOwnerRows,
	resetBundleOwnerCache: () => BUNDLE_OWNER_CACHE.clear(),
	/** 测试用：bundle 解析判定（含桌面宿主 resources 扫描；verifyProfileNow / fixProfile 的生产入口）。 */
	resolveBundleExportsPatch,
	DRYDOCK_LOCKED_CORE_PACKAGES,
	/** 已定稿的官方目录（Set 形态；source=official/fallback + reason 说明来源）。 */
	officialCatalog: OFFICIAL_CATALOG,
	officialCatalogWire: () => wireOfficialCatalog(OFFICIAL_CATALOG),
	/** 测试用：清空反向依赖图缓存（同一进程里切换多个 profile 夹具时需要）。 */
	resetDependencyCache: () => {
		DEPENDENCY_CACHE.at = 0;
		DEPENDENCY_CACHE.data = null;
	},
	/** G1 修复的可证伪入口：生产解析器（按当前 Node 能力选官方/回退）+ 注入式工厂 + 回退本体。 */
	packageJsonResolver: PACKAGE_JSON_RESOLVER,
	makePackageJsonResolver,
	findPackageJSONFallback,
	findPackageJsonPath,
	/** 测试用：清空包信息缓存（让 packageInfoOf 真正再解析一次，用于统计走了哪条路径）。 */
	resetPackageCache: () => PACKAGE_CACHE.clear(),
	/**
	 * P-02 的可证伪入口：简介结果级缓存的调用/命中计数与重置。
	 * `calls` 增长 = 真的走了 readmeIntro（= 真的做了 existsSync/statSync 探测）；
	 * `hits` 增长 = 被缓存短路（零探测）。
	 */
	readmeIntroStats: () => ({ ...README_INTRO_STATS, entries: README_INTRO_CACHE.size, ttlMs: README_INTRO_TTL_MS }),
	resetReadmeIntroCache: () => {
		clearReadmeIntroCache();
		README_INTRO_STATS.calls = 0;
		README_INTRO_STATS.hits = 0;
	},
	/** 测试用：直接驱动生产路径的包信息解析（统计 official/fallback 计数）。 */
	packageInfoOf,
	/**
	 * 弱网四连（C-02/03/04/09）的可证伪测试入口：不依赖真实外网 ——
	 * 配合本地 HTTP 桩 / 注入式 fake fetch（替换 globalThis.fetch）即可复现全部场景。
	 */
	network: {
		fetchLatestVersion,
		fetchLatestAcross,
		refreshLatest,
		REASON,
		VERSION_TTL_MS,
		NEGATIVE_TTL_MS,
		BACKOFF_BASE_MS,
		REFRESH_BUDGET_DEFAULT_MS,
		getRefreshBudgetMs: () => refreshBudgetMs,
		/** 测试用：把总预算改小以在毫秒级验证「到点中止」（生产默认 90s）。 */
		setRefreshBudgetMs: (ms) => { refreshBudgetMs = Number.isFinite(ms) && ms > 0 ? Number(ms) : REFRESH_BUDGET_DEFAULT_MS; },
		resetRefreshBudgetMs: () => { refreshBudgetMs = REFRESH_BUDGET_DEFAULT_MS; },
		/** 只读快照：断言「网络失败没有污染负缓存」用。 */
		cacheSnapshot: () => ({
			version: [...VERSION_CACHE.entries()].map(([key, value]) => ({ key, latest: value.latest, at: value.at })),
			failures: [...VERSION_FAILURE_CACHE.entries()].map(([key, value]) => ({ key, reason: value.reason, at: value.at })),
			backoff: [...SOURCE_BACKOFF.entries()].map(([key, value]) => ({ key, streak: value.streak, until: value.until })),
			cooldown: [...SOURCE_COOLDOWN.entries()].map(([key, until]) => ({ key, until }))
		}),
		/** 测试用：清空全部网络缓存/退避，保证场景之间互不污染。 */
		resetNetworkState: () => {
			VERSION_CACHE.clear();
			VERSION_FAILURE_CACHE.clear();
			LATEST_CACHE.clear();
			SOURCE_BACKOFF.clear();
			SOURCE_COOLDOWN.clear();
		},
		/** 测试用（1.1.6 市场搜索）：纯函数导出，便于直接断言归一化/打分/同义词。 */
		marketSearchText,
		marketFieldRelevance,
		marketRelevance,
		marketSynonymSet,
		rankMarketResults	}
};

export { PluginManagerPro, PluginManagerPro as default };
