// 1.3.2（P7）：桌面官方委托映射层（lib/dd13-desktop.mjs）的纯函数断言。
// 这里不启动 Cordis、不连网络：只验证官方 ChangeResult / PluginUpdateResult 翻译回 drydock 客户端形状。
import test from 'node:test'
import assert from 'node:assert/strict'
import {
	describeChange,
	describeManagementError,
	describeThrown,
	failedChange,
	hasDesktopManager,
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
