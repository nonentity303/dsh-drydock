import { z } from "zod";

/**
 * Typert wire contract for the local plugin manager v0.2.
 * Sources + per-source version checks + pnpm-driven updates.
 */
const phase = z.union([
	z.literal(null),
	z.literal("pending"),
	z.literal("loading"),
	z.literal("active"),
	z.literal("failed"),
	z.literal("unloading")
]);

const necessity = z.union([
	z.literal("core"),
	z.literal("recommended"),
	z.literal("optional")
]);

const entry = z.object({
	entryId: z.string(),
	configId: z.string(),
	moduleName: z.string(),
	packageName: z.string(),
	/** 功能简介（简体中文）。 */
	description: z.string(),
	/** 必要程度：core=必须(红) / recommended=推荐(黄) / optional=可选(绿)。 */
	necessity,
	enabled: z.boolean(),
	phase,
	/** 运行期错误（phase=failed 时非空）。 */
	error: z.string().nullable(),
	protected: z.boolean(),
	protectionReason: z.string().nullable(),
	/** 架构保留（web 层刻意禁用、由其它层提供）：禁止开关。 */
	archived: z.boolean(),
	/** 来源：builtin=架构自带（随 dsh 提供）；user=用户/agent 通过 dsh plugin add / 市场安装。 */
	origin: z.union([
		z.literal("builtin"),
		z.literal("user")
	]),
	/** 来源标签（人工修正优先）：builtin=随 dsh 提供 / local=本地包 / github=仓库声明 GitHub / npm=默认 registry。 */
	source: z.union([
		z.literal("builtin"),
		z.literal("local"),
		z.literal("github"),
		z.literal("npm")
	]),
	/** 用户手动覆盖的来源标签（无则 null，显示为自动判定）。 */
	sourceOverride: z.union([
		z.literal("builtin"),
		z.literal("local"),
		z.literal("github"),
		z.literal("npm")
	]).nullable(),
	installedVersion: z.string().nullable(),
	/** 所有启用的更新源中可得的最高版本。 */
	latestVersion: z.string().nullable(),
	/** 提供最高版本的源名（无则 null）。 */
	updateSource: z.string().nullable(),
	/** true=可更新；false=已最新；null=无法确认（无启用源/非 npm 包/离线）。 */
	needsUpdate: z.boolean().nullable(),
	/** 是否可由本管理器直接更新（profile 依赖且非 file:/link: 本地包）。 */
	managed: z.boolean()
}).readonly();

const source = z.object({
	name: z.string(),
	url: z.string(),
	enabled: z.boolean(),
	official: z.boolean(),
	/** registry=npm 兼容源；github=GitHub Releases；dshfind=已移除（仅保留字面量以兼容旧客户端提交，宿主会丢弃）。 */
	type: z.union([
		z.literal("registry"),
		z.literal("github"),
		z.literal("dshfind")
	])
}).readonly();

// 1.3.1：策略/能力视图（policyStatus 的返回，也随 snapshot.policy 下发；旧客户端可忽略）。
const policyView = z.object({
	form:z.string(), adapter:z.string(), mode:z.string(), code:z.string(), reason:z.string(),
	values:z.record(z.string(), z.union([z.string(),z.number()])), source:z.record(z.string(),z.string()),
	issues:z.array(z.object({line:z.number(),level:z.string(),code:z.string(),source:z.string()})),
	capabilities:z.record(z.string(),z.object({allow:z.boolean(),code:z.string(),reason:z.string()})),
	probe:z.object({phase:z.string(),full:z.boolean(),fastMs:z.number(),fingerprint:z.string(),version:z.string()})
});

const snapshot = z.object({
	/** 1.3.1：当前策略能力（旧宿主没有该字段；客户端按缺省/旧行为处理）。 */
	policy: policyView.optional(),
	profileName: z.string(),
	/** 宿主形态（1.2.3-desktop.1 新增；旧宿主不返回该字段，客户端按页面协议/网页版行为处理）。 */
	hostForm: z.union([
		z.literal("web"),
		z.literal("desktop"),
		z.literal("unknown")
	]).optional(),
	entries: z.array(entry).readonly(),
	sources: z.array(source).readonly()
}).readonly();

const mutationItem = z.object({
	entryId: z.string(),
	status: z.union([
		z.literal("changed"),
		z.literal("restart-required"),
		z.literal("unchanged"),
		z.literal("skipped"),
		z.literal("failed")
	]),
	message: z.string().nullable()
}).readonly();

const receipt = z.object({
	enabled: z.boolean(),
	items: z.array(mutationItem).readonly(),
	snapshot
}).readonly();

const updateItem = z.object({
	packageName: z.string(),
	status: z.union([
		z.literal("updated"),
		z.literal("failed"),
		z.literal("up-to-date"),
		z.literal("not-managed")
	]),
	message: z.string().nullable(),
	installedVersion: z.string().nullable(),
	latestVersion: z.string().nullable()
}).readonly();

const updateReceipt = z.object({
	items: z.array(updateItem).readonly(),
	snapshot
}).readonly();

/** 诊断问题条目（加载失败/运行期错误）。 */
const diagnoseIssue = z.object({
	entryId: z.string(),
	configId: z.string(),
	moduleName: z.string(),
	phase: z.string().nullable(),
	error: z.string().nullable(),
	/** 建议动作：disable（禁用） / uninstall（卸载） / none。 */
	suggestion: z.union([
		z.literal("disable"),
		z.literal("uninstall"),
		z.literal("none")
	]),
	/** 是否允许卸载（profile 依赖且非本地包）。 */
	canUninstall: z.boolean()
}).readonly();

const diagnoseResult = z.object({
	issues: z.array(diagnoseIssue).readonly(),
	snapshot
}).readonly();

