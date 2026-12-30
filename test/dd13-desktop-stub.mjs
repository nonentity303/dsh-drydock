// 1.3.2-rc.3：主机侧桌面委托测试共用的「官方 pluginManager」内存记录桩。
// 纯内存状态：不触网、不 spawn pnpm、不写 profile 清单/patch；只有 Native host 自己的侧车会落盘。
import {mkdirSync, writeFileSync} from 'node:fs'
import {dirname, join} from 'node:path'

export const entry = (id, configId = id, extra = {}) => ({
  id, options: {id: configId, name: configId}, disabled: false, fiber: {state: 2}, ...extra
})

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/

export function compareSemver(a, b) {
  const pa = SEMVER.exec(String(a)) ?? ['0.0.0']
  const pb = SEMVER.exec(String(b)) ?? ['0.0.0']
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i] ?? 0) - Number(pb[i] ?? 0)
    if (d !== 0) return d
  }
  const ra = pa[4] ?? '', rb = pb[4] ?? ''
  if (ra === rb) return 0
  if (ra === '') return 1
  if (rb === '') return -1
  return ra < rb ? -1 : 1
}

/**
 * 官方 manager 桩：
 * - plugins: entryId -> {entryId, enabled, readOnlyReason?}
 * - bundles: name -> BundleInfo 形状（installed 为 boolean；update=registry；removable…）
 * - state.hooks.{setPlugin,setBundle,remove,install,update}(...args) 返回对象则替代默认结果（用于注入失败）
 * - state.application = 'restart-required'（默认）| 'applied' | 'overridden'
 * - state.hmr=true 时 installBundle 对已装包返回 already-installed（模拟 HMR 下必须先 removeBundle）
 */
