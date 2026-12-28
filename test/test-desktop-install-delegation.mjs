// 1.3.2-rc.2（A）：桌面包安装委托 host 合同测试（真实 PluginManagerPro + Typert 编解码；官方 manager 用记录桩）。
// 覆盖：inspectInstall / installBundle / cancelInstall 的映射、参数白名单与透传、路径归一化、
//       错误/取消/待批准构建脚本、web 与无 manager 的拒绝、锁拒绝、取消不被安装队列阻塞、不直接改 profile。
import assert from 'node:assert/strict'
import {readFileSync, writeFileSync, unlinkSync} from 'node:fs'
import {join, resolve} from 'node:path'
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
    inspect: async (spec) => {
      calls.push(['inspect', spec])
      if (options.inspect) return options.inspect(spec)
      return {status: 'accepted', kind: 'registry', name: 'demo', version: '1.2.0', description: 'demo plugin', bundle: true, registry: null}
    },
    installBundle: async (spec, opts) => {
      calls.push(['installBundle', spec, opts])
      if (options.installBundle) return options.installBundle(spec, opts)
      return {changed: true, application: 'applied', stage: 'enable', target: 'demo', bundle: 'demo', version: '1.2.0'}
    },
    removeBundle: async (name) => { calls.push(['removeBundle', name]); return {changed: true, application: 'applied', stage: 'remove', target: name} },
    updateBundle: async (...a) => { calls.push(['updateBundle', ...a]); return {from: '1.0.0', to: a[1], step: 'install', result: {changed: true, application: 'applied'}} },
    setPluginEnabled: async (...a) => { calls.push(['setPluginEnabled', ...a]); return {changed: true, application: 'applied', stage: 'enable', target: a[0]} },
    setBundleEnabled: async (...a) => { calls.push(['setBundleEnabled', ...a]); return {changed: true, application: 'applied', stage: 'enable', target: a[0]} },
    listVersionExemptions: async () => ({exemptions: {}, warnings: []}),
    waitForInstall: async () => null,
    cancelInstall: async (id) => {
      calls.push(['cancelInstall', id])
      if (options.cancelInstall) return options.cancelInstall(id)
      return {status: 'cancelled'}
    }
  }
  return manager
}

const delay = (ms = 5) => new Promise((r) => setTimeout(r, ms))

// —— 1. 正常安装：白名单 options 透传、相对路径按 profile 目录归一化、缓存/依赖重读、不直接改 profile ——
{
  const h = openHost('desktop', pc => makeStub(pc), {entries: []})
  try {
    const waitReady = h.host.dd.ready
    await waitReady
    const before = readFileSync(join(h.dir, 'package.json'), 'utf8')
    const invalid = []
    h.host.officialCache = {invalidate: (why) => invalid.push(why)}
    h.host.profileDeps = {'__stale__': '0.0.0'}
    const absTgz = resolve(h.dir, 'fixtures', 'demo-plugin.tgz')
    const res = await h.rpc('installBundle', './fixtures/demo-plugin.tgz', {
      requestId: 'req-1', approvedBuilds: ['esbuild'], registry: 'https://registry.example.invalid', saveExact: true, enabled: true
    })
    assert.equal(res.ok, true)
    assert.equal(res.status, 'installed')
    assert.equal(res.code, 'applied')
    assert.equal(res.packageName, 'demo')
    assert.equal(res.version, '1.2.0')
    assert.deepEqual(res.pendingBuilds, [])
    assert.match(res.message, /已安装 demo@1\.2\.0/)
    const last = h.manager.calls.filter(c => c[0] === 'installBundle').at(-1)
    assert.equal(last[1], absTgz, '相对路径应按 profile 目录解析成绝对路径')
    assert.deepEqual(last[2], {requestId: 'req-1', approvedBuilds: ['esbuild'], registry: 'https://registry.example.invalid', saveExact: true, enabled: true})
    assert.ok(invalid.includes('desktop install'), '成功安装应失效官方缓存')
    assert.ok(!Object.hasOwn(h.host.profileDeps, '__stale__'), '成功安装应重读 profileDeps')
    // 白名单：expected / 未登记字段不得透传给官方 installBundle
    const res2 = await h.host.installBundle('demo', {requestId: 'req-2', approvedBuilds: ['esbuild'], expected: {name: 'demo', version: '1.0.0'}, extra: 'x'})
    assert.equal(res2.status, 'installed')
    const last2 = h.manager.calls.filter(c => c[0] === 'installBundle').at(-1)
    assert.deepEqual(last2[2], {requestId: 'req-2', approvedBuilds: ['esbuild']})
    assert.equal(readFileSync(join(h.dir, 'package.json'), 'utf8'), before, 'host 不直接改 profile 清单')
    // inspectInstall：accepted，且同样归一化路径
    const acc = await h.rpc('inspectInstall', './fixtures/demo-plugin')
    assert.equal(acc.ok, true)
    assert.equal(acc.status, 'accepted')
    assert.equal(acc.spec, resolve(h.dir, 'fixtures', 'demo-plugin'))
    assert.equal(acc.name, 'demo')
    assert.equal(acc.version, '1.2.0')
    assert.equal(acc.description, 'demo plugin')
    assert.equal(acc.bundle, true)
    assert.equal(h.manager.calls.filter(c => c[0] === 'inspect').at(-1)[1], resolve(h.dir, 'fixtures', 'demo-plugin'))
    assert.equal(readFileSync(join(h.dir, 'package.json'), 'utf8'), before)
  } finally { h.close() }
}