const quarantineItem = z.object({
	entryId: z.string(),
	status: z.union([
		z.literal("disabled"),
		z.literal("failed"),
		z.literal("skipped")
	]),
	message: z.string().nullable()
}).readonly();

const quarantineReceipt = z.object({
	items: z.array(quarantineItem).readonly(),
	snapshot
}).readonly();

const repairAction = z.object({
	action: z.string(),
	detail: z.string()
}).readonly();

const repairResult = z.object({
	actions: z.array(repairAction).readonly(),
	restartCommand: z.string(),
	snapshot
}).readonly();

const restartResult = z.object({
	accepted: z.boolean(),
	message: z.string(),
	/** 1.3.2-rc.2（C）：桌面形态只给手动重启指引（true），drydock 不会结束或拉起 Electron。可选以兼容旧宿主。 */
	manual: z.boolean().optional()
}).readonly();

/** L9：卸载管理器自身前的开机自启清理结果（调用包内 `bin/open-boot.mjs --uninstall`）。 */
const autostartCleanupResult = z.object({
	/** cleaned=exit 0 完成 / skipped=包内无该命令（旧版本）/ failed=非 0 退出 / timeout=超时被终止。 */
	status: z.union([
		z.literal("cleaned"),
		z.literal("skipped"),
		z.literal("failed"),
		z.literal("timeout")
	]),
	/** 子进程退出码（skipped/timeout 时为 null）。 */
	exitCode: z.number().nullable(),
	message: z.string(),
	/** 实际执行的命令行（skipped 时为 null）。 */
	command: z.string().nullable()
}).readonly();

const uninstallItem = z.object({
	packageName: z.string(),
	status: z.union([
		z.literal("removed"),
		z.literal("rolled-back"),
		z.literal("failed"),
		z.literal("not-managed"),
		// 1.3.2：未通过隔离卸载预演（客户端据此在确认前就禁用；直接调 RPC 也会得到这个状态，不动 profile）。
		z.literal("rehearsal-required")
	]),
	message: z.string().nullable(),
	/** 1.3.2：机器可读的拒绝码（当前只有 rehearsal-required；旧结果无此字段）。 */
	code: z.string().nullable().optional(),
	/** 本事务实际移除的包名（级联时多于目标包）。 */
	affectedEntries: z.array(z.string()).readonly(),
	/** 清理的管理器开关行数。 */
	removedPatchRows: z.number(),
	/** 级联卸载的依赖包。 */
	dependentPackages: z.array(z.string()).readonly(),
	/** 卸载后启动前自检结果（null=未执行）。 */
	verifyOk: z.boolean().nullable(),
	/** 删除失败的残留目录（下次启动自动重试）。 */
	residuals: z.array(z.string()).readonly(),
	/** package.json 备份路径（撤销用）。 */
	backupPath: z.string().nullable(),
	/** 本次事务是否包含管理器自身（L9：移除前会先清理开机自启）。 */
	isSelf: z.boolean(),
	/** L9：开机自启清理结果（不含管理器自身时为 null）。 */
	autostartCleanup: autostartCleanupResult.nullable()
}).readonly();

const uninstallReceipt = z.object({
	items: z.array(uninstallItem).readonly(),
	snapshot
}).readonly();

/** 卸载影响预览（建议二：变更预览 —— 展示影响范围，用户确认后才执行）。 */
const uninstallAffectedEntry = z.object({
	configId: z.string(),
	moduleName: z.string(),
	enabled: z.boolean()
}).readonly();

const uninstallDependent = z.object({
	packageName: z.string(),
	/** dependencies / peerDependencies / optionalDependencies。 */
	type: z.string(),
	spec: z.string()
}).readonly();

/**
 * P1-4 卸载前体检条目（全部只读，不改动 profile 任何文件）。
 * severity 分级：high=高风险（依赖断裂）/ warning=提示（patch 残留、唯一 service） / info=信息（重复 service·端口）。
 */
const uninstallCheck = z.object({
	/** dependency-break / patch-residue / duplicate-service / duplicate-port / unique-service / unique-port / self-uninstall。 */
	id: z.string(),
	severity: z.union([
		z.literal("info"),
		z.literal("warning"),
		z.literal("high")
	]),
	/** 一行摘要（如「dsh-free-search 依赖 dsh-foo」）。 */
	title: z.string(),
	/** 细节与降级/升级理由。 */
	detail: z.string()
}).readonly();

/** P1-4 体检结论：safe=安全 / caution=需注意 / risky=有风险。 */
const uninstallVerdict = z.union([
	z.literal("safe"),
	z.literal("caution"),
	z.literal("risky")
]);

/** L9：开机自启清理结果（schema 定义见上方 `autostartCleanupResult`，此处仅用于预览/收据引用）。 */
const uninstallPreviewItem = z.object({
	packageName: z.string(),
	spec: z.string().nullable(),
	/** 是否在 dsh.profile.bundles 中（会移除 bundle 声明）。 */
	inBundles: z.boolean(),
	/** 将清理的管理器开关行数。 */
	patchRows: z.number(),
	/** 将随之消失的 loader 条目。 */
	affectedEntries: z.array(uninstallAffectedEntry).readonly(),
	/** 依赖该包的已安装包（卸载会造成依赖断裂）。 */
	dependents: z.array(uninstallDependent).readonly(),
	/** 是否管理器自身（卸载前会先清理开机自启，见 autostartCleanup）。 */
	isSelf: z.boolean(),
	/** P1-4 三类体检条目（依赖断裂 / patch 残留 / 重复 service·端口）。 */
	checks: z.array(uninstallCheck).readonly(),
	/** 体检结论（safe/caution/risky）。 */
	verdict: uninstallVerdict,
	/** 一句理由（结论行的副标题）。 */
	verdictReason: z.string(),
	canUninstall: z.boolean()
}).readonly();

