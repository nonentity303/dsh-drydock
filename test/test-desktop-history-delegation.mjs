#!/usr/bin/env node
// 1.3.2-rc.3：桌面委托的历史与一键撤销 host 合同（真实 PluginManagerPro + Typert 编解码 + 官方记录桩）。
// 覆盖：成功才记历史、持久化 official-steps 白名单、出线投影不泄露步骤、正反向官方调用、
// 包名/版本漂移拒绝误删、卸载重装、更新回退与失败自动恢复、豁免不自动重授、二次撤销与坏令牌拒绝。
import assert from 'node:assert/strict'
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {openHost} from './dd13-host-fixture.mjs'
import {hostedEntry, makeOfficialStub} from './dd13-delegation-stub.mjs'
import {isSafeExactVersion, isSafePackageName, normalizeOfficialUndoSteps} from '../lib/dd13-desktop.mjs'

const manifestText = (h) => readFileSync(join(h.dir, 'package.json'), 'utf8')
const sidecar = (h) => JSON.parse(readFileSync(join(h.dir, 'plugin-manager.json'), 'utf8'))
const callsTo = (h, name) => h.manager.calls.filter((call) => call[0] === name)

// —— 1. 条目启停 / 隔离 / 官方 bundle 开关都可撤销；wire 形状不泄露侧车步骤；重复撤销不二次调用 ——
{
  const entries = [hostedEntry('p1', 'demo-a'), hostedEntry('p2', 'demo-b')]
  const bundles = [{name: '@deepseek-ai/dsh-demo', enabled: false}]
  const h = openHost('desktop', (pc) => makeOfficialStub(pc, {entries, bundles}), {entries})
  try {
    const before = manifestText(h)
    assert.equal((await h.rpc('policyStatus')).capabilities.scenarios.allow, true)
    const off = await h.rpc('setEnabled', 'p1', false)
    assert.equal(off.items[0].status, 'restart-required')
    let history = (await h.rpc('operationHistory')).operations
    assert.equal(history.length, 1)
    assert.equal(history[0].action, 'setEnabled')
    assert.equal(history[0].undo.type, 'patch-state', 'wire schema 只接受既有 undo 类型')
    assert.deepEqual(history[0].undo.changes, [])
    assert.equal(Object.hasOwn(history[0].undo, 'steps'), false, 'sidecar steps 不出现在 RPC 结果')
    let disk = sidecar(h).history
    assert.equal(disk[0].undo.type, 'official-steps')
    assert.deepEqual(disk[0].undo.steps, [{op: 'set-plugin-enabled', entryId: 'p1', enabled: true}])
    assert.equal(JSON.stringify(disk[0].undo).includes(h.dir), false, '侧车不保存 profile 路径')
    const undone = await h.rpc('undoOperation', history[0].id)
    assert.equal(undone.ok, true)
    assert.equal(undone.snapshot.policy.mode, 'delegated')
    assert.deepEqual(callsTo(h, 'setPluginEnabled').at(-1), ['setPluginEnabled', 'p1', true])
    assert.equal(h.manager.plugins.get('p1').enabled, true)
    history = (await h.rpc('operationHistory')).operations
    assert.equal(history[0].undone, true)
    const count = h.manager.calls.length
    const twice = await h.rpc('undoOperation', history[0].id)
    assert.equal(twice.ok, false)
    assert.match(twice.message, /已撤销过/)
    assert.equal(h.manager.calls.length, count, '已撤销记录不能二次调用官方 manager')
    assert.equal(readFileSync(join(h.dir, 'plugin-manager.json'), 'utf8').length > 0, true)
    assert.equal(manifestText(h), before, '宿主/撤销均不直接写 profile 清单')

    const enabled = await h.rpc('officialSetBundleEnabled', '@deepseek-ai/dsh-demo', true)
    assert.equal(enabled.ok, true)
    assert.equal(h.manager.bundles.get('@deepseek-ai/dsh-demo').enabled, true)
    history = (await h.rpc('operationHistory')).operations
    assert.equal(history[0].action, 'officialSetBundleEnabled')
    assert.equal(history[0].undo.type, 'patch-state')
    assert.deepEqual(sidecar(h).history.at(-1).undo.steps, [{op: 'set-bundle-enabled', name: '@deepseek-ai/dsh-demo', enabled: false}])
    assert.equal((await h.rpc('undoOperation', history[0].id)).ok, true)
    assert.equal(h.manager.bundles.get('@deepseek-ai/dsh-demo').enabled, false)
    assert.deepEqual(callsTo(h, 'setBundleEnabled').at(-1), ['setBundleEnabled', '@deepseek-ai/dsh-demo', false])

    const q = await h.rpc('quarantine', ['p2'])
    assert.equal(q.items[0].status, 'disabled')
    assert.equal(h.manager.plugins.get('p2').enabled, false)
    history = (await h.rpc('operationHistory')).operations
    assert.equal(history[0].action, 'quarantine')
    assert.deepEqual(sidecar(h).history.at(-1).undo.steps, [{op: 'set-plugin-enabled', entryId: 'p2', enabled: true}])
    assert.equal((await h.rpc('undoOperation', history[0].id)).ok, true)
    assert.equal(h.manager.plugins.get('p2').enabled, true)

    // 版本豁免：只留历史，undo 为 null；无效撤销不得暗中重授风险豁免。
    const revoked = await h.rpc('officialSetVersionExemption', 'demo@1.0.0', '0.3.0-rc.5')
    assert.equal(revoked.ok, true)
    history = (await h.rpc('operationHistory')).operations
    assert.equal(history[0].action, 'officialSetVersionExemption')
    assert.equal(history[0].undo, null)
    const exemptionCalls = callsTo(h, 'setVersionExemption').length
    const no = await h.rpc('undoOperation', history[0].id)
    assert.equal(no.ok, false)
    assert.equal(callsTo(h, 'setVersionExemption').length, exemptionCalls)
    assert.equal(manifestText(h), before)
  } finally { h.close() }
}

