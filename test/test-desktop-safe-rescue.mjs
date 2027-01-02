// 1.3.2-rc.2（C）：桌面安全救援 host 合同测试（真实 PluginManagerPro + Typert 编解码；官方 manager 用记录桩）。
// 覆盖：fixProfile 只经官方 setBundleEnabled 停用坏 bundle / 坏 patch 只给手动指引不写盘；
//       repairHarness 经官方 setPluginEnabled 隔离失败条目并保留 RESCUE_NEVER；
//       restartHarness 只返回手动指引（不 spawn、不 exit）；rescue=off / selfUpdate=off / packages=off 收紧；manager 缺失只读。
import assert from 'node:assert/strict'
import {readFileSync, writeFileSync, readdirSync} from 'node:fs'
import {join} from 'node:path'
import {openHost} from './dd13-host-fixture.mjs'
import {paths, savePolicy} from '../lib/dd13-config.mjs'

function makeStub(pc, options = {}) {
  const calls = []
  const manager = {
    calls,
    ownerEntryId: 'plugin-manager',
    profile: {name: pc.name, dir: pc.dir, installAnchor: pc.installAnchor},
    listBundles: async (o) => { calls.push(['listBundles', o]); return options.bundles ?? [] },
    listPlugins: async () => { calls.push(['listPlugins']); return [] },
    inspect: async (spec) => ({status: 'accepted', kind: 'registry', name: 'demo', version: '1.0.0', bundle: true, registry: null}),
    installBundle: async (spec, opts) => ({changed: true, application: 'applied', stage: 'enable', target: spec, bundle: 'demo', version: '1.0.0'}),
    removeBundle: async (name) => ({changed: true, application: 'applied', stage: 'remove', target: name}),
    updateBundle: async (name, version) => ({from: '1.0.0', to: version, step: 'install', result: {changed: true, application: 'applied'}}),
    setPluginEnabled: async (id, enabled) => {
      calls.push(['setPluginEnabled', id, enabled])
      if (options.setPluginEnabled) return options.setPluginEnabled(id, enabled)
      return {changed: true, application: 'restart-required', restartReason: 'no-hmr', stage: 'enable', target: id, enabled}
    },
    setBundleEnabled: async (name, enabled) => {
      calls.push(['setBundleEnabled', name, enabled])
      if (options.setBundleEnabled) return options.setBundleEnabled(name, enabled)
      return {changed: true, application: 'restart-required', restartReason: 'no-hmr', stage: 'enable', target: name, enabled}
    },
    listVersionExemptions: async () => ({exemptions: {}, warnings: []}),
    waitForInstall: async () => null,
    cancelInstall: async () => ({status: 'not-running'})
  }
  return manager
}

function writeManifest(dir, bundles, dependencies = {}) {
  writeFileSync(join(dir, 'package.json'), JSON.stringify({name: 'dd-sample', private: true, dependencies, dsh: {profile: {bundles}}}))
}
const read = (dir, name) => readFileSync(join(dir, name), 'utf8')
const backupsOf = (dir) => readdirSync(dir).filter((name) => name.includes('.rescue-bak-'))

// —— 1. fixProfile：坏的 bundle → 官方 setBundleEnabled(name,false)（stub 只记内存，不写盘） ——
{
  const h = openHost('desktop', pc => makeStub(pc), {entries: []})
  try {
    await h.host.dd.ready
    writeManifest(h.dir, ['broken-bundle-x'], {'broken-bundle-x': '1.0.0'})
    const beforeManifest = read(h.dir, 'package.json')
    const beforePatch = read(h.dir, 'cordis.patch.yml')
    const r = await h.rpc('fixProfile')
    // stub 不改盘 → verifyProfileNow 仍看到旧清单：ok 如实取「修复后的校验」= false，并明说还有残留。
    assert.equal(r.ok, false)
    assert.equal(r.actions[0].action, 'disable-bundle')
    assert.match(r.actions[0].detail, /官方委托/)
    assert.match(r.actions[0].detail, /broken-bundle-x/)
    assert.match(r.message, /仍有 1 项/)
    const call = h.manager.calls.find((c) => c[0] === 'setBundleEnabled')
    assert.deepEqual(call, ['setBundleEnabled', 'broken-bundle-x', false])
    assert.equal(h.manager.calls.some((c) => c[0] === 'removeBundle'), false, '不得用 removeBundle')
    assert.equal(read(h.dir, 'package.json'), beforeManifest, 'drydock 不直接写 package.json')
    assert.equal(read(h.dir, 'cordis.patch.yml'), beforePatch, 'drydock 不直接写 cordis.patch.yml')
    assert.deepEqual(backupsOf(h.dir), [], '不产生 drydock 的救援备份文件')
  } finally { h.close() }
}