const uninstallPreviewResult = z.object({
	packages: z.array(uninstallPreviewItem).readonly()
}).readonly();

/** 更新源保存选项：非内置权威源需要 explicit confirm（1.0.2 审查 S3「3080 RPC 二次确认」）。 */
const sourcesOptions = z.object({
	confirm: z.boolean().default(false)
}).readonly();
const uninstallOptions = z.object({
	cascade: z.boolean().default(false)
}).readonly();

/** 操作历史（建议二：最近 N 次操作 + 一键撤销）。 */
const historyChange = z.object({
	configId: z.string(),
	moduleName: z.string(),
	enabled: z.boolean()
}).readonly();

const historyUndo = z.object({
	type: z.union([
		z.literal("restore-files"),
		z.literal("patch-state")
	]),
	manifest: z.string().nullable(),
	patch: z.string().nullable(),
	packageName: z.string().nullable(),
	spec: z.string().nullable(),
	changes: z.array(historyChange).readonly()
}).readonly();

const historyItem = z.object({
	id: z.string(),
	at: z.string(),
	action: z.string(),
	label: z.string(),
	detail: z.string().nullable(),
	result: z.union([
		z.literal("ok"),
		z.literal("failed")
	]),
	undone: z.boolean(),
	undo: historyUndo.nullable()
}).readonly();

const historyResult = z.object({
	operations: z.array(historyItem).readonly()
}).readonly();

const undoResult = z.object({
	ok: z.boolean(),
	message: z.string(),
	snapshot
}).readonly();

/** 场景方案（建议五：保存/应用插件组合，一键切换）。 */
const scenario = z.object({
	id: z.string(),
	name: z.string(),
	createdAt: z.string(),
	updatedAt: z.string(),
	/** configId -> 期望启用状态。 */
	states: z.record(z.string(), z.boolean()),
	/** 启停计数（服务端投影）。 */
	counts: z.object({
		enabled: z.number(),
		disabled: z.number()
	})
}).readonly();

const scenarioListResult = z.object({
	scenarios: z.array(scenario).readonly()
}).readonly();

/** 场景切换逐条结果（dryRun 时 status=null，只表示"将会变更"）。 */
const scenarioDiff = z.object({
	configId: z.string(),
	moduleName: z.string(),
	/** 场景目标状态。 */
	enabled: z.boolean(),
	/** 当前运行状态。 */
	current: z.boolean(),
	// changed=true 时表示与该场景不一致（会被切换/已切换）
	changed: z.boolean(),
	protected: z.boolean(),
	/** 保护原因（protected=true 时非空）/失败原因/跳过原因。 */
	reason: z.string().nullable(),
	status: z.union([
		z.literal("none"),
		z.literal("changed"),
		z.literal("skipped"),
		z.literal("failed")
	]).nullable()
}).readonly();

const scenarioApplyResult = z.object({
	items: z.array(scenarioDiff).readonly(),
	scenarios: z.array(scenario).readonly(),
	snapshot
}).readonly();

const rescueConfig = z.object({
	autoQuarantine: z.boolean()
}).readonly();

/** 下载目录配置。 */
const downloadConfig = z.object({
	dir: z.string()
}).readonly();

/** 下载目录拾取结果。 */
const checkDownloadsItem = z.object({
	name: z.string(),
	message: z.string().nullable()
}).readonly();

const checkDownloadsResult = z.object({
	installed: z.array(z.string()).readonly(),
	failed: z.array(checkDownloadsItem).readonly(),
	message: z.string().nullable()
}).readonly();

/** 手动下载链接解析结果。 */
const downloadUrlResult = z.object({
	url: z.string().nullable(),
	message: z.string().nullable(),
	sourceName: z.string().nullable(),
	installedVersion: z.string().nullable(),
	latestVersion: z.string().nullable()
}).readonly();

/** 浏览器下载模式条目（管理器触发浏览器下载，落盘后自动拾取安装）。 */
const browserItem = z.object({
	packageName: z.string(),
	status: z.union([
		z.literal("need-download"),
		z.literal("up-to-date"),
		z.literal("not-managed"),
		z.literal("failed")
	]),
	url: z.string().nullable(),
	sourceName: z.string().nullable(),
	installedVersion: z.string().nullable(),
	latestVersion: z.string().nullable(),
	message: z.string().nullable()
}).readonly();

const browserReceipt = z.object({
	items: z.array(browserItem).readonly(),
	snapshot
}).readonly();

/** 启动前自检（bundles/patch 可解析性）。 */
const profileIssue = z.object({
	kind: z.string(),
	name: z.string(),
	reason: z.string()
}).readonly();

const verifyResult = z.object({
	ok: z.boolean(),
	issues: z.array(profileIssue).readonly()
}).readonly();

const fixResult = z.object({
	ok: z.boolean(),
	actions: z.array(repairAction).readonly(),
	message: z.string().nullable()
}).readonly();

/** 市场安装目标（客户端从目录条目选取，host 侧再做白名单/校验）。 */
const marketTarget = z.object({
	/** 条目名（目录中的展示名）。 */
	name: z.string(),
	/** npm 包名（目录条目声明时可用，优先走 registry 安装）。 */
	npm: z.string().nullable(),
	/** 仓库主页（github.com/owner/repo）。 */
	url: z.string(),
	/** 1.2.4（W14）：可选精确版本（不传则由宿主解析 registry latest 并钉死）。 */
	version: z.string().nullable().optional()
}).readonly();

/**
 * 市场搜索结果条目（1.1.6 起：来源是 npm registry 搜索或 GitHub topic 兜底，
 * 不再有「精选目录」概念）。
 */
