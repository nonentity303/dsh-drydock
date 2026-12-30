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

// ---- 1.3.2-rc.2（A）：包安装委托的结果翻译（inspect / installBundle / cancelInstall） ----

/** 官方 inspect 的拒绝原因（PluginInspectProblem）→ 用户能看懂的一句话。 */
const INSPECT_TEXT = Object.freeze({
	"invalid-spec": "安装源格式无效（空、以 - 开头，或不是合法的包名 / 地址）",
	"already-installed": "这个包已经装过了",
	"not-found": "安装源里找不到这个包",
	"not-a-package": "该地址不是可安装的 npm 包（不存在或没有可读的 package.json）",
	"not-a-bundle": "该包不是可安装的 DSH 插件（没有声明 dsh.bundle）",
	"network": "查询安装源失败（网络不可达或超时）",
	"unknown": "查询安装源时出现未知错误"
});

/**
 * 官方 PluginSpecInspection → PluginManagerInstallInspect（RPC 返回形状）。
 * accepted / refused 照官方状态映射；null 或未知形状按 error 处理（绝不当作可安装）。
 */
export function inspectItem(spec, inspection) {
	const label = typeof spec === "string" ? spec : "";
	const errorShape = {
		ok: false, status: "error", spec: label,
		kind: null, name: null, version: null, description: null, bundle: null,
		problem: null, reason: null, message: "官方插件管理器没有返回可识别的检查结果。"
	};
	if (inspection === null || typeof inspection !== "object") return errorShape;
	const status = inspection.status;
	if (status === "accepted") {
		const kind = typeof inspection.kind === "string" ? inspection.kind : null;
		const name = typeof inspection.name === "string" && inspection.name !== "" ? inspection.name : null;
		const version = typeof inspection.version === "string" && inspection.version !== "" ? inspection.version : null;
		const description = typeof inspection.description === "string" && inspection.description !== "" ? inspection.description : null;
		const bundle = typeof inspection.bundle === "boolean" ? inspection.bundle : null;
		const labelText = name === null ? (label === "" ? "该安装源" : label) : (version === null ? name : `${name}@${version}`);
		const message = bundle === true
			? `检查通过：${labelText} 是可安装的插件 bundle。`
			: bundle === null
				? `检查通过：${labelText}（安装时才会确认是否为插件 bundle）。`
				: `检查通过：${labelText}。`;
		return { ok: true, status: "accepted", spec: label, kind, name, version, description, bundle, problem: null, reason: null, message };
	}
	if (status === "refused") {
		const problem = typeof inspection.problem === "string" && inspection.problem !== "" ? inspection.problem : "unknown";
		const rawReason = typeof inspection.reason === "string" ? clip(inspection.reason) : "";
		const base = INSPECT_TEXT[problem] ?? `官方插件管理器拒绝了该安装源（${problem}）`;
		return {
			...errorShape,
			status: "refused",
			problem,
			reason: rawReason === "" ? null : rawReason,
			message: rawReason === "" ? `${base}。` : `${base}：${rawReason}`
		};
	}
	return errorShape;
}

/** inspect / 服务调用抛异常（或官方管理器不可用）→ PluginManagerInstallInspect 的 error 形状。 */
export function inspectError(spec, error) {
	const raw = clip(error);
	return {
		ok: false, status: "error", spec: typeof spec === "string" ? spec : "",
		kind: null, name: null, version: null, description: null, bundle: null,
		problem: null, reason: null, message: raw === "" ? "官方插件管理器调用失败。" : raw
	};
}

/**
 * 官方 installBundle 的 ChangeResult → PluginManagerInstallResult。
 * 与 describeChange 同口径：error 字段优先于 application；只有 applied / restart-required / overridden 算成功。
 * pendingBuilds 非空时 message 明确提示「需要在界面确认允许构建脚本后重试」，并保留官方诊断原文。
 */
export function installItem(spec, result) {
	const target = typeof spec === "string" ? spec : "";
	if (result === null || typeof result !== "object") {
		return {
			ok: false, status: "failed", code: "operation-error",
			message: "官方插件管理器没有返回结果。", packageName: null, version: null, pendingBuilds: []
		};
	}
	const outcome = describeChange(result);
	const packageName = typeof result.bundle === "string" && result.bundle !== "" ? result.bundle : null;
	const version = typeof result.version === "string" && result.version !== "" ? result.version : null;
	const pendingBuilds = Array.isArray(result.pendingBuilds)
		? result.pendingBuilds.filter((name) => typeof name === "string" && name !== "")
		: [];
	if (outcome.code === "cancelled") {
		return {
			ok: false, status: "cancelled", code: "cancelled",
			message: `${outcome.message}官方已恢复安装前的文件。`, packageName: null, version: null, pendingBuilds
		};
	}
	if (!outcome.ok) {
		let message = outcome.message;
		if (pendingBuilds.length > 0) {
			const names = pendingBuilds.slice(0, 8).join("、") + (pendingBuilds.length > 8 ? "…" : "");
			message += ` 有 ${pendingBuilds.length} 个构建脚本（${names}）待批准：需要在界面确认允许构建脚本后重试。`;
		}
		return { ok: false, status: "failed", code: outcome.code || "failed", message, packageName, version, pendingBuilds };
	}
	if (outcome.restartRequired) {
		return { ok: true, status: "restart-required", code: "restart-required", message: outcome.message, packageName, version, pendingBuilds };
	}
	const installed = packageName === null
		? (target === "" ? "插件" : target)
		: (version === null ? packageName : `${packageName}@${version}`);
	const suffix = outcome.code === "applied" ? "" : outcome.message;
	return {
		ok: true, status: "installed", code: outcome.code,
		message: `已安装 ${installed}。${suffix}`, packageName, version, pendingBuilds
	};
}

