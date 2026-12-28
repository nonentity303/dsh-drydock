// 1.3.2（P7）：桌面官方委托映射层（lib/dd13-desktop.mjs）的纯函数断言。
// 这里不启动 Cordis、不连网络：只验证官方 ChangeResult / PluginUpdateResult 翻译回 drydock 客户端形状。
import test from 'node:test'
import assert from 'node:assert/strict'
import {
	cancelItem,
	describeChange,
	describeManagementError,
	describeThrown,
	failedChange,
	hasDesktopManager,
	installItem,
	inspectError,
	inspectItem,
	quarantineItem,
	setEnabledItem,
	uninstallItem,
	updateItem
} from '../lib/dd13-desktop.mjs'

test('describeChange: applied / overridden / restart-required are accepted', () => {
	assert.deepEqual(describeChange({ changed: true, application: 'applied' }),
		{ ok: true, changed: true, restartRequired: false, code: 'applied', message: '已生效。' })
	const restart = describeChange({ changed: true, application: 'restart-required', restartReason: 'no-hmr' })
	assert.equal(restart.ok, true)
	assert.equal(restart.restartRequired, true)
	assert.equal(restart.code, 'restart-required')
	assert.match(restart.message, /重启桌面应用后生效（官方管理器需要重启/)
	const unknownReason = describeChange({ changed: true, application: 'restart-required', restartReason: 'whatever' })
	assert.match(unknownReason.message, /需要重启后生效/)
	const overridden = describeChange({ changed: false, application: 'overridden' })
	assert.equal(overridden.ok, true)
	assert.equal(overridden.changed, false)
	assert.equal(overridden.code, 'overridden')
	assert.match(overridden.message, /覆盖/)
})

test('describeChange: failed / cancelled / malformed results never count as success', () => {
	const failed = describeChange({ changed: false, application: 'failed', error: { code: 'unknown-plugin' } })
	assert.equal(failed.ok, false)
	assert.equal(failed.code, 'unknown-plugin')
	assert.match(failed.message, /找不到这个插件条目/)
	const withDiagnostic = describeChange({ changed: false, application: 'failed', error: { code: 'operation-error', diagnostic: 'disk ' + 'x'.repeat(1000) } })
	assert.equal(withDiagnostic.ok, false)
	assert.ok(withDiagnostic.message.length < 700, '诊断文本必须截断')
	const unknownCode = describeChange({ changed: false, application: 'failed', error: { code: 'brand-new-code', diagnostic: 'details' } })
	assert.equal(unknownCode.code, 'brand-new-code')
	assert.match(unknownCode.message, /brand-new-code.*details/)
	const cancelled = describeChange({ changed: false, application: 'cancelled' })
	assert.deepEqual([cancelled.ok, cancelled.code], [false, 'cancelled'])
	const empty = describeChange(undefined)
	assert.equal(empty.ok, false)
	assert.equal(empty.code, 'operation-error')
	const noApplication = describeChange({ changed: true })
	assert.equal(noApplication.ok, false)
	assert.equal(noApplication.code, 'failed')
	// error 字段优先于 application：官方即使写了 applied 也不能放行。
	assert.equal(describeChange({ application: 'applied', error: { code: 'not-removable' } }).ok, false)
})

test('describeManagementError / describeThrown / failedChange carry a usable code and message', () => {
	for (const [code, pattern] of [
		['management-required', /官方管理流程/],
		['unaddressable', /没有可写的地址/],
		['not-bundle', /不是一个可安装/],
		['not-removable', /不可移除/],
		['stop-profile', /先停用该 bundle/],
		['bundle-in-use', /正在被使用/],
		['incompatible-version', /不兼容/],
		['unsupported-platform', /平台不受该包支持/],
		['stale-approval', /审批已过期/],
		['already-installed', /已经装过/],
		['ambiguous-install', /只能通过官方市场/]
	]) {
		const out = describeManagementError({ code })
		assert.equal(out.code, code)
		assert.match(out.message, pattern, code)
		assert.match(out.message, /。$/)
	}
	assert.equal(describeManagementError({ code: 'x', message: 'boom' }).message, '官方插件管理器拒绝（x）：boom')
	assert.equal(describeManagementError(null).code, 'operation-error')
	const thrown = describeThrown(new Error('lock timeout'))
	assert.equal(thrown.code, 'operation-error')
	assert.match(thrown.message, /调用失败：lock timeout/)
	const wrapped = failedChange('enable', 'demo', new Error('disposed'))
	assert.equal(wrapped.changed, false)
	assert.equal(wrapped.application, 'failed')
	assert.equal(wrapped.stage, 'enable')
	assert.equal(wrapped.target, 'demo')
	assert.equal(wrapped.error.code, 'operation-error')
	assert.match(wrapped.error.diagnostic, /disposed/)
	assert.equal(describeChange(wrapped).ok, false)
})