// —— 2. inspectInstall：refused / error / 空与 - 开头不调官方 ——
{
  let mode = 'accepted'
  const h = openHost('desktop', pc => makeStub(pc, {
    inspect: () => {
      if (mode === 'refused') return {status: 'refused', problem: 'not-a-bundle', reason: 'demo declares no dsh.bundle'}
      if (mode === 'throw') throw new Error('registry timeout')
      if (mode === 'weird') return {status: 'nonsense'}
      return {status: 'accepted', kind: 'registry', name: 'demo', version: '2.0.0', description: 'd', bundle: false, registry: null}
    }
  }))
  try {
    const accepted = await h.rpc('inspectInstall', 'demo@2.0.0')
    assert.equal(accepted.status, 'accepted')
    assert.equal(accepted.version, '2.0.0')
    assert.equal(accepted.bundle, false)
    mode = 'refused'
    const refused = await h.rpc('inspectInstall', 'demo')
    assert.equal(refused.ok, false)
    assert.equal(refused.status, 'refused')
    assert.equal(refused.problem, 'not-a-bundle')
    assert.match(refused.message, /不是可安装的 DSH 插件/)
    assert.match(refused.message, /demo declares no dsh\.bundle/)
    assert.equal(refused.reason, 'demo declares no dsh.bundle')
    mode = 'throw'
    const errored = await h.rpc('inspectInstall', 'demo')
    assert.equal(errored.ok, false)
    assert.equal(errored.status, 'error')
    assert.match(errored.message, /registry timeout/)
    mode = 'weird'
    const weird = await h.rpc('inspectInstall', 'demo')
    assert.equal(weird.ok, false)
    assert.equal(weird.status, 'error')
    // 空 / - 开头：不调官方 inspect，直接 refused + invalid-spec
    const inspectCalls = h.manager.calls.filter(c => c[0] === 'inspect').length
    const empty = await h.rpc('inspectInstall', '   ')
    assert.equal(empty.ok, false)
    assert.equal(empty.status, 'refused')
    assert.equal(empty.problem, 'invalid-spec')
    assert.equal(empty.spec, '')
    const dash = await h.rpc('inspectInstall', '--registry=evil')
    assert.equal(dash.ok, false)
    assert.equal(dash.status, 'refused')
    assert.equal(dash.problem, 'invalid-spec')
    assert.equal(h.manager.calls.filter(c => c[0] === 'inspect').length, inspectCalls, '空/- 开头不得调用官方 inspect')
  } finally { h.close() }
}

