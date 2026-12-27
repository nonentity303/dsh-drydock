// 1.3.2（P7）：桌面形态下的官方委托映射层。
// 桌面形态下 drydock 不再 spawn pnpm、不直接写 profile 清单 / patch；这里的纯函数只做两件事：
//   1) 把用户意图交给官方 @deepseek-ai/dsh-plugin-manager 服务的方法（视图层见 index.js 的 desktop* 方法）；
//   2) 把官方 ChangeResult / PluginUpdateResult 翻译回 drydock 客户端已经认识的条目形状
//      （change() / update() / uninstallPackages() 的返回结构），客户端因此不需要区分宿主形态。
// 本文件不做 I/O、不依赖 Cordis，便于 test/dd13-desktop.test.mjs 直接断言。

const MAX_DIAGNOSTIC = 600

/** 官方 ManagementError.code → 用户能看懂的一句话（码表来自 0.3.0-rc.5 的 plugin-manager types）。 */
const ERROR_TEXT = Object.freeze({
	"management-required": "该插件由官方管理流程维护，drydock 不能直接改它的开关",
	"unaddressable": "该条目没有可写的地址（只读或已被官方接管）",
	"unknown-plugin": "官方管理器找不到这个插件条目（可能刚被移除或重建）",
	"invalid-spec": "版本规格无效，或不是比已装版本更高的版本",
	"already-installed": "这个包已经装过了",
	"ambiguous-install": "这个包只能通过官方市场或其他入口安装",
	"not-bundle": "目标不是一个可安装的官方 bundle",
	"not-removable": "官方管理器把这个包标为不可移除",
	"stop-profile": "请先停用该 bundle（或重启应用）再试",
	"bundle-in-use": "bundle 正在被使用，暂时不能移除",
	"stale-approval": "审批已过期，请重新确认构建脚本后再试",
	"incompatible-version": "当前 DSH 版本与该包不兼容",
	"unsupported-platform": "当前平台不受该包支持",
	"unexpected-package": "官方管理器装出的包与预期不符，已拒绝",
	"operation-error": "官方插件管理器操作失败"
})

const RESTART_TEXT = Object.freeze({
	"no-hmr": "官方管理器需要重启才能加载新状态",
	"package-moved": "包位置变了，需要重启",
	"host-module": "宿主模块变化，需要重启",
	"unmanaged-plugin": "该插件不是由官方管理器纳管的，需要重启",
	"module-comparison": "模块状态未确认，需要重启"
})

function clip(value, max = MAX_DIAGNOSTIC) {
	const text = typeof value === "string" ? value : value instanceof Error ? value.message : String(value ?? "")
	return text.length > max ? `${text.slice(0, max)}…` : text
}

function diagnosticOf(error) {
	if (error === null || typeof error !== "object") return ""
	if (typeof error.diagnostic === "string") return error.diagnostic
	if (typeof error.message === "string") return error.message
	return ""
}

/** ManagementError → {code, message}。未知码也保留原始码，方便用户回报。 */
export function describeManagementError(error) {
	const code = error !== null && typeof error === "object" && typeof error.code === "string" && error.code !== "" ? error.code : "operation-error"
	const diagnostic = diagnosticOf(error)
	const base = ERROR_TEXT[code] ?? `官方插件管理器拒绝（${code}）`
	return { code, message: diagnostic === "" ? `${base}。` : `${base}：${clip(diagnostic)}` }
}

/** 服务抛出的异常（官方 change() 不会折叠的锁超时 / disposed 等）→ 同形状失败。 */
export function describeThrown(error) {
	const detail = clip(error instanceof Error ? error.message : String(error ?? ""))
	return { code: "operation-error", message: detail === "" ? "官方插件管理器调用失败。" : `官方插件管理器调用失败：${detail}` }
}

/** 把一次变更包装成官方同形状的 failed ChangeResult，用于服务直接抛异常的场合。 */
export function failedChange(stage, target, error) {
	const failure = describeThrown(error)
	return { changed: false, application: "failed", stage, target, error: { code: "operation-error", diagnostic: failure.message } }
}

/**
 * 官方 ChangeResult → drydock 的判定。
 * ok 表示官方已经持久化并接受（applied / restart-required / overridden）；注意 changed 可能为 false。
 */
