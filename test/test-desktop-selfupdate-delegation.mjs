// 1.3.2-rc.2（B）：桌面 delegated 自更新 host 合同测试（真实 PluginManagerPro + Typert 编解码；官方 manager 与 CLI 用桩）。
// 覆盖：能力放开（selfUpdate allow=true）、状态 canApply=true / 委托 prompt、decide(now) 经官方 updateBundle：
//       成功→状态 applied/pending 清空；失败→保留 pending 且 message 如实写明官方恢复（restore）；
//       非 registry→拒绝并给官方插件页指引；prepare 只跑 --fetch；later 仍走 CLI；无 pending / 无网络 CLI 失败如实返回。
import assert from 'node:assert/strict'
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {openHost} from './dd13-host-fixture.mjs'
import {readState, statePath, writeState} from '../lib/self-update.mjs'

const TARGET = '9.9.9' // 高于任何候选版本，避免 package.json 版本 bump 导致 pending 被判陈旧

function makeStub(pc, options = {}) {
  const calls = []
  const manager = {
    calls,
    ownerEntryId: 'plugin-manager',
    profile: {name: pc.name, dir: pc.dir, installAnchor: pc.installAnchor},
    listBundles: async (o) => {
      calls.push(['listBundles', o])
      if (options.listBundles) return options.listBundles(o)
      return [{name: 'dsh-drydock', update: 'registry', installed: '1.3.2-rc.1', enabled: true, removable: false}]
    },
    listPlugins: async () => [],
    inspect: async () => ({status: 'accepted', kind: 'registry', name: 'demo', version: '1.0.0', bundle: true, registry: null}),
    installBundle: async (spec) => ({changed: true, application: 'applied', stage: 'enable', target: spec, bundle: 'demo', version: '1.0.0'}),
    removeBundle: async (name) => ({changed: true, application: 'applied', stage: 'remove', target: name}),
    updateBundle: async (name, version) => {
      calls.push(['updateBundle', name, version])
      if (options.updateBundle) return options.updateBundle(name, version)
      return {from: '1.3.2-rc.1', to: version, step: 'install', result: {changed: true, application: 'applied', bundle: name, version}}
    },
    setPluginEnabled: async (id, enabled) => ({changed: true, application: 'applied', stage: 'enable', target: id, enabled}),
    setBundleEnabled: async (name, enabled) => ({changed: true, application: 'applied', stage: 'enable', target: name, enabled}),
    listVersionExemptions: async () => ({exemptions: {}, warnings: []}),
    waitForInstall: async () => null,
    cancelInstall: async () => ({status: 'not-running'})
  }
  return manager
}

const home = mkdtempSync(join(tmpdir(), 'dd-su-host-'))
mkdirSync(join(home, '.drydock'), {recursive: true})
writeFileSync(join(home, '.drydock', 'host-profile.json'), JSON.stringify({form: 'desktop'}))
const prevHome = process.env.DSH_HOME
process.env.DSH_HOME = home

function writePending(targetVersion = TARGET) {
  const state = {
    phase: 'pending', name: 'dsh-drydock', form: 'desktop', channel: 'latest',
    currentVersion: '1.3.2-rc.1', targetVersion,
    stagedFile: join(home, '.drydock', 'staged.tgz'),
    integrity: 'sha512-' + 'a'.repeat(64),
    tarball: `https://registry.npmjs.org/dsh-drydock/-/dsh-drydock-${targetVersion}.tgz`,
    registry: 'https://registry.npmjs.org', source: 'registry',
    fetchedAt: new Date().toISOString()
  }
  assert.equal(writeState(state, {dshHome: home}).ok, true)
  return state
}
const clearStateFile = () => rmSync(statePath(home), {force: true})