// —— 3. installBundle 各结果路径：restart-required / failed(code+diagnostic) / thrown / cancelled / malformed / pendingBuilds 批准重试 ——
{
  let handler = async () => ({changed: true, application: 'restart-required', restartReason: 'no-hmr', bundle: 'demo', version: '2.0.0'})
  const h = openHost('desktop', pc => makeStub(pc, {installBundle: (spec, opts) => handler(spec, opts)}))
  try {
    const invalid = []
    h.host.officialCache = {invalidate: (why) => invalid.push(why)}
    let r = await h.rpc('installBundle', 'demo', {})
    assert.equal(r.status, 'restart-required')
    assert.equal(r.ok, true)
    assert.equal(r.code, 'restart-required')
    assert.match(r.message, /重启桌面应用后生效/)
    assert.equal(r.packageName, 'demo')
    assert.equal(r.version, '2.0.0')

    // failed(code+diagnostic)：错误码与官方诊断都要保留；失败不重读 profileDeps / 不清缓存
    const beforeInv = invalid.length
    h.host.profileDeps = {'__keep__': '1.0.0'}
    handler = async () => ({changed: false, application: 'failed', stage: 'install', target: 'demo', error: {code: 'incompatible-version', diagnostic: 'needs dsh 0.4'}})
    r = await h.rpc('installBundle', 'demo', {})
    assert.equal(r.ok, false)
    assert.equal(r.status, 'failed')
    assert.equal(r.code, 'incompatible-version')
    assert.match(r.message, /不兼容/)
    assert.match(r.message, /needs dsh 0\.4/)
    assert.equal(invalid.length, beforeInv, '失败不得清缓存')
    assert.equal(h.host.profileDeps.__keep__, '1.0.0', '失败不得重读 profileDeps')

    // thrown → failed / operation-error，不抛裸异常
    handler = async () => { throw new Error('lock timeout') }
    r = await h.rpc('installBundle', 'demo', {})
    assert.equal(r.ok, false)
    assert.equal(r.status, 'failed')
    assert.equal(r.code, 'operation-error')
    assert.match(r.message, /lock timeout/)

    // cancelled
    handler = async () => ({changed: false, application: 'cancelled'})
    r = await h.rpc('installBundle', 'demo', {})
    assert.equal(r.ok, false)
    assert.equal(r.status, 'cancelled')
    assert.equal(r.code, 'cancelled')

    // malformed（官方没返回结果）
    handler = async () => undefined
    r = await h.rpc('installBundle', 'demo', {})
    assert.equal(r.status, 'failed')
    assert.equal(r.code, 'operation-error')

    // pendingBuilds → 用户显式批准后重试成功（批准字段只在用户再次调用时透传，host 绝不自动批准）
    const seen = []
    handler = async (spec, opts) => {
      seen.push(opts)
      if (opts.approvedBuilds === undefined) {
        return {changed: false, application: 'failed', stage: 'install', target: spec, error: {code: 'operation-error', diagnostic: 'pnpm exit 1: blocked builds'}, pendingBuilds: ['esbuild', '@scope/native', 7]}
      }
      return {changed: true, application: 'applied', stage: 'enable', target: 'demo', bundle: 'demo', version: '2.0.0'}
    }
    r = await h.rpc('installBundle', 'demo', {requestId: 'req-build'})
    assert.equal(r.ok, false)
    assert.equal(r.status, 'failed')
    assert.deepEqual(r.pendingBuilds, ['esbuild', '@scope/native'])
    assert.match(r.message, /需要在界面确认允许构建脚本后重试/)
    assert.match(r.message, /pnpm exit 1: blocked builds/)
    assert.equal(seen[0].approvedBuilds, undefined, 'host 不得自动批准构建脚本')
    const retried = await h.rpc('installBundle', 'demo', {requestId: 'req-build', approvedBuilds: r.pendingBuilds})
    assert.equal(retried.ok, true)
    assert.equal(retried.status, 'installed')
    assert.deepEqual(seen.at(-1), {requestId: 'req-build', approvedBuilds: ['esbuild', '@scope/native']})
  } finally { h.close() }
}

// —— 4. cancelInstall：三种官方返回对象 + 旧字符串；取消不被安装队列阻塞 ——
{
  let cancelOutcome = {status: 'cancelled'}
  const cancelledIds = []
  const h = openHost('desktop', pc => makeStub(pc, {
    cancelInstall: (id) => { cancelledIds.push(id); return cancelOutcome }
  }))
  try {
    let r = await h.rpc('cancelInstall', 'req-1')
    assert.equal(r.ok, true)
    assert.equal(r.status, 'cancelled')
    assert.deepEqual(cancelledIds, ['req-1'])
    cancelOutcome = {status: 'too-late'}
    r = await h.rpc('cancelInstall', 'req-1')
    assert.equal(r.ok, false)
    assert.equal(r.status, 'too-late')
    assert.match(r.message, /太晚/)
    cancelOutcome = {status: 'not-running'}
    r = await h.rpc('cancelInstall', 'nope')
    assert.equal(r.ok, false)
    assert.equal(r.status, 'not-running')
    cancelOutcome = 'cancelled'
    r = await h.rpc('cancelInstall', 'req-legacy')
    assert.equal(r.ok, true)
    assert.equal(r.status, 'cancelled')
  } finally { h.close() }
}
{
  // 取消不能排在安装后面：installBundle 挂起（占住 mutationTail）时 cancelInstall 仍应立即返回。
  let release
  let released = false
  const gate = new Promise((resolveGate) => { release = resolveGate })
  const order = []
  const h = openHost('desktop', pc => makeStub(pc, {
    installBundle: async () => {
      order.push('install-start')
      await gate
      order.push('install-end')
      return {changed: true, application: 'applied', bundle: 'demo', version: '2.0.0'}
    },
    cancelInstall: async (id) => { order.push(`cancel:${id}`); return {status: 'cancelled'} }
  }))
  try {
    await h.host.dd.ready
    const installing = h.host.installBundle('demo', {requestId: 'req-live'})
    for (let i = 0; i < 200 && !order.includes('install-start'); i++) await delay(5)
    assert.ok(order.includes('install-start'), '安装应已开始')
    // 1.3.2-rc.2（B-1）：模拟官方安装进行中 emit 的 plugin-manager/operation {phase:'started'} →
    // runtime 的 locked=busy(dir)||operations.size>0。此时旧实现会在 protectMethod 被 locked 拒绝。
    const onOperation = h.callbacks.get('plugin-manager/operation')
    assert.equal(typeof onOperation, 'function', 'fixture 应注册了 operation 事件回调')
    onOperation({id: 'op-1', phase: 'started'})
    const lockedView = await h.rpc('policyStatus')
    assert.equal(lockedView.capabilities.delegate.code, 'locked', '安装中视图应为 locked（证明 B-1 场景真实）')
    const cancelled = await Promise.race([
      h.rpc('cancelInstall', 'req-live'),
      new Promise((_, reject) => setTimeout(() => reject(new Error('cancelInstall 被安装队列阻塞或被 locked 拒绝')), 1500))
    ])
    assert.equal(cancelled.ok, true)
    assert.equal(cancelled.status, 'cancelled')
    onOperation({id: 'op-1', phase: 'finished'})
    release(); released = true
    const done = await installing
    assert.equal(done.status, 'installed')
    assert.ok(order.indexOf('cancel:req-live') < order.indexOf('install-end'))
  } finally {
    if (!released) release()
    h.close()
  }
}