export function describeChange(result) {
	if (result === null || typeof result !== "object") {
		return { ok: false, changed: false, restartRequired: false, code: "operation-error", message: "官方插件管理器没有返回结果。" }
	}
	const failure = result.error !== undefined && result.error !== null ? describeManagementError(result.error) : null
	const application = typeof result.application === "string" ? result.application : ""
	const changed = result.changed === true
	const restartRequired = application === "restart-required"
	if (failure !== null) return { ok: false, changed, restartRequired: false, code: failure.code, message: failure.message }
	if (application === "applied" || application === "overridden" || restartRequired) {
		if (restartRequired) {
			const why = RESTART_TEXT[result.restartReason] ?? "需要重启后生效"
			return { ok: true, changed, restartRequired: true, code: "restart-required", message: `已保存，重启桌面应用后生效（${why}）。` }
		}
		if (application === "overridden") {
			return { ok: true, changed, restartRequired: false, code: "overridden", message: "已保存；但当前被更高优先级配置覆盖，运行期可能仍是旧状态。" }
		}
		return { ok: true, changed, restartRequired: false, code: "applied", message: "已生效。" }
	}
	if (application === "cancelled") return { ok: false, changed, restartRequired: false, code: "cancelled", message: "操作已取消。" }
	return { ok: false, changed, restartRequired: false, code: "failed", message: "官方插件管理器未应用该变更。" }
}

/** setEnabled 单个条目 → change() 的条目形状（客户端看 status / message）。 */
export function setEnabledItem(entryId, result) {
	const outcome = describeChange(result)
	if (!outcome.ok) return { entryId, status: "failed", message: outcome.message }
	if (outcome.restartRequired) return { entryId, status: "restart-required", message: outcome.message }
	return { entryId, status: "changed", message: null }
}

/** quarantine 单个条目 → 客户端以 status === "disabled" 判定成功；需要重启时 message 带说明。 */
export function quarantineItem(entryId, result) {
	const outcome = describeChange(result)
	if (!outcome.ok) return { entryId, status: "failed", message: outcome.message }
	return { entryId, status: "disabled", message: outcome.restartRequired ? outcome.message : null }
}

function baseItem(packageName) {
	return {
		packageName,
		affectedEntries: [],
		removedPatchRows: 0,
		dependentPackages: [],
		verifyOk: null,
		residuals: [],
		backupPath: null,
		bundlePath: null,
		isSelf: false,
		autostartCleanup: null
	}
}

/**
 * updateBundle 的 PluginUpdateResult → update() 的条目形状。
 * 客户端只认 status === "updated" 为成功、"failed" 为失败（其余为提示态）。
 */
export function updateItem(packageName, updateResult, fallbackInstalled = null) {
	const base = baseItem(packageName)
	const to = typeof updateResult?.to === "string" && updateResult.to !== "" ? updateResult.to : null
	const from = typeof updateResult?.from === "string" && updateResult.from !== "" ? updateResult.from : fallbackInstalled
	const step = typeof updateResult?.step === "string" ? updateResult.step : null
	const outcome = describeChange(updateResult?.result)
	const installedVersion = outcome.ok ? (to ?? from) : from
	const latestVersion = to
	if (!outcome.ok) {
		return { ...base, status: "failed", code: step === "check" ? outcome.code : outcome.code, message: step === "check" ? `版本检查未通过：${outcome.message}` : outcome.message, installedVersion, latestVersion }
	}
	return {
		...base,
		status: "updated",
		message: outcome.restartRequired ? `已更新到 ${to ?? "新版本"}。${outcome.message}` : `已更新到 ${to ?? "新版本"}。`,
		installedVersion,
		latestVersion
	}
}

/**
 * removeBundle 的 ChangeResult → uninstallPackages() 的条目形状。
 * 成功时官方已经做完依赖移除 / bundle 行清理 / 运行期重载，drydock 不再重复做这些动作。
 * residualInstalled / isSelf 由调用方读实际磁盘与包名判定。
 */
export function uninstallItem(packageName, result, options = {}) {
	const base = baseItem(packageName)
	const residualInstalled = options.residualInstalled === true
	const isSelf = options.isSelf === true
	if (residualInstalled) base.residuals = [packageName]
	if (isSelf) base.isSelf = true
	const outcome = describeChange(result)
	if (!outcome.ok) {
		return { ...base, status: "failed", message: outcome.message + (isSelf ? "这是 drydock 自身，卸载后需要重启应用才能移除。" : "") }
	}
	return {
		...base,
		status: "removed",
		message: `已由官方插件管理器卸载 ${packageName}。` + (outcome.restartRequired ? outcome.message : "") + (isSelf ? "这是 drydock 自身，重启应用后彻底生效。" : ""),
		verifyOk: true
	}
}

/** 官方管理器是否满足委托所需的最小方法集合（与 dd13-runtime.mjs 的 managerContract 对齐，后者是权威）。 */
export function hasDesktopManager(manager) {
	if (manager === null || typeof manager !== "object") return false
	for (const name of ["setPluginEnabled", "setBundleEnabled", "updateBundle", "removeBundle"]) {
		if (typeof manager[name] !== "function") return false
	}
	return true
}