// —— 2. 安装撤销只移除同包同版本；卸载撤销经官方重装；不可精确重装来源不假称可撤销 ——
{
  const entries = [hostedEntry('p1', 'demo-a')]
  const bundles = [
    {name: 'dsh-restore-demo', version: '1.4.2', enabled: true, availability: 'profile', official: false, optional: false, update: 'registry', removable: true},
    {name: 'dsh-local-demo', version: '1.0.0', enabled: true, availability: 'profile', official: false, optional: false, update: 'file', removable: true}
  ]
  const h = openHost('desktop', (pc) => makeOfficialStub(pc, {entries, bundles}), {entries})
  try {
    const before = manifestText(h)
    const installed = await h.rpc('installBundle', 'dsh-install-demo@1.2.3', {requestId: 'rc3-history-install'})
    assert.equal(installed.ok, true)
    assert.equal(installed.status, 'restart-required')
    assert.equal(h.manager.bundles.get('dsh-install-demo').installed, true)
    let history = (await h.rpc('operationHistory')).operations
    assert.equal(history[0].action, 'install')
    assert.equal(history[0].undo.type, 'patch-state')
    assert.deepEqual(sidecar(h).history.at(-1).undo.steps, [{op: 'remove-bundle', name: 'dsh-install-demo', version: '1.2.3'}])
    // 同包名被换成其它版本时拒绝撤销，不能拿旧记录误删新版。
    h.manager.bundles.get('dsh-install-demo').version = '1.99.0'
    const wrong = await h.rpc('undoOperation', history[0].id)
    assert.equal(wrong.ok, false)
    assert.match(wrong.message, /版本.*不一致|不一致.*版本/)
    assert.equal(callsTo(h, 'removeBundle').length, 0)
    assert.equal(h.manager.bundles.get('dsh-install-demo').version, '1.99.0')
    h.manager.bundles.get('dsh-install-demo').version = '1.2.3'
    const undoInstall = await h.rpc('undoOperation', history[0].id)
    assert.equal(undoInstall.ok, true)
    assert.deepEqual(callsTo(h, 'removeBundle').at(-1), ['removeBundle', 'dsh-install-demo'])
    assert.equal(h.manager.bundles.has('dsh-install-demo'), false)

    // 1.3.2：桌面委托卸载前同样必须有「同移除计划」的隔离卸载预演通过记录（host 硬闸门）。
    const gated = await h.rpc('uninstallPackages', ['dsh-restore-demo'], {cascade: false})
    assert.equal(gated.items[0].status, 'rehearsal-required')
    assert.equal(gated.items[0].code, 'rehearsal-required')
    assert.equal(h.manager.bundles.has('dsh-restore-demo'), true, '未预演不得经官方 removeBundle 卸载')
    h.host.recordUninstallRehearsalPass('dsh-restore-demo', ['dsh-restore-demo'])
    const removed = await h.rpc('uninstallPackages', ['dsh-restore-demo'], {cascade: false})
    assert.equal(removed.items[0].status, 'removed')
    assert.equal(h.manager.bundles.has('dsh-restore-demo'), false)
    history = (await h.rpc('operationHistory')).operations
    assert.equal(history[0].action, 'uninstall')
    assert.equal(history[0].undo.type, 'patch-state')
    assert.deepEqual(sidecar(h).history.at(-1).undo.steps, [{op: 'install-bundle', name: 'dsh-restore-demo', version: '1.4.2', enabled: true}])
    const undoRemove = await h.rpc('undoOperation', history[0].id)
    assert.equal(undoRemove.ok, true)
    let restored = h.manager.bundles.get('dsh-restore-demo')
    assert.equal(restored.version, '1.4.2')
    assert.equal(restored.enabled, true)
    const installCall = callsTo(h, 'installBundle').at(-1)
    assert.equal(installCall[1], 'dsh-restore-demo@1.4.2')
    assert.equal(installCall[2].saveExact, true)
    assert.equal(installCall[2].enabled, true)
    assert.deepEqual(installCall[2].expected, {name: 'dsh-restore-demo', version: '1.4.2'})

    h.host.recordUninstallRehearsalPass('dsh-local-demo', ['dsh-local-demo'])
    const local = await h.rpc('uninstallPackages', ['dsh-local-demo'], {cascade: false})
    assert.equal(local.items[0].status, 'removed')
    history = (await h.rpc('operationHistory')).operations
    assert.equal(history[0].action, 'uninstall')
    assert.equal(history[0].undo, null, 'file 来源不可经官方精确重装，不能提供一键撤销')
    assert.equal(sidecar(h).history.at(-1).undo, null)
    assert.equal((await h.rpc('undoOperation', history[0].id)).ok, false)
    assert.equal(h.manager.bundles.has('dsh-local-demo'), false)
    assert.equal(manifestText(h), before)
  } finally { h.close() }
}