test('setEnabledItem maps official outcomes to the change() item contract', () => {
	assert.deepEqual(setEnabledItem('p1', { changed: true, application: 'applied' }),
		{ entryId: 'p1', status: 'changed', message: null })
	const restart = setEnabledItem('p1', { changed: true, application: 'restart-required', restartReason: 'no-hmr' })
	assert.equal(restart.status, 'restart-required')
	assert.equal(typeof restart.message, 'string')
	const failed = setEnabledItem('p1', { changed: false, application: 'failed', error: { code: 'unaddressable' } })
	assert.equal(failed.status, 'failed')
	assert.match(failed.message, /没有可写的地址/)
})

test('quarantineItem maps success to status disabled (client contract) and keeps restart hints', () => {
	assert.deepEqual(quarantineItem('p1', { changed: true, application: 'applied' }),
		{ entryId: 'p1', status: 'disabled', message: null })
	const restart = quarantineItem('p1', { changed: true, application: 'restart-required', restartReason: 'no-hmr' })
	assert.equal(restart.status, 'disabled')
	assert.match(restart.message, /重启/)
	const failed = quarantineItem('p1', { changed: false, application: 'failed', error: { code: 'management-required' } })
	assert.equal(failed.status, 'failed')
	assert.equal(failed.entryId, 'p1')
})

test('updateItem maps PluginUpdateResult to updated/failed items with versions', () => {
	const ok = updateItem('demo', { from: '1.0.0', to: '1.1.0', step: 'install', result: { changed: true, application: 'applied' } })
	assert.equal(ok.status, 'updated')
	assert.equal(ok.installedVersion, '1.1.0')
	assert.equal(ok.latestVersion, '1.1.0')
	assert.match(ok.message, /已更新到 1\.1\.0/)
	assert.deepEqual(ok.affectedEntries, [])
	assert.equal(ok.verifyOk, null)
	const restart = updateItem('demo', { from: '1.0.0', to: '1.1.0', step: 'install', result: { changed: true, application: 'restart-required', restartReason: 'no-hmr' } })
	assert.equal(restart.status, 'updated')
	assert.match(restart.message, /已更新到 1\.1\.0。.*重启/)
	const checkFailed = updateItem('demo', { from: '1.0.0', to: '1.1.0', step: 'check', result: { changed: false, application: 'failed', error: { code: 'invalid-spec', diagnostic: 'not newer' } } })
	assert.equal(checkFailed.status, 'failed')
	assert.equal(checkFailed.code, 'invalid-spec')
	assert.match(checkFailed.message, /^版本检查未通过：/)
	assert.equal(checkFailed.installedVersion, '1.0.0')
	assert.equal(checkFailed.latestVersion, '1.1.0')
	const installFailed = updateItem('demo', { from: '1.0.0', to: '1.2.0', step: 'install', result: { changed: false, application: 'failed', error: { code: 'incompatible-version' } } })
	assert.equal(installFailed.status, 'failed')
	assert.match(installFailed.message, /不兼容/)
	assert.equal(installFailed.installedVersion, '1.0.0')
	const fallback = updateItem('demo', { to: '2.0.0', step: 'install', result: { changed: true, application: 'applied' } }, '1.9.0')
	assert.equal(fallback.installedVersion, '2.0.0')
	const fallbackFail = updateItem('demo', { step: 'install', result: { changed: false, application: 'failed', error: { code: 'operation-error' } } }, '1.9.0')
	assert.equal(fallbackFail.installedVersion, '1.9.0')
	assert.equal(fallbackFail.latestVersion, null)
})