// —— 2. fixProfile：官方确已持久化（stub 模拟官方改写清单）→ 复验 ok=true ——
{
  const h = openHost('desktop', pc => makeStub(pc, {
    setBundleEnabled: (name, enabled) => {
      const manifest = JSON.parse(read(h.dir, 'package.json'))
      manifest.dsh.profile.bundles = manifest.dsh.profile.bundles.filter((b) => b !== name)
      writeFileSync(join(h.dir, 'package.json'), JSON.stringify(manifest))
      return {changed: true, application: 'applied', stage: 'enable', target: name, enabled}
    }
  }), {entries: []})
  try {
    await h.host.dd.ready
    writeManifest(h.dir, ['broken-bundle-y'], {'broken-bundle-y': '1.0.0'})
    const patchBefore = read(h.dir, 'cordis.patch.yml')
    const r = await h.rpc('fixProfile')
    assert.equal(r.ok, true)
    assert.equal(r.actions[0].action, 'disable-bundle')
    assert.match(r.message, /已通过官方插件管理器修复/)
    assert.equal(read(h.dir, 'cordis.patch.yml'), patchBefore)
    assert.deepEqual(backupsOf(h.dir), [])
  } finally { h.close() }
}

// —— 3. fixProfile：坏的 cordis.patch.yml → 只给手动/离线指引，绝不写盘 ——
{
  const h = openHost('desktop', pc => makeStub(pc), {entries: []})
  try {
    await h.host.dd.ready
    const badPatch = '- [unclosed\n'
    writeFileSync(join(h.dir, 'cordis.patch.yml'), badPatch)
    const beforeManifest = read(h.dir, 'package.json')
    const r = await h.rpc('fixProfile')
    assert.equal(r.ok, false)
    const manual = r.actions.find((a) => a.action === 'manual-patch')
    assert.ok(manual !== undefined, '应给出 manual-patch 指引')
    assert.match(manual.detail, /dsh-drydock-boot --repair-only/)
    assert.match(manual.detail, /桌面形态不自动改写/)
    assert.match(r.message, /无法自动修复/)
    assert.equal(read(h.dir, 'cordis.patch.yml'), badPatch, '坏 patch 不得被改写/还原')
    assert.equal(read(h.dir, 'package.json'), beforeManifest)
    assert.equal(h.manager.calls.some((c) => c[0] === 'setBundleEnabled'), false)
    assert.deepEqual(backupsOf(h.dir), [])
  } finally { h.close() }
}

// —— 4. repairHarness：隔离失败条目、保留 RESCUE_NEVER、不写 patch 清单 ——
{
  const entries = [
    {id: 'e1', options: {id: 'bad-entry', name: 'bad-mod'}, disabled: false, fiber: {state: 3, error: 'boom'}},
    {id: 'e2', options: {id: 'webserver', name: 'web-runtime'}, disabled: false, fiber: {state: 3, error: 'boom-protected'}},
    {id: 'e3', options: {id: 'healthy-entry', name: 'healthy-mod'}, disabled: false, fiber: {state: 2}}
  ]
  const h = openHost('desktop', pc => makeStub(pc), {entries})
  try {
    await h.host.dd.ready
    const beforeManifest = read(h.dir, 'package.json')
    const beforePatch = read(h.dir, 'cordis.patch.yml')
    const r = await h.rpc('repairHarness')
    assert.ok(Array.isArray(r.actions))
    assert.equal(typeof r.restartCommand, 'string')
    assert.match(r.restartCommand, /系统托盘/)
    assert.ok(r.actions.some((a) => a.action === 'quarantine' && a.detail.includes('bad-entry')), '应隔离坏条目')
    assert.ok(r.actions.some((a) => a.action === 'skip' && a.detail.includes('webserver') && /保护条目/.test(a.detail)), 'RESCUE_NEVER 条目必须跳过并说明')
    assert.ok(r.actions.some((a) => a.action === 'clear-cache'))
    const enabledCalls = h.manager.calls.filter((c) => c[0] === 'setPluginEnabled')
    assert.deepEqual(enabledCalls, [['setPluginEnabled', 'e1', false]], '只禁用非保护失败条目（官方 setPluginEnabled(false)）')
    assert.equal(read(h.dir, 'package.json'), beforeManifest, '不写 profile 清单')
    assert.equal(read(h.dir, 'cordis.patch.yml'), beforePatch, '不写/不重置 cordis.patch.yml')
    assert.deepEqual(backupsOf(h.dir), [])
    assert.equal(typeof r.snapshot, 'object')
    assert.equal(r.snapshot.policy.form, 'desktop')
  } finally { h.close() }
}

