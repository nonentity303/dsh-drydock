/**
 * 客户端侧的 Typert Remote 线格式描述符（**不依赖 zod**）。
 *
 * 背景（W3 / 1.2.4）：客户端 `ctx.remote.$mount()` 只需要 descriptor 的
 * `id / service / namespace / method / invocation / parameters[].{name,wire,source,codec.mode} / result.mode`
 * ——`requireStrictCodec` 只检查 `codec.mode === "strict"`，从不调用 `codec.create()`，
 * `descriptor.result.decode` 未提供时也不做结果解码。此前客户端动态 import `../lib/remote.js`
 * 会把整份 zod（含 schema 构建）打进 bundle，约占 minify 后 ~326 KB / gzip ~89 KB。
 *
 * 因此把「线格式」（方法名、参数 wire 名与顺序、typeSymbol）抽到本模块：客户端只 import 这里；
 * 宿主侧校验仍由 `lib/remote.js` 的 `TYPERT`（带 zod `schema`/`create`）完成，wire 格式与 RPC 名称不变。
 *
 * 防漂移：`test/test-bundle.mjs` 断言本文件的描述符与 `lib/remote.js` 的 zod 描述符逐项一致
 * （method / id / service / namespace / invocation / parameter wire 名与顺序 / result typeSymbol）。
 */

/**
 * 0.2.2 行宿主的 `dsh-typert-registry`（client.browser.js 的 `validateCodec`）在
 * `ctx.remote.$mount()` → `typert.remotes.register()` 时会断言每个 strict codec 都有 `create()`
 * 工厂（只检查 `typeof codec.create === "function"`，客户端从不对其返回值做校验）。
 * 若缺这个函数，$mount 直接抛
 *   `typert: dsh-drydock#pluginManagerPro/<method> result strict codec has no create() factory`
 * 整个 apply 中断 → 侧边栏「插件管理」入口与 main/plugins 面板都不会注册（真机 bug：
 * 3080 上 1.2.4 管理器页面消失）。
 * create() 必须保持零依赖（不能把 zod 拉回客户端），返回一个轻量透传 schema 即可。
 */
const strict = (typeSymbol) => ({
	mode: "strict",
	typeSymbol,
	create: () => ({
		parse: (value) => value,
		safeParse: (value) => ({ success: true, data: value })
	})
});

const parameter = (name) => ({
	name,
	wire: name,
	source: "json",
	codec: strict(`dsh-drydock/types#${name}`)
});

const descriptor = (method, parameters, resultType) => ({
	id: `dsh-drydock#pluginManagerPro/${method}`,
	service: "pluginManagerPro",
	namespace: "pluginManagerPro",
	method,
	invocation: { kind: "direct" },
	parameters: parameters.map(parameter),
	result: strict(`dsh-drydock/types#${resultType}`)
});

const SNAPSHOT = "PluginManagerSnapshot";
const MUTATION = "PluginManagerMutationReceipt";