export function desktopStub(pc, seed = {}) {
  const calls = []
  const plugins = new Map((seed.plugins ?? []).map((p) => [p.entryId, {...p}]))
  const bundles = new Map((seed.bundles ?? []).map((b) => [b.name, {
    name: b.name, availability: 'profile', installed: true, removable: true, official: false,
    update: 'registry', version: b.version, enabled: true, source: b.source ?? `^${b.version}`, ...b
  }]))
  const state = {
    application: seed.application ?? 'restart-required',
    hmr: seed.hmr !== false,
    hooks: {}
  }
  const change = (changed, extra = {}) => ({
    changed,
    application: state.application,
    ...(state.application === 'restart-required' ? {restartReason: 'no-hmr'} : {}),
    ...extra
  })
  const failed = (code, extra = {}) => ({changed: false, application: 'failed', error: {code}, ...extra})
  const parseSpec = (spec) => {
    if (typeof spec !== 'string') return null
    const at = spec.lastIndexOf('@')
    if (at <= 0) return null
    const name = spec.slice(0, at), version = spec.slice(at + 1)
    if (!/^(?:@[a-z0-9][\w.-]{0,63}\/)?[a-z0-9][\w.-]{0,63}$/i.test(name) || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) return null
    return {name, version}
  }
  const manager = {
    calls, state, plugins, bundles,
    ownerEntryId: 'plugin-manager',
    profile: {name: pc.name, dir: pc.dir, installAnchor: pc.installAnchor},
    listPlugins: async () => {
      calls.push(['listPlugins'])
      return [...plugins.values()].map((p) => ({entryId: p.entryId, enabled: p.enabled, ...(p.readOnlyReason === undefined ? {} : {readOnlyReason: p.readOnlyReason})}))
    },
    listBundles: async (opts) => {
      calls.push(['listBundles', opts])
      const names = opts?.names
      return [...bundles.values()].filter((b) => !Array.isArray(names) || names.includes(b.name)).map((b) => ({...b}))
    },
    listVersionExemptions: async () => { calls.push(['listVersionExemptions']); return seed.exemptions ?? {exemptions: {}, warnings: []} },
    setPluginEnabled: async (id, enabled) => {
      calls.push(['setPluginEnabled', id, enabled])
      if (state.hooks.setPlugin) { const hooked = state.hooks.setPlugin(id, enabled); if (hooked !== undefined) return hooked }
      const row = plugins.get(id)
      if (row === undefined) return failed('unknown-plugin', {stage: 'enable', target: id, enabled})
      if (row.readOnlyReason !== undefined) return failed(row.readOnlyReason, {stage: 'enable', target: id, enabled})
      if (row.enabled === enabled) return {changed: false, application: 'applied', stage: 'enable', target: id, enabled}
      row.enabled = enabled
      return change(true, {stage: 'enable', target: id, enabled})
    },
    setBundleEnabled: async (name, enabled) => {
      calls.push(['setBundleEnabled', name, enabled])
      if (state.hooks.setBundle) { const hooked = state.hooks.setBundle(name, enabled); if (hooked !== undefined) return hooked }
      const row = bundles.get(name)
      if (row === undefined) return failed('unknown-plugin', {stage: 'enable', target: name, enabled})
      if (row.readOnlyReason !== undefined) return failed(row.readOnlyReason, {stage: 'enable', target: name, enabled})
      if (row.enabled === enabled) return {changed: false, application: 'applied', stage: 'enable', target: name, enabled}
      row.enabled = enabled
      return change(true, {stage: 'enable', target: name, enabled})
    },
    removeBundle: async (name) => {
      calls.push(['removeBundle', name])
      if (state.hooks.remove) { const hooked = state.hooks.remove(name); if (hooked !== undefined) return hooked }
      const row = bundles.get(name)
      if (row === undefined) return failed('unknown-plugin', {stage: 'remove', target: name})
      if (row.removable !== true) return failed('not-removable', {stage: 'remove', target: name})
      for (const other of bundles.values()) {
        if (other.name !== name && other.installed === true && Array.isArray(other.requires) && other.requires.includes(name)) {
          return failed('bundle-in-use', {stage: 'remove', target: name})
        }
      }
      bundles.delete(name)
      return change(true, {stage: 'remove', target: name})
    },
    updateBundle: async (name, version, ...rest) => {
      calls.push(['updateBundle', name, version, ...rest])
      if (state.hooks.update) { const hooked = state.hooks.update(name, version); if (hooked !== undefined) return hooked }
      const row = bundles.get(name)
      if (row === undefined || row.installed !== true || row.update !== 'registry' || row.official === true) {
        return failed('invalid-spec', {stage: 'install', target: name})
      }
      if (compareSemver(version, row.version) <= 0) return failed('invalid-spec', {stage: 'install', target: name})
      const from = row.version
      row.version = version
      row.source = version
      return {from, to: version, step: 'install', result: change(true, {stage: 'enable', target: name, bundle: name, version})}
    },
    installBundle: async (spec, opts = {}) => {
      calls.push(['installBundle', spec, opts])
      if (state.hooks.install) { const hooked = state.hooks.install(spec, opts); if (hooked !== undefined) return hooked }
      const parsed = parseSpec(spec)
      if (parsed === null) return failed('invalid-spec', {stage: 'install', target: spec})
      const existing = bundles.get(parsed.name)
      if (existing !== undefined && existing.installed === true && state.hmr) return failed('already-installed', {stage: 'install', target: spec})
      bundles.set(parsed.name, {
        name: parsed.name, availability: 'profile', installed: true, removable: true, official: false, update: 'registry',
        version: parsed.version, source: opts.saveExact === true ? parsed.version : `^${parsed.version}`,
        enabled: opts.enabled !== false
      })
      return change(true, {stage: 'enable', target: parsed.name, bundle: parsed.name, version: parsed.version})
    },
    inspect: async (spec) => { calls.push(['inspect', spec]); return {status: 'accepted', kind: 'registry', name: 'demo', version: '1.0.0', bundle: true, registry: null} },
    cancelInstall: async (id) => { calls.push(['cancelInstall', id]); return {status: 'not-running'} },
    waitForInstall: async () => { calls.push(['waitForInstall']); return null },
    setVersionExemption: async (packageVersion, runtimeVersion, enabled, acceptRisk) => {
      calls.push(['setVersionExemption', packageVersion, runtimeVersion, enabled, acceptRisk])
      if (state.hooks.exemption) { const hooked = state.hooks.exemption(packageVersion, runtimeVersion); if (hooked !== undefined) return hooked }
      return change(true, {stage: 'exemption', target: packageVersion})
    }
  }
  return {manager, calls, state, plugins, bundles}
}

export function writeJson(file, value) {
  mkdirSync(dirname(file), {recursive: true})
  writeFileSync(file, JSON.stringify(value, null, 2), 'utf8')
}

/** 覆盖 profile 清单（dependencies + dsh.profile.bundles）；调用方随后 await h.host.dd.ready 让指纹重探完成。 */
export function writeManifest(dir, dependencies, bundles = Object.keys(dependencies)) {
  writeJson(join(dir, 'package.json'), {name: 'dd-sample', private: true, dependencies, dsh: {profile: {bundles}}})
}

/** 在 node_modules 放一个包清单（packageInfoOf / reverseDependencyMap 读它）。 */
export function writeNodeModule(dir, name, manifest) {
  writeJson(join(dir, 'node_modules', ...name.split('/'), 'package.json'), manifest)
}