const marketSearchItem = z.object({
	/** 展示名（npm 包名；GitHub 兜底时是 owner/repo）。 */
	name: z.string(),
	/** 命中来源的版本（npm 有；GitHub 兜底为 null）。 */
	version: z.string().nullable(),
	/** npm 包名（可直装）；GitHub 兜底为 null。 */
	npm: z.string().nullable(),
	/** 仓库主页（有则给，客户端出「仓库」链接）。 */
	repository: z.string().nullable(),
	homepage: z.string().nullable(),
	publisher: z.string().nullable(),
	/** 最后更新时间 YYYY-MM-DD。 */
	updatedAt: z.string().nullable(),
	/** 单语描述（npm 上通常只有英文）；GitHub 兜底时 description 也可能为 null。 */
	description: z.string().nullable(),
	keywords: z.array(z.string()).readonly(),
	/** GitHub 兜底的 star 数；npm 搜索为 null。 */
	stars: z.number().nullable()
}).readonly();

/** 市场搜索的翻页参数。 */
const marketSearchOptions = z.object({
	/** 每页条数（默认 20，上限 50）。 */
	size: z.number().optional(),
	/** 偏移（「加载更多」时传已加载条数）。 */
	from: z.number().optional()
}).readonly();

const marketSearchResult = z.object({
	/** 原样回显的查询词。 */
	query: z.string(),
	/** idle（空查询）/ npm-search / github-fallback。 */
	source: z.string(),
	items: z.array(marketSearchItem).readonly(),
	/** 结果够一页（客户端出「加载更多」）。 */
	hasMore: z.boolean(),
	/** 降级/失败原因（人话，如「npm 搜索不可用（…），已改用 GitHub 搜索兜底」）。 */
	notice: z.string().nullable()
}).readonly();

/** 市场一键安装结果。 */
const marketInstallResult = z.object({
	status: z.union([
		z.literal("installed"),
		z.literal("dry-run"),
		z.literal("failed"),
		z.literal("already-installed")
	]),
	packageName: z.string().nullable(),
	url: z.string().nullable(),
	/** 安装方式：npm=registry 直装 / github=GitHub 下载 / null=未到达安装阶段。 */
	method: z.string().nullable(),
	message: z.string().nullable(),
	/** 1.2.4（W14）：失败原因分类（旧宿主无此字段，故可选）。 */
	code: z.string().nullable().optional()
}).readonly();

/**
 * 1.3.2-rc.2（A）：桌面包安装委托（官方 pluginManager.inspect / installBundle / cancelInstall）。
 * 入参对象：白名单字段由 host 转交官方服务；全部可选且可空（客户端传 {} 或只带部分字段）。
 */
const installOptions = z.object({
	requestId: z.string().max(128).nullable().optional(),
	approvedBuilds: z.array(z.string().max(512)).max(64).nullable().optional(),
	registry: z.string().max(2048).nullable().optional(),
	saveExact: z.boolean().nullable().optional(),
	enabled: z.boolean().nullable().optional()
}).optional();

/** 安装源检查结果（只读、不写 profile）。 */
const installInspectResult = z.object({
	ok: z.boolean(),
	status: z.union([z.literal("accepted"), z.literal("refused"), z.literal("error")]),
	spec: z.string(),
	kind: z.string().nullable(),
	name: z.string().nullable(),
	version: z.string().nullable(),
	description: z.string().nullable(),
	bundle: z.boolean().nullable(),
	problem: z.string().nullable(),
	reason: z.string().nullable(),
	message: z.string()
}).readonly();

/** 安装结果（官方 ChangeResult 的翻译；pendingBuilds 非空时需要用户在界面确认构建脚本后重试）。 */
const installResult = z.object({
	ok: z.boolean(),
	status: z.union([z.literal("installed"), z.literal("restart-required"), z.literal("failed"), z.literal("cancelled")]),
	code: z.string().nullable(),
	message: z.string(),
	packageName: z.string().nullable(),
	version: z.string().nullable(),
	pendingBuilds: z.array(z.string()).readonly()
}).readonly();

/** 取消安装的结果。 */
const installCancelResult = z.object({
	ok: z.boolean(),
	status: z.union([z.literal("cancelled"), z.literal("too-late"), z.literal("not-running"), z.literal("failed")]),
	message: z.string()
}).readonly();

/**
 * 管理器自身的更新状态（1.1.0）。
 * 逻辑全在 `bin/drydock-update.mjs`（权威源校验 / 暂存 / 现在-稍后 / worker），host 只做转发，
 * 这样"执行入口"永远只有一处，UI 与 CLI 不会各跑一套安装逻辑。
 */
const selfUpdatePending = z.object({
	targetVersion: z.string(),
	currentVersion: z.string(),
	channel: z.string(),
	phase: z.string(),
	/** null=还没决定 / now / later */
	decision: z.string().nullable(),
	stagedFile: z.string().nullable(),
	/** registry=权威源 / local-file=人显式指定的本地 tgz */
	source: z.string().nullable(),
	fetchedAt: z.string().nullable()
}).readonly();

/**
 * 1.2.0（B2）：自更新回执（`<DSH_HOME>/.drydock/self-update/receipts/<id>.json` 的形状）。
 *
 * 可选字段建模都放成 nullable：宿主越老、字段越少，客户端也不会因为「少一个键」而整块状态读不出来。
 * 宿主侧由 `lib/self-update.mjs` 的 `readLatestReceipt()` 读出后原样返回（脱敏已在写盘时做过）。
 */