// —— 5. restartHarness：桌面只返回手动指引（不 spawn、不 exit），之后宿主仍可用 ——
{
  const h = openHost('desktop', pc => makeStub(pc), {entries: []})
  try {
    await h.host.dd.ready
    const r = await h.rpc('restartHarness')
    assert.equal(r.accepted, false)
    assert.equal(r.manual, true)
    assert.match(r.message, /系统托盘退出后重新打开/)
    assert.match(r.message, /不会结束或拉起 Electron/)
    // 进程没退出、宿主还能继续响应只读 RPC。
    const view = await h.rpc('policyStatus')
    assert.equal(view.form, 'desktop')
    assert.equal(h.manager.calls.length, 0, 'restartHarness 不调用官方管理器')
  } finally { h.close() }
}

// —— 6. 策略门控：delegated 下 repair allow=true / engine 仍 false；rescue=off / selfUpdate=off / packages=off 收紧 ——
{
  const h = openHost('desktop', pc => makeStub(pc), {entries: []})
  try {
    await h.host.dd.ready
    const loc = paths(h.home, 'desktop')
    const view = await h.rpc('policyStatus')
    assert.equal(view.mode, 'delegated')
    assert.equal(view.capabilities.repair.allow, true)
    assert.equal(view.capabilities.selfUpdate.allow, true)
    assert.equal(view.capabilities.engine.allow, false)
    assert.equal(view.capabilities.engine.code, 'desktop')
    assert.equal(view.capabilities.local.allow, false)
    assert.equal(view.capabilities.market.allow, false)
    // 1.3.2-rc.3：桌面 delegated 下场景方案与委托/包能力同一套门控开放；市场仍 later。
    assert.equal(view.capabilities.scenarios.allow, true)
    assert.equal(view.capabilities.scenarios.code, 'ok')

    // rescue=off：repair 关闭 → fixProfile / repairHarness / quarantine 都被拒 'disabled'；restartHarness 只给指引仍可走。
    savePolicy(loc, 'profile', {rescue: 'off'})
    const rescueOff = await h.rpc('policyStatus')
    assert.equal(rescueOff.capabilities.repair.code, 'disabled')
    assert.equal(rescueOff.capabilities.quarantine.code, 'disabled')
    assert.equal(rescueOff.capabilities.delegate.allow, true)
    assert.equal(rescueOff.capabilities.selfUpdate.allow, true)
    assert.equal(rescueOff.capabilities.scenarios.allow, true, 'rescue=off 不收紧场景方案')
    await assert.rejects(h.host.fixProfile(), (e) => e.code === 'disabled')
    await assert.rejects(h.host.repairHarness(), (e) => e.code === 'disabled')
    await assert.rejects(h.host.quarantine(['e1']), (e) => e.code === 'disabled')
    const restartStill = await h.rpc('restartHarness')
    assert.equal(restartStill.manual, true)

    // selfUpdate=off：只关自更新（selfUpdateDecide / selfUpdatePrepare / selfUpdateTest），不关救援与安装。
    savePolicy(loc, 'profile', {rescue: 'auto', selfUpdate: 'off'}, {replace: true})
    const selfOff = await h.rpc('policyStatus')
    assert.equal(selfOff.capabilities.selfUpdate.code, 'disabled')
    assert.equal(selfOff.capabilities.repair.allow, true)
    assert.equal(selfOff.capabilities.delegate.allow, true)
    await assert.rejects(h.host.selfUpdateDecide('now'), (e) => e.code === 'disabled')
    await assert.rejects(h.host.selfUpdateDecide('later'), (e) => e.code === 'disabled')
    await assert.rejects(h.host.selfUpdatePrepare(), (e) => e.code === 'disabled')
    await assert.rejects(h.host.selfUpdateTest(), (e) => e.code === 'disabled')
    const fixedStill = await h.rpc('fixProfile')
    assert.equal(fixedStill.ok, true)

    // packages=off：delegate 关闭 → 安装 / 修复 / 重启全部拒绝 'disabled'。
    savePolicy(loc, 'profile', {selfUpdate: 'auto', packages: 'off'}, {replace: true})
    const packagesOff = await h.rpc('policyStatus')
    assert.equal(packagesOff.capabilities.delegate.code, 'disabled')
    assert.equal(packagesOff.capabilities.selfUpdate.code, 'disabled')
    await assert.rejects(h.host.installBundle('demo', {}), (e) => e.code === 'disabled')
    await assert.rejects(h.host.fixProfile(), (e) => e.code === 'disabled')
    await assert.rejects(h.host.repairHarness(), (e) => e.code === 'disabled')
    await assert.rejects(h.host.restartHarness(), (e) => e.code === 'disabled')
  } finally { h.close() }
}