// —— 3. 更新回退：旧版安装失败时自动恢复新版并报失败；记录不标已撤销，可重试成功 ——
{
  const entries = [hostedEntry('p1', 'dsh-update-demo')]
  const options = {
    entries,
    bundles: [{name: 'dsh-update-demo', version: '1.0.0', enabled: true, availability: 'profile', official: false, optional: false, update: 'registry', removable: true}]
  }
  const h = openHost('desktop', (pc) => makeOfficialStub(pc, options), {entries})
  try {
    const pkgDir = join(h.dir, 'node_modules', 'dsh-update-demo')
    mkdirSync(pkgDir, {recursive: true})
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({name: 'dsh-update-demo', version: '1.0.0'}), 'utf8')
    const manifestBefore = manifestText(h)
    // 预演凭据仍由 host 的硬闸门把关；这里不需要 spawn/联网。
    h.host.desktopLatestTarget = async () => ({version: '1.2.0', reason: 'ok'})
    assert.equal((await h.host.update(['dsh-update-demo'])).items[0].code, 'rehearsal-required')
    assert.equal(callsTo(h, 'updateBundle').length, 0)
    h.host.modShadowPasses.set('dsh-update-demo', {version: '1.2.0', at: Date.now()})
    const updated = await h.rpc('update', ['dsh-update-demo'])
    assert.equal(updated.items[0].status, 'updated')
    assert.equal(h.manager.bundles.get('dsh-update-demo').version, '1.2.0')
    let history = (await h.rpc('operationHistory')).operations
    assert.equal(history[0].action, 'update')
    assert.equal(history[0].undo.type, 'patch-state')
    assert.deepEqual(sidecar(h).history.at(-1).undo.steps, [{op: 'replace-version', name: 'dsh-update-demo', from: '1.2.0', to: '1.0.0', enabled: true}])

    options.installBundle = async (spec) => spec.endsWith('@1.0.0')
      ? {changed: false, application: 'failed', stage: 'install', target: spec, error: {code: 'install-failed', diagnostic: '模拟旧版恢复失败'}}
      : undefined
    const failedUndo = await h.rpc('undoOperation', history[0].id)
    assert.equal(failedUndo.ok, false)
    assert.match(failedUndo.message, /恢复更新后的 1\.2\.0/)
    assert.equal(h.manager.bundles.get('dsh-update-demo').version, '1.2.0', '旧版没装上时应恢复新版而不是消失')
    assert.equal(h.manager.bundles.get('dsh-update-demo').enabled, true)
    assert.equal((await h.rpc('operationHistory')).operations[0].undone, false)
    assert.equal(callsTo(h, 'updateBundle').length, 1, '撤销绝不调用官方拒绝降级的 updateBundle')

    delete options.installBundle
    const retry = await h.rpc('undoOperation', history[0].id)
    assert.equal(retry.ok, true)
    assert.equal(h.manager.bundles.get('dsh-update-demo').version, '1.0.0')
    assert.equal(h.manager.bundles.get('dsh-update-demo').enabled, true)
    assert.deepEqual(callsTo(h, 'removeBundle').at(-1), ['removeBundle', 'dsh-update-demo'])
    assert.equal(callsTo(h, 'installBundle').at(-1)[1], 'dsh-update-demo@1.0.0')
    assert.equal(callsTo(h, 'updateBundle').length, 1)
    assert.equal((await h.rpc('operationHistory')).operations[0].undone, true)
    assert.equal(manifestText(h), manifestBefore, '回退全程只经官方 manager，不直接改 profile 清单')
  } finally { h.close() }
}