test('uninstallItem maps removeBundle ChangeResult to removed/failed reports', () => {
	const ok = uninstallItem('demo', { changed: true, application: 'applied' })
	assert.equal(ok.status, 'removed')
	assert.equal(ok.verifyOk, true)
	assert.deepEqual(ok.residuals, [])
	assert.equal(ok.isSelf, false)
	assert.match(ok.message, /已由官方插件管理器卸载 demo/)
	const restart = uninstallItem('demo', { changed: true, application: 'restart-required', restartReason: 'no-hmr' })
	assert.equal(restart.status, 'removed')
	assert.match(restart.message, /重启/)
	const withResidual = uninstallItem('demo', { changed: true, application: 'applied' }, { residualInstalled: true })
	assert.deepEqual(withResidual.residuals, ['demo'])
	const self = uninstallItem('dsh-drydock', { changed: true, application: 'restart-required', restartReason: 'no-hmr' }, { isSelf: true })
	assert.equal(self.status, 'removed')
	assert.equal(self.isSelf, true)
	assert.match(self.message, /drydock 自身/)
	const failed = uninstallItem('demo', { changed: false, application: 'failed', error: { code: 'not-removable' } })
	assert.equal(failed.status, 'failed')
	assert.match(failed.message, /不可移除/)
	assert.equal(failed.verifyOk, null)
	const selfFailed = uninstallItem('dsh-drydock', { changed: false, application: 'failed', error: { code: 'operation-error' } }, { isSelf: true })
	assert.equal(selfFailed.isSelf, true)
	assert.match(selfFailed.message, /drydock 自身/)
})

test('hasDesktopManager requires the four delegation methods and rejects non-objects', () => {
	const full = { setPluginEnabled() {}, setBundleEnabled() {}, updateBundle() {}, removeBundle() {} }
	assert.equal(hasDesktopManager(full), true)
	for (const key of Object.keys(full)) {
		const partial = { ...full }
		delete partial[key]
		assert.equal(hasDesktopManager(partial), false, key)
	}
	for (const bad of [null, undefined, 'x', 42, {}]) assert.equal(hasDesktopManager(bad), false)
})

// ---- 1.3.2-rc.2（A）：安装委托映射（inspectItem / installItem / cancelItem）----
test('inspectItem maps accepted / refused / malformed inspections without treating unknown as installable', () => {
	const ok = inspectItem('demo', { status: 'accepted', kind: 'registry', name: 'demo', version: '1.2.3', description: 'desc', bundle: true, registry: null })
	assert.equal(ok.ok, true)
	assert.equal(ok.status, 'accepted')
	assert.equal(ok.spec, 'demo')
	assert.equal(ok.kind, 'registry')
	assert.equal(ok.name, 'demo')
	assert.equal(ok.version, '1.2.3')
	assert.equal(ok.description, 'desc')
	assert.equal(ok.bundle, true)
	assert.equal(ok.problem, null)
	assert.equal(ok.reason, null)
	assert.match(ok.message, /demo@1\.2\.3/)
	// git / tarball：官方只给 form 不给 name/version，bundle=null → 仍 accepted，文案说明安装时才确认。
	const formOnly = inspectItem('github:owner/repo', { status: 'accepted', kind: 'git', bundle: null, registry: null })
	assert.equal(formOnly.ok, true)
	assert.equal(formOnly.kind, 'git')
	assert.equal(formOnly.name, null)
	assert.equal(formOnly.version, null)
	assert.equal(formOnly.bundle, null)
	assert.match(formOnly.message, /安装时才会确认/)
	const refused = inspectItem('x', { status: 'refused', problem: 'not-a-bundle', reason: 'no dsh.bundle' })
	assert.equal(refused.ok, false)
	assert.equal(refused.status, 'refused')
	assert.equal(refused.problem, 'not-a-bundle')
	assert.equal(refused.reason, 'no dsh.bundle')
	assert.match(refused.message, /不是可安装的 DSH 插件/)
	assert.match(refused.message, /no dsh\.bundle/)
	const unknownProblem = inspectItem('x', { status: 'refused', problem: 'brand-new', reason: '' })
	assert.equal(unknownProblem.ok, false)
	assert.equal(unknownProblem.problem, 'brand-new')
	assert.match(unknownProblem.message, /brand-new/)
	const blank = inspectItem('x', null)
	assert.equal(blank.ok, false)
	assert.equal(blank.status, 'error')
	assert.equal(blank.spec, 'x')
	const weird = inspectItem('x', { status: 'whatever' })
	assert.equal(weird.ok, false)
	assert.equal(weird.status, 'error')
	const error = inspectError('x', new Error('registry timeout'))
	assert.equal(error.ok, false)
	assert.equal(error.status, 'error')
	assert.match(error.message, /registry timeout/)
	const coded = inspectError('x', Object.assign(new Error('官方插件管理器不可用'), { code: 'manager' }))
	assert.equal(coded.status, 'error')
	assert.match(coded.message, /官方插件管理器不可用/)
})