try {
  // —— 1. 能力开放 + 状态投影（canApply=true / 桌面委托 prompt / 文件只读）——
  {
    writePending()
    const h = openHost('desktop', pc => makeStub(pc))
    try {
      await h.host.dd.ready
      const view = await h.rpc('policyStatus')
      assert.equal(view.capabilities.selfUpdate.allow, true)
      assert.equal(view.capabilities.selfUpdate.code, 'ok')
      assert.equal(view.capabilities.repair.allow, true)
      const status = await h.rpc('selfUpdateStatus')
      assert.equal(status.ok, true)
      assert.equal(status.canApply, true)
      assert.equal(status.form, 'desktop')
      assert.equal(status.channel, 'latest')
      assert.equal(status.pending.targetVersion, TARGET)
      assert.match(status.prompt, /官方插件管理器/)
      assert.match(status.prompt, /不会自己退出或拉起 Electron/)
      assert.doesNotMatch(status.prompt, /profile 由官方应用独占/)
      assert.equal(readState({dshHome: home}).phase, 'pending', '读取状态不得改状态文件')
      assert.equal(h.manager.calls.length, 0)
    } finally { h.close() }
  }

  // —— 2. 没有待处理更新 → now 返回 ok:false（不调 CLI、不调 updateBundle）——
  {
    clearStateFile()
    const h = openHost('desktop', pc => makeStub(pc))
    try {
      await h.host.dd.ready
      h.host.runSelfUpdateCli = () => { throw new Error('unexpected CLI dispatch') }
      const status = await h.rpc('selfUpdateStatus')
      assert.equal(status.canApply, true)
      assert.equal(status.pending, null)
      const r = await h.rpc('selfUpdateDecide', 'now')
      assert.equal(r.ok, false)
      assert.match(r.message, /没有待处理的更新/)
      assert.equal(r.pending, null)
      assert.equal(h.manager.calls.filter(c => c[0] === 'updateBundle').length, 0)
    } finally { h.close() }
  }

  // —— 3. 成功：官方 updateBundle → pending 清空、状态文件 applied、currentVersion 读新安装版本 ——
  {
    writePending()
    let installed = '1.3.2-rc.1'
    const h = openHost('desktop', pc => makeStub(pc, {
      updateBundle: async (name, version) => {
        installed = version
        return {from: '1.3.2-rc.1', to: version, step: 'install', result: {changed: true, application: 'applied', bundle: name, version}}
      }
    }))
    try {
      h.host.selfInstalledVersion = () => installed
      h.host.runSelfUpdateCli = () => { throw new Error('unexpected CLI dispatch') }
      const r = await h.rpc('selfUpdateDecide', 'now')
      assert.equal(r.ok, true)
      assert.equal(r.pending, null)
      assert.equal(r.currentVersion, TARGET)
      assert.match(r.message, /已通过官方插件管理器更新 drydock 到 9\.9\.9/)
      assert.deepEqual(h.manager.calls.find(c => c[0] === 'listBundles')[1], {names: ['dsh-drydock']})
      assert.deepEqual(h.manager.calls.find(c => c[0] === 'updateBundle'), ['updateBundle', 'dsh-drydock', TARGET])
      const st = readState({dshHome: home})
      assert.equal(st.phase, 'applied')
      assert.equal(st.decision, 'now')
      const after = await h.rpc('selfUpdateStatus')
      assert.equal(after.pending, null)
      assert.equal(after.currentVersion, TARGET)
      assert.equal(after.canApply, true)
    } finally { h.close() }
  }

  // —— 4. 失败（官方已自动尝试恢复）→ ok:false、pending 仍在、message 写明恢复结论 ——
  {
    writePending()
    let mode = 'restore-ok'
    const h = openHost('desktop', pc => makeStub(pc, {
      updateBundle: async () => mode === 'restore-ok'
        ? {from: '1.3.2-rc.1', to: TARGET, step: 'install', result: {changed: false, application: 'failed', error: {code: 'operation-error', diagnostic: 'pnpm failed'}}, restore: {changed: true, application: 'applied'}}
        : {from: '1.3.2-rc.1', to: TARGET, step: 'install', result: {changed: false, application: 'failed', error: {code: 'operation-error', diagnostic: 'pnpm failed'}}, restore: {changed: false, application: 'failed', error: {code: 'operation-error', diagnostic: 'restore failed'}}}
    }))
    try {
      h.host.runSelfUpdateCli = () => { throw new Error('unexpected CLI dispatch') }
      let r = await h.rpc('selfUpdateDecide', 'now')
      assert.equal(r.ok, false)
      assert.match(r.message, /官方更新失败/)
      assert.match(r.message, /官方已自动尝试恢复旧版（恢复成功）/)
      assert.match(r.message, /pnpm failed/)
      assert.equal(r.pending.targetVersion, TARGET)
      assert.equal(readState({dshHome: home}).phase, 'pending', '失败必须保留 pending 状态文件')
      mode = 'restore-fail'
      r = await h.rpc('selfUpdateDecide', 'now')
      assert.equal(r.ok, false)
      assert.match(r.message, /官方已自动尝试恢复旧版，但恢复失败/)
      assert.match(r.message, /restore failed/)
      assert.equal(r.pending.targetVersion, TARGET)
      assert.equal(readState({dshHome: home}).phase, 'pending')
    } finally { h.close() }
  }

  // —— 5. 非 registry 来源（git / 查不到行）→ 拒绝并给官方插件页指引，不调 updateBundle、pending 保留 ——
  {
    writePending()
    let bundles = [{name: 'dsh-drydock', update: 'git', installed: '1.0.0'}]
    const h = openHost('desktop', pc => makeStub(pc, {listBundles: async () => bundles}))
    try {
      h.host.runSelfUpdateCli = () => { throw new Error('unexpected CLI dispatch') }
      let r = await h.rpc('selfUpdateDecide', 'now')
      assert.equal(r.ok, false)
      assert.match(r.message, /不是 registry 来源/)
      assert.match(r.message, /官方插件页重新安装/)
      assert.equal(r.pending.targetVersion, TARGET)
      assert.equal(readState({dshHome: home}).phase, 'pending')
      bundles = []
      r = await h.rpc('selfUpdateDecide', 'now')
      assert.equal(r.ok, false)
      assert.match(r.message, /不是 registry 来源/)
      assert.equal(h.manager.calls.filter(c => c[0] === 'updateBundle').length, 0, '非 registry 不得调用官方 updateBundle')
    } finally { h.close() }
  }

  // —— 6. prepare：桌面 delegated 只跑 CLI --fetch（暂存），随后进程内投影（不再跑 --status）；失败如实返回 ——
  {
    clearStateFile()
    const cli = []
    const h = openHost('desktop', pc => makeStub(pc))
    try {
      h.host.runSelfUpdateCli = async (args) => {
        cli.push(args.join(' '))
        if (args.includes('--fetch')) {
          writePending()
          return {ok: true, code: 0, json: null, stdout: '', stderr: ''}
        }
        throw new Error('desktop delegated prepare 不应再跑 CLI：' + args.join(' '))
      }
      const r = await h.rpc('selfUpdatePrepare')
      assert.deepEqual(cli, ['--fetch'])
      assert.equal(r.ok, true)
      assert.equal(r.canApply, true)
      assert.equal(r.pending.targetVersion, TARGET)
      assert.match(r.message, /已校验并暂存 9\.9\.9/)
      assert.match(r.prompt, /官方插件管理器/)
      assert.equal(h.manager.calls.filter(c => c[0] === 'listBundles' || c[0] === 'updateBundle').length, 0, 'prepare 不调官方 install/update')
      // 失败如实返回（CLI 退出码 + stderr）
      h.host.runSelfUpdateCli = async () => ({ok: false, code: 1, json: null, stdout: '', stderr: 'network down\n'})
      const f = await h.rpc('selfUpdatePrepare')
      assert.equal(f.ok, false)
      assert.match(f.message, /network down/)
      assert.equal(f.canApply, true)
    } finally { h.close() }
  }

  // —— 7. later 仍走 CLI（不委托、不调 updateBundle）——
  {
    writePending()
    const cli = []
    const pending = readState({dshHome: home})
    const h = openHost('desktop', pc => makeStub(pc))
    try {
      h.host.runSelfUpdateCli = async (args) => {
        cli.push(args.join(' '))
        if (args.includes('--status')) {
          return {ok: true, code: 0, json: {state: {...pending, decision: 'later'}, currentVersion: '1.3.2-rc.1', channel: 'latest', form: 'desktop', canApply: false, prompt: ''}, stdout: '', stderr: ''}
        }
        return {ok: true, code: 0, json: null, stdout: '', stderr: ''}
      }
      const r = await h.rpc('selfUpdateDecide', 'later')
      assert.deepEqual(cli, ['--later', '--status'])
      assert.equal(r.ok, true)
      assert.match(r.message, /已记下「稍后」/)
      assert.equal(h.manager.calls.filter(c => c[0] === 'updateBundle').length, 0)
    } finally { h.close() }
  }

  console.log('PASS 1.3.2-rc.2 · desktop self-update delegation host contract')
} finally {
  if (prevHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = prevHome
  rmSync(home, {recursive: true, force: true})
}