const selfUpdateReceipt = z.object({
	schema: z.string(),
	id: z.string(),
	from: z.string().nullable(),
	to: z.string().nullable(),
	channel: z.string().nullable(),
	form: z.string().nullable(),
	startedAt: z.string().nullable(),
	finishedAt: z.string().nullable(),
	/** 正式引擎停机时长（毫秒） */
	downtimeMs: z.number().nullable(),
	activeTurn: z.object({
		state: z.string(),
		reason: z.string().nullable()
	}).nullable(),
	/** 非 null 表示显式绕过：active-turn / turn-unknown */
	bypass: z.string().nullable(),
	shadow: z.object({
		ok: z.boolean().nullable(),
		ms: z.number().nullable(),
		port: z.number().nullable(),
		/** removed / kept / leftover / skipped */
		cleanup: z.string().nullable()
	}).nullable(),
	steps: z.array(z.object({
		name: z.string(),
		ok: z.boolean(),
		at: z.string().nullable()
	})).max(60).readonly(),
	rollback: z.object({
		applied: z.boolean(),
		to: z.string().nullable(),
		ok: z.boolean().nullable()
	}).nullable(),
	evidence: z.object({
		file: z.string().nullable(),
		verdict: z.string().nullable()
	}).nullable(),
	exitCode: z.number().nullable()
}).readonly();

const selfUpdateStatusResult = z.object({
	ok: z.boolean(),
	message: z.string(),
	currentVersion: z.string(),
	channel: z.string(),
	form: z.string(),
	/** 本形态能否自己装（桌面形态=false：profile 由官方应用独占） */
	canApply: z.boolean(),
	pending: selfUpdatePending.nullable(),
	/** 「现在 / 稍后」提示文本（与 CLI 同一段文案） */
	prompt: z.string(),
	/**
	 * 1.2.0（B2）：最近一次升级回执。**可选**（旧宿主不返回 / 从没升级过 → 缺省或 null），
	 * 客户端必须容忍 `undefined`（旧客户端也不受影响：只多一个可选键）。
	 */
	receipt: selfUpdateReceipt.nullable().optional()
}).readonly();

/**
 * 1.1.5：官方内置清单（宿主缓存投影）。
 *
 * 字段由引擎的 `listBundles()` 决定（name / version / optional / enabled / availability / rows / meta …），
 * 宿主侧只透传不裁剪，所以这里只约束「对象数组」——逐字段建模会把引擎的任意小改动变成校验失败，
 * 而这块数据的语义本来就不属于 drydock。
 */
const officialBundle = z.record(z.string(), z.unknown());
const officialBundlesResult = z.object({
	ok: z.boolean(),
	/** false = 这台宿主没有可用的官方插件服务（客户端应回落到 official remote 或直接提示不支持）。 */
	available: z.boolean(),
	bundles: z.array(officialBundle).max(5000).readonly(),
	exemptions: z.record(z.string(), z.unknown()),
	/** 缓存写入时间（ISO 字符串；无缓存时 null）。 */
	cachedAt: z.string().nullable(),
	ageMs: z.number().nullable(),
	/** true = 返回的是过期缓存，宿主已在后台刷新。 */
	stale: z.boolean(),
	fromCache: z.boolean(),
	/** true = 有缓存但刷新失败（UI 应显示旧数据 + 原因）。 */
	degraded: z.boolean(),
	reason: z.string().nullable(),
	/** 本次读取耗时（毫秒，缓存命中时是微秒级）。 */
	ms: z.number(),
	/** 累计真实调用引擎服务的次数（缓存命中不增长）。 */
	calls: z.number(),
	refreshing: z.boolean()
}).readonly();

/** 官方可选包启用/停用、撤销版本豁免的统一回执。 */
const officialMutationResult = z.object({
	ok: z.boolean(),
	message: z.string()
}).readonly();

/**
 * 1.1.5：自更新预演（隔离环境「完整装一次 + 起一次」）的状态机快照。
 * 客户端点「测试」后轮询 `selfUpdateTestStatus()`，直到 state 离开 running。
 */
const selfUpdateTestStep = z.object({
	phase: z.string(),
	ok: z.boolean(),
	ms: z.number(),
	detail: z.string()
}).readonly();
const selfUpdateTestResultBase = z.object({
	state: z.union([z.literal("idle"), z.literal("running"), z.literal("pass"), z.literal("fail")]),
	ok: z.boolean().nullable(),
	phase: z.string().nullable(),
	ms: z.number().nullable(),
	port: z.number().nullable(),
	profile: z.string().nullable(),
	spec: z.string().nullable(),
	reason: z.string().nullable(),
	logTail: z.string().nullable(),
	startedAt: z.string().nullable(),
	finishedAt: z.string().nullable(),
	steps: z.array(selfUpdateTestStep).max(40).readonly()
});
const selfUpdateTestResult = selfUpdateTestResultBase.readonly();

/**
 * 1.1.7：更新前预演策略（`update.rehearsal`；宿主侧车持久化，客户端读写）。
 * single = 每个插件独立预演；combined = 本批待更新包组合预演；full = 整份 profile 依赖集全环境预演。
 */
const updateConfig = z.object({
	rehearsal: z.union([z.literal("single"), z.literal("combined"), z.literal("full")])
}).readonly();

/**
 * 1.1.6（item 1）：用户 mod 隔离预演结果 —— 与 selfUpdateTestResult 同形 + packageName。
 * 客户端点「预演」后轮询 `modShadowTestStatus(packageName)`，直到 state 离开 running。
 * 注意：extend 必须调在**非 readonly 基座**上（readonly 包装没有 .extend）。
 */
const shadowTestResult = selfUpdateTestResultBase.extend({
	packageName: z.string().nullable(),
	// 1.3.2：卸载预演可能带出非阻断提示（例如 patch 残留）；旧调用方忽略即可。
	warnings: z.array(z.string()).nullable().optional()
}).readonly();