// —— 5. 非 desktop / 无官方 manager / 锁存在 ——
{
  const h = openHost('web')
  try {
    await assert.rejects(h.host.installBundle('demo', {}), e => e.code === 'web')
    await assert.rejects(h.host.cancelInstall('req'), e => e.code === 'web')
    await assert.rejects(h.rpc('inspectInstall', 'demo'), e => e.code === 'desktop')
  } finally { h.close() }
}
{
  const h = openHost('desktop')
  try {
    const before = readFileSync(join(h.dir, 'package.json'), 'utf8')
    await assert.rejects(h.host.installBundle('demo', {}), e => e.code === 'manager')
    // 1.3.2-rc.2（B-1）：cancelInstall 在 desktop 绕过总闸 → 方法体内 desktopManager() catch → failed 返回（不再 reject manager）。
    const cancelledNoManager = await h.rpc('cancelInstall', 'req')
    assert.equal(cancelledNoManager.ok, false)
    assert.equal(cancelledNoManager.status, 'failed')
    assert.match(cancelledNoManager.message, /官方插件管理器不可用/)
    // inspectInstall 是 readMethod（不过委托总闸）：管理器缺失时折叠为 status:'error'，不抛裸异常也不假装可安装。
    const inspected = await h.rpc('inspectInstall', 'demo')
    assert.equal(inspected.ok, false)
    assert.equal(inspected.status, 'error')
    assert.match(inspected.message, /官方插件管理器/)
    assert.equal(readFileSync(join(h.dir, 'package.json'), 'utf8'), before)
  } finally { h.close() }
}
{
  const h = openHost('desktop', pc => makeStub(pc))
  try {
    await h.host.dd.ready
    writeFileSync(join(h.dir, 'package.json.lock'), 'busy')
    const lockedView = await h.rpc('policyStatus')
    assert.equal(lockedView.capabilities.delegate.code, 'locked')
    await assert.rejects(h.host.installBundle('demo', {}), e => e.code === 'locked')
    assert.equal(h.manager.calls.filter(c => c[0] === 'installBundle').length, 0, '锁存在时不得调用官方 installBundle')
    // 1.3.2-rc.2（B-1）：锁存在（官方安装持锁）时取消仍要调到 manager.cancelInstall，而不是 rejected locked。
    const cancelled = await h.rpc('cancelInstall', 'req-x')
    assert.equal(cancelled.ok, true)
    assert.equal(cancelled.status, 'cancelled')
    assert.deepEqual(h.manager.calls.filter(c => c[0] === 'cancelInstall'), [['cancelInstall', 'req-x']])
    unlinkSync(join(h.dir, 'package.json.lock'))
    const view = await h.rpc('policyStatus')
    assert.equal(view.capabilities.delegate.allow, true)
    // packages=off → 取消被拒（failed + 中文文案），不调官方 cancelInstall。
    savePolicy(paths(h.home, 'desktop'), 'profile', {packages: 'off'})
    const beforeCalls = h.manager.calls.filter(c => c[0] === 'cancelInstall').length
    const off = await h.rpc('cancelInstall', 'req-off')
    assert.equal(off.ok, false)
    assert.equal(off.status, 'failed')
    assert.match(off.message, /packages=off/)
    assert.match(off.message, /关闭包操作/)
    assert.equal(h.manager.calls.filter(c => c[0] === 'cancelInstall').length, beforeCalls, 'packages=off 不得调官方 cancelInstall')
  } finally { h.close() }
}

console.log('PASS 1.3.2-rc.2 · desktop install delegation host contract')
