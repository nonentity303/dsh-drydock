#!/usr/bin/env node
// test/test-desktop-update-rehearsal.mjs — 1.3.2-rc.2（delegated 预演）：桌面委托更新「先隔离预演、通过才更新」的 host 合同。
// 覆盖：
//   1) 桌面 delegated 下 modShadowTest / modShadowTestStatus 可用（capability delegate 放行），且预演目标版本与
//      desktopLatestTarget（真正 update 要装的版本）同源 —— 不回落到已装版本；
//   2) host 侧硬闸门：没有「同包 + 同版本 + 未过期」的预演通过记录就拒绝 update
//      （status=failed / code=rehearsal-required，不调用官方 updateBundle）；
//   3) 预演 pass 后 update 才走官方 updateBundle；成功后凭据被消耗（同一凭据不能再放行下一次）；
//   4) 预演版本与本次要装版本不一致 / 记录已过期 → 拒绝（不调用 updateBundle）；
//   5) 预演失败不登记凭据；
//   6) 组合预演（数组）登记全部目标包的目标版本（批量语义）；
//   7) 官方 manager 缺失时 modShadowTest 仍被总闸拒绝（code manager），没有绕过能力门控；
//   8) web 形态的目标版本解析保持原样（缓存缺失时回落已装版本 —— 本修复只影响 desktop）。
// 用法：node test/test-desktop-update-rehearsal.mjs（纯 node + 假 ctx/fixture；不 spawn、不触网 —— 隔离预演本身被桩替换）
import assert from 'node:assert/strict'
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {openHost} from './dd13-host-fixture.mjs'

const entry = (id, configId) => ({id, options: {id: configId, name: configId}, disabled: false, fiber: {state: 2}})

function officialStub(pc, options = {}) {
  const calls = []
  const manager = {
    calls,
    ownerEntryId: 'plugin-manager',
    profile: {name: pc.name, dir: pc.dir, installAnchor: pc.installAnchor},
    listBundles: async (opts) => { calls.push(['listBundles', opts]); return options.bundles ?? [] },
    listPlugins: async () => [],
    inspect: async () => ({ok: true}),
    installBundle: async (...a) => { calls.push(['installBundle', ...a]); return {changed: true, application: 'applied'} },
    removeBundle: async (name) => { calls.push(['removeBundle', name]); return {changed: true, application: 'applied'} },
    updateBundle: async (name, version) => {
      calls.push(['updateBundle', name, version])
      if (options.updateBundle) return options.updateBundle(name, version)
      return {from: '1.0.0', to: version, step: 'install', result: {changed: true, application: 'restart-required', restartReason: 'no-hmr'}}
    },
    setPluginEnabled: async (id, enabled) => { calls.push(['setPluginEnabled', id, enabled]); return {changed: true, application: 'restart-required', restartReason: 'no-hmr'} },
    setBundleEnabled: async (name, enabled) => { calls.push(['setBundleEnabled', name, enabled]); return {changed: true, application: 'applied'} },
    setVersionExemption: async (...a) => { calls.push(['setVersionExemption', ...a]); return {changed: true, application: 'applied'} },
    listVersionExemptions: async () => ({exemptions: {}, warnings: []}),
    waitForInstall: async () => {},
    cancelInstall: async () => {}
  }
  return manager
}

/** 在 profile 里放一个已装包（packageInfoOf 读 node_modules/<name>/package.json）。 */
function installPackage(dir, name, version) {
  const pkgDir = join(dir, 'node_modules', ...name.split('/'))
  mkdirSync(pkgDir, {recursive: true})
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({name, version}), 'utf8')
}

/** 桌面 host：装 demo@1.0.0；目标版本固定为 1.2.0（desktopLatestTarget 注入，不触网）。 */
function makeDesktopHost(packages = {demo: '1.0.0'}, latest = {demo: '1.2.0'}) {
  const h = openHost('desktop', (pc) => officialStub(pc), {entries: [entry('p1', 'demo')]})
  const manifestPath = join(h.dir, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  manifest.dependencies = Object.fromEntries(Object.keys(packages).map((name) => [name, '^1.0.0']))
  writeFileSync(manifestPath, JSON.stringify(manifest), 'utf8')
  for (const [name, version] of Object.entries(packages)) installPackage(h.dir, name, version)
  h.host.profileDeps = manifest.dependencies
  h.host.desktopLatestTarget = async (name) => ({version: typeof latest[name] === 'string' ? latest[name] : null, reason: 'ok'})
  // 预演前的版本范围裁决要打 registry：这里直接放行（本测试不验证它；真实流程见 test-update-gate）。
  h.host.shadowPreflightRefusals = async () => ({refusals: [], warnings: []})
  return h
}

/** 替换真正会 spawn 的预演跑批体：模拟 runShadowBootTest 的 pass/fail 收敛与凭据登记。 */
function stubShadow(h, {pass = true} = {}) {
  const runs = []
  h.host.runShadowBootTest = function (state, spec, options, logTag, specs, fullDeps, rehearsed) {
    runs.push({spec, logTag, specs, fullDeps, rehearsed})
    return Promise.resolve().then(() => {
      state.state = pass ? 'pass' : 'fail'
      state.ok = pass
      state.phase = pass ? 'cleanup' : 'install'
      state.reason = pass ? null : '模拟：隔离预演失败'
      // 与真实 runShadowBootTest 同口径：只有 pass 才登记（失败不登记）。
      if (pass) this.recordModShadowPasses(rehearsed)
      state.finishedAt = new Date().toISOString()
    })
  }
  return runs
}

/** 轮询 modShadowTestStatus 直到离开 running（最多 2s）。 */
async function waitShadow(h, name) {
  const deadline = Date.now() + 2000
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 5))
    const status = await h.rpc('modShadowTestStatus', name)
    if (status.state !== 'running' || Date.now() > deadline) return status
  }
}