// —— 4. 坏侧车令牌 / 未知记录 / 旧本地 undo 类型在桌面一律安全拒绝，不委派给 pnpm 或文件操作 ——
{
  assert.equal(normalizeOfficialUndoSteps([]), null)
  assert.equal(normalizeOfficialUndoSteps([{op: 'run-pnpm', name: 'demo', version: '1.0.0'}]), null)
  assert.equal(normalizeOfficialUndoSteps([{op: 'set-bundle-enabled', name: 'demo', enabled: true, extra: 'x'}]), null, '多带字段必须整体拒绝')
  assert.equal(normalizeOfficialUndoSteps([{op: 'install-bundle', name: '../../evil', version: '1.0.0', enabled: true}]), null)
  assert.equal(normalizeOfficialUndoSteps([{op: 'install-bundle', name: 'demo', version: '^1.0.0', enabled: true}]), null)
  assert.equal(normalizeOfficialUndoSteps([{op: 'set-plugin-enabled', entryId: 'p1\n', enabled: false}]), null)
  assert.equal(isSafePackageName('@scope/demo'), true)
  assert.equal(isSafePackageName('../demo'), false)
  assert.equal(isSafeExactVersion('1.2.3-rc.1+build.4'), true)
  assert.equal(isSafeExactVersion('latest'), false)
  const entries = [hostedEntry('p1', 'demo-a')]
  const h = openHost('desktop', (pc) => makeOfficialStub(pc, {entries}), {entries})
  try {
    const before = manifestText(h)
    const missing = await h.rpc('undoOperation', 'not-a-record')
    assert.equal(missing.ok, false)
    assert.match(missing.message, /未找到/)
    h.host.sidecar.history.unshift({
      id: 'forged-rc3', at: new Date().toISOString(), action: 'install', label: '伪造记录', detail: '', result: 'ok', undone: false,
      undo: {type: 'official-steps', steps: [{op: 'remove-bundle', name: '../../evil', version: '1.0.0'}]}
    })
    h.host.sidecar.history.unshift({
      id: 'legacy-local', at: new Date().toISOString(), action: 'setEnabled', label: '旧记录', detail: '', result: 'ok', undone: false,
      undo: {type: 'patch-state', manifest: null, patch: null, packageName: null, spec: null, changes: [{configId: 'demo-a', moduleName: 'demo-a', enabled: false}]}
    })
    assert.equal(h.manager.calls.length, 0)
    const forged = await h.rpc('undoOperation', 'forged-rc3')
    assert.equal(forged.ok, false)
    assert.match(forged.message, /撤销步骤/)
    const legacy = await h.rpc('undoOperation', 'legacy-local')
    assert.equal(legacy.ok, false)
    assert.match(legacy.message, /没有可由官方插件管理器执行/)
    assert.equal(h.manager.calls.length, 0, '坏令牌或旧本地路径均不得调用官方 manager / pnpm')
    assert.equal(manifestText(h), before)
  } finally { h.close() }
}
console.log('PASS 1.3.2-rc.3 · desktop history / undo delegation')