const descriptors = [
	descriptor("policyStatus", [], "DrydockPolicy"),
	descriptor("list", [], SNAPSHOT),
	descriptor("refresh", [], SNAPSHOT),
	descriptor("getSources", [], SNAPSHOT),
	descriptor("setSources", ["sources", "options"], SNAPSHOT),
	descriptor("setEnabled", ["entryId", "enabled"], MUTATION),
	descriptor("resetToggles", [], SNAPSHOT),
	descriptor("update", ["packageNames"], MUTATION),
	// —— 救援 / 事务化卸载 ——
	descriptor("diagnose", [], "PluginManagerDiagnoseResult"),
	descriptor("quarantine", ["entryIds"], "PluginManagerQuarantineReceipt"),
	descriptor("repairHarness", [], "PluginManagerRepairResult"),
	descriptor("restartHarness", [], "PluginManagerRestartResult"),
	descriptor("uninstallPackages", ["packageNames", "options"], "PluginManagerUninstallReceipt"),
	descriptor("uninstallPreview", ["packageNames"], "PluginManagerUninstallPreviewResult"),
	// —— 1.3.2-rc.2（A）：桌面包安装委托（官方 pluginManager.inspect / installBundle / cancelInstall）——
	descriptor("inspectInstall", ["spec"], "PluginManagerInstallInspect"),
	descriptor("installBundle", ["spec", "options"], "PluginManagerInstallResult"),
	descriptor("cancelInstall", ["requestId"], "PluginManagerInstallCancel"),
	// —— 操作历史 / 撤销 ——
	descriptor("operationHistory", [], "PluginManagerHistoryResult"),
	descriptor("undoOperation", ["id"], "PluginManagerUndoResult"),
	// —— 来源人工修正 / 场景方案 ——
	descriptor("setSourceOverride", ["packageName", "source"], SNAPSHOT),
	descriptor("scenarioList", [], "PluginManagerScenarioListResult"),
	descriptor("scenarioSave", ["name"], "PluginManagerScenarioListResult"),
	descriptor("scenarioUpdate", ["id"], "PluginManagerScenarioListResult"),
	descriptor("scenarioDelete", ["id"], "PluginManagerScenarioListResult"),
	descriptor("scenarioApply", ["id", "dryRun"], "PluginManagerScenarioApplyResult"),
	descriptor("getRescueConfig", [], "PluginManagerRescueConfig"),
	descriptor("setRescueConfig", ["config"], SNAPSHOT),
	// 1.1.7：更新前预演策略（single / combined / full）
	descriptor("getUpdateConfig", [], "PluginManagerUpdateConfig"),
	descriptor("setUpdateConfig", ["config"], "PluginManagerUpdateConfig"),
	// —— 下载目录与启动前自检 ——
	descriptor("getDownloadConfig", [], "PluginManagerDownloadConfig"),
	descriptor("checkDownloads", [], "PluginManagerCheckDownloadsResult"),
	descriptor("resolveDownloadUrl", ["packageName"], "PluginManagerDownloadUrlResult"),
	descriptor("verifyProfile", [], "PluginManagerVerifyResult"),
	descriptor("fixProfile", [], "PluginManagerFixResult"),
	descriptor("updateBrowser", ["packageNames"], "PluginManagerBrowserReceipt"),
	descriptor("marketSearch", ["query", "options"], "PluginManagerMarketSearchResult"),
	descriptor("marketInstall", ["target", "dryRun"], "PluginManagerMarketInstallResult"),
	// —— 1.2.4（W14）：市场安装预演 ——
	descriptor("marketRehearse", ["target"], "PluginManagerMarketRehearseResult"),
	descriptor("marketRehearseStatus", ["key"], "PluginManagerMarketRehearseResult"),
	descriptor("marketCommitInstall", ["key"], "PluginManagerMarketInstallResult"),
	// —— 管理器自身的更新（权威源校验 → 暂存 → 现在/稍后）——
	descriptor("selfUpdateStatus", [], "PluginManagerSelfUpdateStatus"),
	descriptor("selfUpdatePrepare", [], "PluginManagerSelfUpdateStatus"),
	descriptor("selfUpdateDecide", ["decision"], "PluginManagerSelfUpdateStatus"),
	// —— 官方内置清单（1.1.5：宿主缓存快读 + 写代理；写成功后宿主缓存自动失效）——
	descriptor("officialBundles", [], "PluginManagerOfficialBundles"),
	descriptor("officialBundlesRefresh", [], "PluginManagerOfficialBundles"),
	descriptor("officialSetBundleEnabled", ["name", "enabled"], "PluginManagerOfficialMutation"),
	descriptor("officialSetVersionExemption", ["packageVersion", "runtimeVersion"], "PluginManagerOfficialMutation"),
	// —— 自更新预演（1.1.5：隔离装一遍 + 起一遍，不动正在跑的引擎）——
	descriptor("selfUpdateTest", [], "PluginManagerSelfUpdateTest"),
	descriptor("selfUpdateTestStatus", [], "PluginManagerSelfUpdateTest"),
	// —— 1.1.6：用户 mod 隔离预演（item 1；packageName 为数组 = 组合预演）与更新进度轮询（item 2）——
	// —— 1.1.7：options.mode="full" 时走全环境预演（整份 profile 依赖集）——
	descriptor("modShadowTest", ["packageName", "options"], "PluginManagerShadowTest"),
	descriptor("modShadowTestStatus", ["packageName"], "PluginManagerShadowTest"),
	// —— 1.3.2：卸载预演（启动 + 状态查询；与 modShadowTest 同形的 shadowTestResult）——
	descriptor("modUninstallRehearse", ["packageName", "options"], "PluginManagerShadowTest"),
	descriptor("modUninstallRehearseStatus", ["packageName"], "PluginManagerShadowTest"),
	descriptor("updateProgress", [], "PluginManagerUpdateProgress"),
	// —— 1.3.1-rc.2：实时 Agent 会话门禁 ——
	descriptor("agentSessionStatus", [], "PluginManagerAgentSessionStatus"),
	descriptor("interruptAgentSessions", [], "PluginManagerAgentInterruptResult")
];

const TYPERT_REMOTE = {
	package: "dsh-drydock",
	descriptors
};

export { TYPERT_REMOTE };
export default TYPERT_REMOTE;