// —— 1. 桌面 delegated 下 modShadowTest 可用，目标版本与真正更新同源（不用已装版本） ——
{
  const h = makeDesktopHost()
  try {
    const view = await h.rpc('policyStatus')
    assert.equal(view.form, 'desktop')
    assert.equal(view.capabilities.delegate.allow, true)
    const runs = stubShadow(h, {pass: true})
    const started = await h.rpc('modShadowTest', 'demo', null)
    assert.equal(started.packageName, 'demo')
    assert.equal(started.state, 'running')
    assert.equal(started.spec, 'demo@1.2.0', '预演目标应是 desktopLatestTarget 解析到的新版本，而不是已装 1.0.0')
    const status = await waitShadow(h, 'demo')
    assert.equal(status.state, 'pass')
    assert.equal(runs.length, 1)
    assert.equal(runs[0].spec, 'demo@1.2.0')
    assert.equal(runs[0].logTag, 'modShadowTest')
    assert.deepEqual(runs[0].rehearsed, [{name: 'demo', version: '1.2.0'}])
    assert.equal(h.host.modShadowPasses.get('demo')?.version, '1.2.0')
  } finally { h.close() }
}

// —— 2. host 硬闸门：未预演拒绝；预演 pass 后官方 updateBundle 才被调用；凭据一次性 ——
{
  const h = makeDesktopHost()
  try {
    stubShadow(h, {pass: true})
    // 走一次真实 Typert RPC：客户端能看到的字段只有 packageName/status/message/installedVersion/latestVersion，
    // 其中 message 必须明说「未通过隔离预演」（code 不进 RPC 结果 schema，所以下面用 host 直调再核 code）。
    const beforeRpc = await h.rpc('update', ['demo'])
    assert.equal(beforeRpc.items[0].status, 'failed')
    assert.equal(beforeRpc.items[0].packageName, 'demo')
    assert.match(beforeRpc.items[0].message, /未通过隔离预演/)
    const before = await h.host.update(['demo'])
    assert.equal(before.items[0].packageName, 'demo')
    assert.equal(before.items[0].status, 'failed')
    assert.equal(before.items[0].code, 'rehearsal-required')
    assert.match(before.items[0].message, /未通过隔离预演/)
    assert.equal(h.manager.calls.filter((c) => c[0] === 'updateBundle').length, 0, '未预演不得调用官方 updateBundle')

    await h.rpc('modShadowTest', 'demo', null)
    assert.equal((await waitShadow(h, 'demo')).state, 'pass')
    const done = await h.host.update(['demo'])
    assert.equal(done.items[0].status, 'updated')
    assert.equal(done.items[0].installedVersion, '1.2.0')
    const updates = h.manager.calls.filter((c) => c[0] === 'updateBundle')
    assert.equal(updates.length, 1)
    assert.deepEqual(updates[0], ['updateBundle', 'demo', '1.2.0'])
    assert.equal(h.host.modShadowPasses.has('demo'), false, '更新成功后预演凭据应被消耗')

    const again = await h.host.update(['demo'])
    assert.equal(again.items[0].status, 'failed')
    assert.equal(again.items[0].code, 'rehearsal-required', '已消耗的凭据不得再放行下一次更新')
    assert.equal(h.manager.calls.filter((c) => c[0] === 'updateBundle').length, 1)
  } finally { h.close() }
}

// —— 3. 预演版本与本次要装版本不一致 / 记录过期 → 拒绝 ——
{
  const h = makeDesktopHost()
  try {
    stubShadow(h, {pass: true})
    await h.rpc('modShadowTest', 'demo', null)
    assert.equal((await waitShadow(h, 'demo')).state, 'pass')
    assert.equal(h.host.modShadowPasses.get('demo')?.version, '1.2.0')

    // 预演后 registry 又发布了 1.3.0：预演的是 1.2.0，不能放行 1.3.0。
    h.host.desktopLatestTarget = async () => ({version: '1.3.0', reason: 'ok'})
    const mismatch = await h.host.update(['demo'])
    assert.equal(mismatch.items[0].status, 'failed')
    assert.equal(mismatch.items[0].code, 'rehearsal-required')
    assert.match(mismatch.items[0].message, /通过的是 1\.2\.0，本次要装的是 1\.3\.0/)
    assert.equal(h.manager.calls.filter((c) => c[0] === 'updateBundle').length, 0)

    // 同版本但记录过期（TTL 之外）→ 拒绝。
    h.host.desktopLatestTarget = async () => ({version: '1.2.0', reason: 'ok'})
    h.host.modShadowPasses.set('demo', {version: '1.2.0', at: Date.now() - (h.host.modShadowPassTtlMs + 1000)})
    const expired = await h.host.update(['demo'])
    assert.equal(expired.items[0].status, 'failed')
    assert.equal(expired.items[0].code, 'rehearsal-required')
    assert.match(expired.items[0].message, /预演记录已过期/)
    assert.equal(h.manager.calls.filter((c) => c[0] === 'updateBundle').length, 0)
  } finally { h.close() }
}