// —— 7. manager 缺失 / 归属不符 → 只读，repair 也拒绝 'manager' ——
{
  for (const mode of ['missing', 'wrong-profile']) {
    const h = openHost('desktop', (pc) => {
      if (mode === 'missing') return undefined
      const m = makeStub(pc)
      m.profile = {...m.profile, name: 'web'}
      return m
    }, {entries: []})
    try {
      await h.host.dd.ready
      const view = await h.rpc('policyStatus')
      assert.equal(view.mode, 'read-only', mode)
      assert.equal(view.capabilities.repair.code, 'manager', mode)
      assert.equal(view.capabilities.selfUpdate.code, 'manager', mode)
      assert.equal(view.capabilities.engine.allow, false, mode)
      await assert.rejects(h.host.fixProfile(), (e) => e.code === 'manager', mode)
      await assert.rejects(h.host.repairHarness(), (e) => e.code === 'manager', mode)
      await assert.rejects(h.host.restartHarness(), (e) => e.code === 'manager', mode)
    } finally { h.close() }
  }
}

// —— 8. 队列内策略收紧（1.3.2-rc.2 修复）：fixProfile / quarantine 排队时 rescue 被收紧 → 轮到执行前被拒 'disabled' ——
{
  const h = openHost('desktop', pc => makeStub(pc), {entries: []})
  try {
    await h.host.dd.ready
    const loc = paths(h.home, 'desktop')
    // (a) fixProfile 已在队列里等（== 原来的 capability 已通过），期间 rescue=off → checkQueued 复查主题 'repair' 必须拒绝。
    let releaseQueue
    h.host.mutationTail = new Promise((r) => { releaseQueue = r })
    const queued = h.rpc('fixProfile')
    await new Promise((r) => setImmediate(r))
    savePolicy(loc, 'profile', {rescue: 'off'})
    releaseQueue()
    await assert.rejects(queued, (e) => e.code === 'disabled')
    assert.equal(h.manager.calls.filter((c) => c[0] === 'setBundleEnabled').length, 0, '排队后被收紧不得调用官方 setBundleEnabled')

    // (b) 恢复 auto 后再排一个 quarantine（原 capability 通过），排队期间再次 rescue=off → 主题 'quarantine' 被拒。
    savePolicy(loc, 'profile', {rescue: 'auto'}, {replace: true})
    let releaseQueue2
    h.host.mutationTail = new Promise((r) => { releaseQueue2 = r })
    const queuedQuarantine = h.rpc('quarantine', ['e1'])
    await new Promise((r) => setImmediate(r))
    savePolicy(loc, 'profile', {rescue: 'off'}, {replace: true})
    releaseQueue2()
    await assert.rejects(queuedQuarantine, (e) => e.code === 'disabled')
    assert.equal(h.manager.calls.filter((c) => c[0] === 'setPluginEnabled').length, 0, '排队后被收紧不得调用官方 setPluginEnabled')

    // 恢复后新请求照常放行（证明拒绝来自排队复查，而不是永久坏了）。
    savePolicy(loc, 'profile', {rescue: 'auto'}, {replace: true})
    const fixed = await h.rpc('fixProfile')
    assert.equal(fixed.ok, true)
  } finally { h.close() }
}