/**
 * 1.1.7：`modShadowTest` 的可选参数 —— 预演模式。
 * `mode: "full"` = 全环境预演（整份 profile 依赖集）；缺省/`combined`/`single` 走原单包/组合语义。
 */
const shadowTestOptions = z.object({
	mode: z.union([z.literal("single"), z.literal("combined"), z.literal("full")]).nullable()
}).readonly();

/**
 * 1.3.2：卸载预演的参数（只读分析，不写 profile）。
 * `cascade` 为 true 时，预演会把「依赖该包、将随之一起卸载」的包一并纳入（与真实卸载的 options.cascade 同义）。
 */
const uninstallRehearseOptions = z.object({
	cascade: z.boolean().default(false)
}).readonly();

/**
 * 1.2.4（W14）：市场安装预演状态（`marketRehearse` / `marketRehearseStatus` 的返回）。
 * 与 shadowTestResult 同形的预演字段 + 市场字段（key/packageName/method/version/code/expiresAt）。
 */
const marketRehearseResult = z.object({
	/** 服务端生成的 opaque 预演 key；commit 时传回。 */
	key: z.string().nullable(),
	state: z.union([z.literal("idle"), z.literal("running"), z.literal("pass"), z.literal("fail")]),
	ok: z.boolean().nullable(),
	phase: z.string().nullable(),
	ms: z.number().nullable(),
	port: z.number().nullable(),
	profile: z.string().nullable(),
	/** 展示用目标摘要（本地路径已脱敏：只显示基名）。 */
	spec: z.string().nullable(),
	reason: z.string().nullable(),
	logTail: z.string().nullable(),
	startedAt: z.string().nullable(),
	finishedAt: z.string().nullable(),
	steps: z.array(selfUpdateTestStep).max(40).readonly(),
	/** 解析后的真实包名（GitHub 源为仓库清单里的 name）。 */
	packageName: z.string().nullable(),
	/** npm / github / null */
	method: z.string().nullable(),
	/** 钉死的精确版本（GitHub 无版本时为 null）。 */
	version: z.string().nullable(),
	/** 失败原因分类（rehearsal-failed / rehearsal-timeout / rehearsal-stale / ...）。 */
	code: z.string().nullable(),
	/** 预演通过后可提交的截止时间（TTL 10 分钟）。 */
	expiresAt: z.string().nullable()
}).readonly();

/**
 * 1.1.6（item 2）：更新进度快照（`lib/update-progress.mjs` 的 snapshot 字段钉死在这里）。
 * 客户端在长更新期间每 1.5s 轮询 `updateProgress()`，把「点了更新没动静」变成可见进度。
 */
const updateProgressItem = z.object({
	packageName: z.string(),
	status: z.string().nullable(),
	message: z.string().nullable()
}).readonly();
const updateProgressResult = z.object({
	state: z.union([z.literal("idle"), z.literal("running"), z.literal("done"), z.literal("failed")]),
	total: z.number(),
	done: z.number(),
	current: z.string().nullable(),
	// 上限写死 500：与下方 MAX_BATCH_SIZE 同值（此处先于其声明，引用会踩 TDZ）
	items: z.array(updateProgressItem).max(500).readonly(),
	summary: z.string().nullable(),
	reason: z.string().nullable(),
	startedAt: z.string().nullable(),
	finishedAt: z.string().nullable()
}).readonly();

/**
 * 构造 strict codec。两个字段并存以同时兼容两代引擎的 typert-loader 校验：
 * - 0.1.1-rc.2 及更早：读 `schema`（要求是 zod schema）
 * - 0.1.7-rc.2 起：读 `create`（要求是零参、返回 schema 的工厂函数；旧 `schema` 字段已不再读取）
 * 两版校验器都只做正向字段断言、不拒绝多余字段，所以双写是安全的过渡写法。
 */
const strict = (typeSymbol, schema) => ({
	mode: "strict",
	typeSymbol,
	schema,
	create: () => schema
});

const parameter = (name, schema) => ({
	name,
	wire: name,
	source: "json",
	codec: strict(`dsh-drydock/types#${name}`, schema)
});