/**
 * 官方 cancelInstall 的 PluginInstallCancellation → PluginManagerInstallCancel。
 * 0.3.0-rc.5 实际返回对象 `{status}`（计划里写的是字符串）——这里两种都接受，兼容未来/旧宿主。
 */
export function cancelItem(outcome) {
	const status = typeof outcome === "string"
		? outcome
		: (outcome !== null && typeof outcome === "object" && typeof outcome.status === "string" ? outcome.status : "");
	if (status === "cancelled") return { ok: true, status: "cancelled", message: "已取消安装：安装进程已停止，官方已恢复安装前的文件。" };
	if (status === "too-late") return { ok: false, status: "too-late", message: "取消得太晚了：官方已进入应用阶段，请等待这次安装完成。" };
	if (status === "not-running") return { ok: false, status: "not-running", message: "没有找到正在进行的安装请求（可能已完成或 requestId 不对）。" };
	return { ok: false, status: "failed", message: "官方插件管理器没有返回可识别的取消结果。" };
}

/** 官方管理器是否满足委托所需的最小方法集合（与 dd13-runtime.mjs 的 managerContract 对齐，后者是权威）。 */
export function hasDesktopManager(manager) {
	if (manager === null || typeof manager !== "object") return false
	for (const name of ["setPluginEnabled", "setBundleEnabled", "updateBundle", "removeBundle"]) {
		if (typeof manager[name] !== "function") return false
	}
	return true
}

// ---- 1.3.2-rc.3：桌面官方委托的撤销步骤（侧车 official-steps 白名单） ----
// 只收「受控令牌」：op 固定枚举，包名/精确版本/entryId 严格校验；绝不保存路径、命令、环境变量、
// registry URL 或任意 install spec —— 撤销时只把这些字段重新拼成官方 manager 调用。
const PACKAGE_NAME = /^(?:@[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}\/)?[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
const EXACT_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const ENTRY_ID = /^[^\x00-\x1f\x7f]{1,256}$/
const MAX_UNDO_STEPS = 64

/** npm 包名（含 @scope/name）；排除路径分隔符、控制字符与超长值。 */
export function isSafePackageName(value) {
	return typeof value === "string" && value.length <= 214 && PACKAGE_NAME.test(value)
}

/** 精确 semver（可带 prerelease/build）；不接受范围、tag、路径或 URL。 */
export function isSafeExactVersion(value) {
	return typeof value === "string" && value.length <= 128 && EXACT_VERSION.test(value)
}

/**
 * 归一化 official-steps：任何一步不合法（未知 op、多带/缺字段、坏包名/版本/entryId）都整体拒绝返回 null，
 * 不做「部分可撤销」—— 半截撤销比不撤销更危险。空数组同样返回 null。
 */
export function normalizeOfficialUndoSteps(steps) {
	if (!Array.isArray(steps) || steps.length === 0 || steps.length > MAX_UNDO_STEPS) return null
	const out = []
	const onlyKeys = (raw, keys) => Object.keys(raw).length === keys.length && keys.every((key) => Object.hasOwn(raw, key))
	for (const raw of steps) {
		if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null
		const op = raw.op
		if (op === "set-plugin-enabled") {
			if (!onlyKeys(raw, ["op", "entryId", "enabled"])) return null
			if (typeof raw.entryId !== "string" || !ENTRY_ID.test(raw.entryId) || typeof raw.enabled !== "boolean") return null
			out.push({ op, entryId: raw.entryId, enabled: raw.enabled })
		} else if (op === "set-bundle-enabled") {
			if (!onlyKeys(raw, ["op", "name", "enabled"])) return null
			if (!isSafePackageName(raw.name) || typeof raw.enabled !== "boolean") return null
			out.push({ op, name: raw.name, enabled: raw.enabled })
		} else if (op === "install-bundle") {
			if (!onlyKeys(raw, ["op", "name", "version", "enabled"])) return null
			if (!isSafePackageName(raw.name) || !isSafeExactVersion(raw.version) || typeof raw.enabled !== "boolean") return null
			out.push({ op, name: raw.name, version: raw.version, enabled: raw.enabled })
		} else if (op === "remove-bundle") {
			if (!onlyKeys(raw, ["op", "name", "version"])) return null
			if (!isSafePackageName(raw.name) || !isSafeExactVersion(raw.version)) return null
			out.push({ op, name: raw.name, version: raw.version })
		} else if (op === "replace-version") {
			if (!onlyKeys(raw, ["op", "name", "from", "to", "enabled"])) return null
			if (!isSafePackageName(raw.name) || !isSafeExactVersion(raw.from) || !isSafeExactVersion(raw.to) || typeof raw.enabled !== "boolean") return null
			out.push({ op, name: raw.name, from: raw.from, to: raw.to, enabled: raw.enabled })
		} else {
			return null
		}
	}
	return out
}