// —— 9. 启动前自检与 preflight 同口径：patch 里 disabled:true 的 bundle 不算问题（引擎会跳过它） ——
{
  const h = openHost('desktop', pc => makeStub(pc), {entries: []})
  try {
    await h.host.dd.ready
    writeManifest(h.dir, ['patch-disabled-missing-bundle'], {'patch-disabled-missing-bundle': '1.0.0'})
    writeFileSync(join(h.dir, 'cordis.patch.yml'), '- id: patch-disabled-missing-bundle\n  name: patch-disabled-missing-bundle\n  disabled: true\n')
    const callsBefore = JSON.stringify(h.manager.calls)
    const r = await h.rpc('verifyProfile')
    assert.equal(r.ok, true, '被 patch 禁用的不可解析 bundle 不应再报 issue（否则救援卡片误报「引擎将无法启动」）')
    assert.deepEqual(r.issues, [])
    assert.equal(JSON.stringify(h.manager.calls), callsBefore, 'verifyProfile 只读，不调官方管理器')
    // 没有 disabled:true 的同名 patch 行时仍报（防止无条件放行）
    writeFileSync(join(h.dir, 'cordis.patch.yml'), '[]\n')
    const bad = await h.rpc('verifyProfile')
    assert.equal(bad.ok, false)
    assert.equal(bad.issues[0].name, 'patch-disabled-missing-bundle')
  } finally { h.close() }
}

// —— 10. 官方 setBundleEnabled 拒停官方保护的 bundle（management-required）→ 给人工/离线指引，不绕过官方锁 ——
{
  const h = openHost('desktop', pc => makeStub(pc, {
    setBundleEnabled: (name, enabled) => ({changed: false, application: 'failed', stage: 'enable', target: name, enabled, error: {code: 'management-required', diagnostic: 'bundle carries plugin management'}})
  }), {entries: []})
  try {
    await h.host.dd.ready
    // 夹具用必然不可解析的假 bundle：不要用 @deepseek-ai/dsh-base —— 开发机全局 DSH 若自带 dsh-base（如 0.3.0-rc.5），
    // verifyProfileNow 会通过 npm 全局根把它判为可解析 → before.issues=[]，本段就测不到 management-required 分支
    // （基线 c399441 / 3771b16 在带全局 DSH 的本机上都因此失败）。官方 setBundleEnabled 仍返回 management-required 桩。
    writeManifest(h.dir, ['dd-locked-bundle'], {'dd-locked-bundle': '1.0.0'})
    const beforeManifest = read(h.dir, 'package.json')
    const beforePatch = read(h.dir, 'cordis.patch.yml')
    const r = await h.rpc('fixProfile')
    assert.equal(r.ok, false, '官方拒停后复验仍不通过，必须如实报告')
    assert.equal(r.actions.length, 1)
    assert.equal(r.actions[0].action, 'manual', 'management-required 应转为人工/离线修复指引，而不是含糊的「停用失败」')
    assert.match(r.actions[0].detail, /management-required/)
    assert.match(r.actions[0].detail, /官方保护|官方锁/)
    assert.equal(h.manager.calls.filter((c) => c[0] === 'setBundleEnabled').length, 1, '只尝试一次官方 setBundleEnabled，不重试、不绕过')
    assert.equal(read(h.dir, 'package.json'), beforeManifest, '不改写 package.json')
    assert.equal(read(h.dir, 'cordis.patch.yml'), beforePatch, '不改写 cordis.patch.yml')
  } finally { h.close() }
}

// —— 11. 桌面 resetToggles：一律拒绝且不写 cordis.patch.yml（原来只有 web 本地写路径） ——
{
  const h = openHost('desktop', pc => makeStub(pc), {entries: []})
  try {
    await h.host.dd.ready
    const userPatch = '# user patch\n- id: keep\n  name: some-mod\n  config:\n    x: 1\n'
    writeFileSync(join(h.dir, 'cordis.patch.yml'), userPatch)
    await assert.rejects(() => h.host.resetToggles(), (e) => e.code === 'desktop')
    assert.equal(read(h.dir, 'cordis.patch.yml'), userPatch, '桌面 resetToggles 不得改写 cordis.patch.yml')
    assert.equal(h.manager.calls.length, 0, '桌面 resetToggles 不调官方管理器、不写文件')
  } finally { h.close() }
}