const SNAPSHOT_RESULT_METHODS = new Set(["list", "refresh", "getSources", "setSources", "resetToggles", "setRescueConfig", "setSourceOverride"]);
const RECEIPT_RESULT_METHODS = new Set(["setEnabled", "quarantine", "uninstallPackages", "update"]);
const RESULT_TYPES = {
	policyStatus: "DrydockPolicy",
	diagnose: "PluginManagerDiagnoseResult",
	repairHarness: "PluginManagerRepairResult",
	restartHarness: "PluginManagerRestartResult",
	getRescueConfig: "PluginManagerRescueConfig",
	// 1.1.7：更新前预演策略
	getUpdateConfig: "PluginManagerUpdateConfig",
	setUpdateConfig: "PluginManagerUpdateConfig",
	getDownloadConfig: "PluginManagerDownloadConfig",
	checkDownloads: "PluginManagerCheckDownloadsResult",
	resolveDownloadUrl: "PluginManagerDownloadUrlResult",
	verifyProfile: "PluginManagerVerifyResult",
	fixProfile: "PluginManagerFixResult",
	updateBrowser: "PluginManagerBrowserReceipt",
	marketSearch: "PluginManagerMarketSearchResult",
	marketInstall: "PluginManagerMarketInstallResult",
	// 1.2.4：市场安装预演（W14）
	marketRehearse: "PluginManagerMarketRehearseResult",
	marketRehearseStatus: "PluginManagerMarketRehearseResult",
	marketCommitInstall: "PluginManagerMarketInstallResult",
	uninstallPreview: "PluginManagerUninstallPreviewResult",
	// 1.3.2-rc.2（A）：桌面包安装委托
	inspectInstall: "PluginManagerInstallInspect",
	installBundle: "PluginManagerInstallResult",
	cancelInstall: "PluginManagerInstallCancel",
	operationHistory: "PluginManagerHistoryResult",
	undoOperation: "PluginManagerUndoResult",
	scenarioList: "PluginManagerScenarioListResult",
	scenarioSave: "PluginManagerScenarioListResult",
	scenarioUpdate: "PluginManagerScenarioListResult",
	scenarioDelete: "PluginManagerScenarioListResult",
	scenarioApply: "PluginManagerScenarioApplyResult",
	// 1.1.0：管理器自身更新（转发到 bin/drydock-update.mjs）
	selfUpdateStatus: "PluginManagerSelfUpdateStatus",
	selfUpdatePrepare: "PluginManagerSelfUpdateStatus",
	selfUpdateDecide: "PluginManagerSelfUpdateStatus",
	// 1.1.5：官方内置清单（宿主缓存，把 ~650ms 的 listBundles 挡在 UI 之外）
	officialBundles: "PluginManagerOfficialBundles",
	officialBundlesRefresh: "PluginManagerOfficialBundles",
	officialSetBundleEnabled: "PluginManagerOfficialMutation",
	officialSetVersionExemption: "PluginManagerOfficialMutation",
	// 1.1.5：自更新预演（隔离装一遍 + 起一遍）
	selfUpdateTest: "PluginManagerSelfUpdateTest",
	selfUpdateTestStatus: "PluginManagerSelfUpdateTest",
	// 1.1.6：用户 mod 隔离预演（同形 + packageName）与更新进度轮询
	modShadowTest: "PluginManagerShadowTest",
	modShadowTestStatus: "PluginManagerShadowTest",
	// 1.3.2：卸载预演（同形 shadowTestResult + packageName）
	modUninstallRehearse: "PluginManagerShadowTest",
	modUninstallRehearseStatus: "PluginManagerShadowTest",
	updateProgress: "PluginManagerUpdateProgress",
	// 1.3.1-rc.2：活跃 Agent 会话门禁
	agentSessionStatus: "PluginManagerAgentSessionStatus",
	interruptAgentSessions: "PluginManagerAgentInterruptResult"
};

const descriptor = (method, parameters, result) => ({
	id: `dsh-drydock#pluginManagerPro/${method}`,
	service: "pluginManagerPro",
	namespace: "pluginManagerPro",
	method,
	invocation: { kind: "direct" },
	parameters,
	result: strict(`dsh-drydock/types#${SNAPSHOT_RESULT_METHODS.has(method) ? "PluginManagerSnapshot" : RECEIPT_RESULT_METHODS.has(method) ? method === "quarantine" ? "PluginManagerQuarantineReceipt" : method === "uninstallPackages" ? "PluginManagerUninstallReceipt" : "PluginManagerMutationReceipt" : RESULT_TYPES[method] ?? "PluginManagerMutationReceipt"}`, result)
});

/**
 * 对外入参的硬上限（1.1.4 安全加固）。
 *
 * 背景（Dependabot #1 / GHSA-mrhx-c7xc-m3w5 / CVE-2023-54404）：zod < 4.6.6 的 `$ZodArray`
 * 会对**每个**失败元素累积一条 issue 对象，攻击者提交超大数组即可把校验进程的内存吃光。
 * 本项目已把 zod 升到 ≥4.6.6；这里再按**业务上限**加第二道闸 —— 即使将来再出现类似的
 * issue 累积/线性扫描缺陷，入参也不会变成无界输入。UI 单次最多操作几十项，500 足够宽松。
 */
const MAX_BATCH_SIZE = 500;
const MAX_SOURCES = 50;

const agentSessionState = z.union([z.literal("idle"), z.literal("active"), z.literal("unsupported"), z.literal("unknown")]);
const agentSessionStatusResult = z.object({
	state: agentSessionState,
	sessions: z.array(z.object({ id: z.string() })),
	canInterrupt: z.boolean(),
	reason: z.string().nullable()
});
const agentInterruptResult = z.object({
	interrupted: z.array(z.string()),
	remaining: z.array(z.string()),
	state: agentSessionState,
	reason: z.string().nullable()
});