test('installItem maps ChangeResult to PluginManagerInstallResult and keeps pendingBuilds guidance', () => {
	const ok = installItem('demo', { changed: true, application: 'applied', bundle: 'demo-pkg', version: '1.2.3' })
	assert.deepEqual(ok, { ok: true, status: 'installed', code: 'applied', message: '已安装 demo-pkg@1.2.3。', packageName: 'demo-pkg', version: '1.2.3', pendingBuilds: [] })
	const restart = installItem('demo', { changed: true, application: 'restart-required', restartReason: 'no-hmr', bundle: 'demo-pkg', version: '1.2.3' })
	assert.equal(restart.status, 'restart-required')
	assert.equal(restart.ok, true)
	assert.equal(restart.code, 'restart-required')
	assert.match(restart.message, /重启桌面应用后生效/)
	assert.equal(restart.packageName, 'demo-pkg')
	assert.equal(restart.version, '1.2.3')
	const cancelled = installItem('demo', { changed: false, application: 'cancelled' })
	assert.equal(cancelled.status, 'cancelled')
	assert.equal(cancelled.ok, false)
	assert.equal(cancelled.code, 'cancelled')
	assert.match(cancelled.message, /取消/)
	const failed = installItem('demo', { changed: false, application: 'failed', error: { code: 'incompatible-version', diagnostic: 'dsh 0.2' } })
	assert.equal(failed.status, 'failed')
	assert.equal(failed.ok, false)
	assert.equal(failed.code, 'incompatible-version')
	assert.match(failed.message, /不兼容/)
	assert.match(failed.message, /dsh 0\.2/)
	const pending = installItem('demo', { changed: false, application: 'failed', error: { code: 'operation-error', diagnostic: 'pnpm exit 1' }, pendingBuilds: ['esbuild', '@scope/native', 42, ''] })
	assert.equal(pending.status, 'failed')
	assert.deepEqual(pending.pendingBuilds, ['esbuild', '@scope/native'])
	assert.match(pending.message, /需要在界面确认允许构建脚本后重试/)
	assert.match(pending.message, /pnpm exit 1/)
	const malformed = installItem('demo', undefined)
	assert.equal(malformed.status, 'failed')
	assert.equal(malformed.code, 'operation-error')
	assert.deepEqual(malformed.pendingBuilds, [])
	// overridden：官方已持久化（可能被更高优先级覆盖）→ 仍算 installed，code 保留 overridden 与提示。
	const overridden = installItem('demo', { changed: true, application: 'overridden', bundle: 'demo-pkg', version: '1.2.3' })
	assert.equal(overridden.ok, true)
	assert.equal(overridden.status, 'installed')
	assert.equal(overridden.code, 'overridden')
	assert.match(overridden.message, /覆盖/)
})

test('cancelItem accepts the official {status} object and legacy strings; maps failed states to ok:false', () => {
	for (const input of [{ status: 'cancelled' }, 'cancelled']) {
		const r = cancelItem(input)
		assert.equal(r.ok, true)
		assert.equal(r.status, 'cancelled')
		assert.match(r.message, /取消/)
	}
	for (const status of ['too-late', 'not-running']) {
		for (const input of [{ status }, status]) {
			const r = cancelItem(input)
			assert.equal(r.ok, false)
			assert.equal(r.status, status)
			assert.ok(typeof r.message === 'string' && r.message.length > 0)
		}
	}
	assert.equal(cancelItem(null).status, 'failed')
	assert.equal(cancelItem({ status: 'bogus' }).ok, false)
	assert.equal(cancelItem(undefined).status, 'failed')
})