// —— 12. 官方只读原因（listPlugins.readOnlyReason）：mkt-* 热挂载行 → skipped，不调 setPluginEnabled、不报 failed ——
{
  const entries = [
    {id: 'mkt-dsh-message-ops', options: {id: 'dsh-message-ops', name: '@240xu/dsh-message-ops'}, disabled: false, fiber: {state: 3, error: 'boom'}},
    {id: 'e-ok', options: {id: 'ok-entry', name: 'ok-mod'}, disabled: false, fiber: {state: 3, error: 'boom-ok'}}
  ]
  const h = openHost('desktop', pc => makeStub(pc), {entries})
  try {
    await h.host.dd.ready
    h.manager.listPlugins = async () => [
      {entryId: 'mkt-dsh-message-ops', enabled: true, readOnlyReason: 'unaddressable'},
      {entryId: 'e-ok', enabled: true}
    ]
    const beforePatch = read(h.dir, 'cordis.patch.yml')
    const beforeManifest = read(h.dir, 'package.json')
    // (a) setEnabled：只读条目 skipped（不再先调 setPluginEnabled 再收 failed unaddressable）
    const toggle = await h.rpc('setEnabled', 'mkt-dsh-message-ops', false)
    const toggleItem = toggle.items[0]
    assert.equal(toggleItem.status, 'skipped')
    assert.match(toggleItem.message, /没有可写的 profile 补丁目标/)
    assert.match(toggleItem.message, /mkt-\*|dshmarket/)
    assert.equal(h.manager.calls.some((c) => c[0] === 'setPluginEnabled'), false, '只读条目不得调用官方 setPluginEnabled')
    // (b) quarantine：同样 skipped，不调官方写接口
    const q = await h.rpc('quarantine', ['mkt-dsh-message-ops'])
    assert.equal(q.items[0].status, 'skipped')
    assert.match(q.items[0].message, /没有可写的 profile 补丁目标/)
    assert.equal(h.manager.calls.some((c) => c[0] === 'setPluginEnabled'), false)
    // (c) repairHarness：mkt-* 失败条目 skip 并说明原因；正常失败条目 e-ok 仍走官方 setPluginEnabled(false)
    const rep = await h.rpc('repairHarness')
    assert.ok(rep.actions.some((a) => a.action === 'skip' && /dsh-message-ops/.test(a.detail) && /没有可写的 profile 补丁目标/.test(a.detail)), 'repairHarness 对只读失败条目应给 skip 说明')
    const enabledCalls = h.manager.calls.filter((c) => c[0] === 'setPluginEnabled')
    assert.deepEqual(enabledCalls, [['setPluginEnabled', 'e-ok', false]], '只对可寻址条目调官方 setPluginEnabled')
    assert.ok(rep.actions.some((a) => a.action === 'quarantine' && /ok-entry/.test(a.detail)), '可寻址失败条目仍被官方委托隔离')
    assert.equal(read(h.dir, 'cordis.patch.yml'), beforePatch, '不直接写 cordis.patch.yml')
    assert.equal(read(h.dir, 'package.json'), beforeManifest, '不直接写 package.json')
  } finally { h.close() }
}

// —— 13. listPlugins 读不到时 fail-open 到官方 setPluginEnabled（官方自己会判，不因预检失败卡死） ——
{
  const entries = [{id: 'e-ok', options: {id: 'ok-entry', name: 'ok-mod'}, disabled: false, fiber: {state: 2}}]
  const h = openHost('desktop', pc => makeStub(pc), {entries})
  try {
    await h.host.dd.ready
    h.manager.listPlugins = async () => { throw new Error('listPlugins unavailable') }
    const r = await h.rpc('setEnabled', 'e-ok', false)
    assert.equal(r.items[0].status, 'restart-required')
    assert.deepEqual(h.manager.calls.filter((c) => c[0] === 'setPluginEnabled'), [['setPluginEnabled', 'e-ok', false]])
  } finally { h.close() }
}

console.log('PASS 1.3.2-rc.2 · desktop safe rescue host contract')