// —— 4. 预演失败不登记凭据；update 仍被拒 ——
{
  const h = makeDesktopHost()
  try {
    const runs = stubShadow(h, {pass: false})
    await h.rpc('modShadowTest', 'demo', null)
    const status = await waitShadow(h, 'demo')
    assert.equal(status.state, 'fail')
    assert.match(status.reason, /模拟：隔离预演失败/)
    assert.equal(runs.length, 1)
    assert.equal(h.host.modShadowPasses.has('demo'), false, '失败预演不得登记凭据')
    const blocked = await h.host.update(['demo'])
    assert.equal(blocked.items[0].status, 'failed')
    assert.equal(blocked.items[0].code, 'rehearsal-required')
    assert.equal(h.manager.calls.filter((c) => c[0] === 'updateBundle').length, 0)
  } finally { h.close() }
}

// —— 5. 组合预演（数组）登记全部目标包；随后批量 update 才能通过官方 updateBundle ——
{
  const h = makeDesktopHost({demo: '1.0.0', 'demo-two': '1.0.0'}, {demo: '1.2.0', 'demo-two': '2.0.0'})
  try {
    const runs = stubShadow(h, {pass: true})
    const started = await h.rpc('modShadowTest', ['demo', 'demo-two'], null)
    assert.equal(started.state, 'running')
    assert.match(started.spec, /demo@1\.2\.0/)
    assert.match(started.spec, /demo-two@2\.0\.0/)
    const status = await waitShadow(h, '__combined__')
    assert.equal(status.state, 'pass')
    assert.deepEqual(runs[0].specs, ['demo@1.2.0', 'demo-two@2.0.0'])
    assert.deepEqual(runs[0].rehearsed, [{name: 'demo', version: '1.2.0'}, {name: 'demo-two', version: '2.0.0'}])
    assert.equal(h.host.modShadowPasses.get('demo')?.version, '1.2.0')
    assert.equal(h.host.modShadowPasses.get('demo-two')?.version, '2.0.0')

    const done = await h.rpc('update', ['demo', 'demo-two'])
    assert.deepEqual(done.items.map((item) => item.status), ['updated', 'updated'])
    const updates = h.manager.calls.filter((c) => c[0] === 'updateBundle')
    assert.deepEqual(updates, [['updateBundle', 'demo', '1.2.0'], ['updateBundle', 'demo-two', '2.0.0']])
    assert.equal(h.host.modShadowPasses.has('demo'), false)
    assert.equal(h.host.modShadowPasses.has('demo-two'), false)
  } finally { h.close() }
}

// —— 6. 官方 manager 缺失：delegated 不成立 → modShadowTest 仍被能力总闸拒绝（code manager），不进入执行体 ——
{
  const h = openHost('desktop')
  try {
    const view = await h.rpc('policyStatus')
    assert.equal(view.capabilities.delegate.allow, false)
    assert.equal(view.capabilities.delegate.code, 'manager')
    await assert.rejects(async () => h.rpc('modShadowTest', 'demo', null), (error) => error.code === 'manager')
  } finally { h.close() }
}

// —— 7. web 形态不回归：目标版本解析保持旧口径（缓存缺失回落已装版本），不调用 desktopLatestTarget ——
{
  const h = openHost('web', undefined, {entries: [entry('p1', 'demo')]})
  try {
    const manifestPath = join(h.dir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies = {demo: '^1.0.0'}
    writeFileSync(manifestPath, JSON.stringify(manifest), 'utf8')
    installPackage(h.dir, 'demo', '1.0.0')
    h.host.profileDeps = manifest.dependencies
    let desktopTargetCalled = 0
    h.host.desktopLatestTarget = async () => { desktopTargetCalled += 1; return {version: '9.9.9', reason: 'ok'} }
    h.host.shadowPreflightRefusals = async () => ({refusals: [], warnings: []})
    const runs = stubShadow(h, {pass: true})
    await h.host.modShadowTest('demo', null)
    const status = await waitShadow(h, 'demo')
    assert.equal(status.state, 'pass')
    assert.equal(runs[0].spec, 'demo@1.0.0', 'web 形态缓存缺失仍回落已装版本（旧行为）')
    assert.equal(desktopTargetCalled, 0, 'web 形态不应走 desktop 的版本解析')
  } finally { h.close() }
}

console.log('PASS 1.3.2-rc.2 · desktop delegated update rehearsal host contract')