const descriptors = [
	descriptor("policyStatus", [], policyView),
	descriptor("list", [], snapshot),
	descriptor("refresh", [], snapshot),
	descriptor("getSources", [], snapshot),
	descriptor("setSources", [parameter("sources", z.array(source).max(MAX_SOURCES)), parameter("options", sourcesOptions.nullable())], snapshot),
	descriptor("setEnabled", [parameter("entryId", z.string()), parameter("enabled", z.boolean())], receipt),
	descriptor("resetToggles", [], snapshot),
	descriptor("update", [parameter("packageNames", z.array(z.string()).max(MAX_BATCH_SIZE))], updateReceipt),
	// —— 救援 / 事务化卸载 ——
	descriptor("diagnose", [], diagnoseResult),
	descriptor("quarantine", [parameter("entryIds", z.array(z.string()).max(MAX_BATCH_SIZE))], quarantineReceipt),
	descriptor("repairHarness", [], repairResult),
	descriptor("restartHarness", [], restartResult),
	descriptor("uninstallPackages", [parameter("packageNames", z.array(z.string()).max(MAX_BATCH_SIZE)), parameter("options", uninstallOptions)], uninstallReceipt),
	descriptor("uninstallPreview", [parameter("packageNames", z.array(z.string()).max(MAX_BATCH_SIZE))], uninstallPreviewResult),
	// —— 1.3.2-rc.2（A）：桌面包安装委托（官方 pluginManager.inspect / installBundle / cancelInstall）——
	descriptor("inspectInstall", [parameter("spec", z.string())], installInspectResult),
	descriptor("installBundle", [parameter("spec", z.string()), parameter("options", installOptions)], installResult),
	descriptor("cancelInstall", [parameter("requestId", z.string())], installCancelResult),
	// —— 操作历史 / 撤销 ——
	descriptor("operationHistory", [], historyResult),
	descriptor("undoOperation", [parameter("id", z.string())], undoResult),
	// —— 来源人工修正 / 场景方案 ——
	descriptor("setSourceOverride", [parameter("packageName", z.string()), parameter("source", z.string().nullable())], snapshot),
	descriptor("scenarioList", [], scenarioListResult),
	descriptor("scenarioSave", [parameter("name", z.string())], scenarioListResult),
	descriptor("scenarioUpdate", [parameter("id", z.string())], scenarioListResult),
	descriptor("scenarioDelete", [parameter("id", z.string())], scenarioListResult),
	descriptor("scenarioApply", [parameter("id", z.string()), parameter("dryRun", z.boolean())], scenarioApplyResult),
	descriptor("getRescueConfig", [], rescueConfig),
	descriptor("setRescueConfig", [parameter("config", rescueConfig)], snapshot),
	// 1.1.7：更新前预演策略（single / combined / full）
	descriptor("getUpdateConfig", [], updateConfig),
	descriptor("setUpdateConfig", [parameter("config", updateConfig)], updateConfig),
	// —— 下载目录与启动前自检 ——
	descriptor("getDownloadConfig", [], downloadConfig),
	descriptor("checkDownloads", [], checkDownloadsResult),
	descriptor("resolveDownloadUrl", [parameter("packageName", z.string())], downloadUrlResult),
	descriptor("verifyProfile", [], verifyResult),
	descriptor("fixProfile", [], fixResult),
	descriptor("updateBrowser", [parameter("packageNames", z.array(z.string()).max(MAX_BATCH_SIZE))], browserReceipt),
	descriptor("marketSearch", [parameter("query", z.string()), parameter("options", marketSearchOptions.nullable())], marketSearchResult),
	descriptor("marketInstall", [parameter("target", marketTarget), parameter("dryRun", z.boolean())], marketInstallResult),
	// —— 1.2.4（W14）：市场安装预演（解析/预检 → 隔离装起一次 → 通过后 commit 同一份制品）——
	descriptor("marketRehearse", [parameter("target", marketTarget)], marketRehearseResult),
	descriptor("marketRehearseStatus", [parameter("key", z.string())], marketRehearseResult),
	descriptor("marketCommitInstall", [parameter("key", z.string())], marketInstallResult),
	// —— 管理器自身的更新（权威源校验 → 暂存 → 现在/稍后）——
	descriptor("selfUpdateStatus", [], selfUpdateStatusResult),
	descriptor("selfUpdatePrepare", [], selfUpdateStatusResult),
	descriptor("selfUpdateDecide", [parameter("decision", z.string())], selfUpdateStatusResult),
	// —— 官方内置清单（1.1.5：宿主缓存快读 + 写代理；写成功后宿主缓存自动失效）——
	descriptor("officialBundles", [], officialBundlesResult),
	descriptor("officialBundlesRefresh", [], officialBundlesResult),
	descriptor("officialSetBundleEnabled", [parameter("name", z.string()), parameter("enabled", z.boolean())], officialMutationResult),
	descriptor("officialSetVersionExemption", [parameter("packageVersion", z.string()), parameter("runtimeVersion", z.string())], officialMutationResult),
	// —— 自更新预演（1.1.5：隔离装一遍 + 起一遍，不动正在跑的引擎）——
	descriptor("selfUpdateTest", [], selfUpdateTestResult),
	descriptor("selfUpdateTestStatus", [], selfUpdateTestResult),
	// —— 1.1.6：用户 mod 隔离预演（item 1；packageName 为数组 = 组合预演）与更新进度轮询（item 2）——
	// —— 1.1.7：options.mode="full" 时走全环境预演（整份 profile 依赖集）——
	// 1.2.5（P1-3/HS-15）：全环境预演（options.mode="full"）要传整份待更新名单，上限放宽到 200；
	// 组合/单包仍是 20，由宿主 modShadowTest 按模式复核（宿主先拦会给人话，不走 zod 原文）。
	descriptor("modShadowTest", [parameter("packageName", z.union([z.string(), z.array(z.string()).max(200)])), parameter("options", shadowTestOptions.nullable())], shadowTestResult),
	descriptor("modShadowTestStatus", [parameter("packageName", z.string())], shadowTestResult),
	// —— 1.3.2：卸载前隔离预演（只读分析：依赖/体检/补丁行影响；绝不改当前 profile 的清单、patch 或包目录）——
	descriptor("modUninstallRehearse", [parameter("packageName", z.string()), parameter("options", uninstallRehearseOptions)], shadowTestResult),
	descriptor("modUninstallRehearseStatus", [parameter("packageName", z.string())], shadowTestResult),
	descriptor("updateProgress", [], updateProgressResult),
	// 1.3.1-rc.2：读实时 Agent 注册表；强打断只取消运行中的会话，不代替插件写入门禁。
	descriptor("agentSessionStatus", [], agentSessionStatusResult),
	descriptor("interruptAgentSessions", [], agentInterruptResult)
];

const TYPERT_REMOTE = {
	package: "dsh-drydock",
	descriptors
};

/** Host Typert artifact loaded from the package's `./typert` export. */
const TYPERT = {
	package: "dsh-drydock",
	face: "host",
	schemas: [],
	invocations: descriptors,
	model: {
		services: [],
		events: [],
		objects: []
	}
};

export { TYPERT, TYPERT_REMOTE, TYPERT_REMOTE as default };
