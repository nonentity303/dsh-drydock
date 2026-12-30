// 1.3.2-rc.3 宿主委托测试用的官方 PluginManager 记录桩：只模拟官方公开契约，不触网、不 spawn、不写 profile。
// 与 test-dd13-desktop.mjs 的记录桩同风格；这里补充可变的 bundle/plugin 状态，供撤销与场景回溯断言。
export const hostedEntry = (id, configId, disabled = false) => ({
  id,
  options: { id: configId, name: configId },
  disabled,
  fiber: { state: disabled ? 0 : 2 }
})

export function makeOfficialStub(pc, options = {}) {
  const calls = []
  const restart = (extra = {}) => ({ changed: true, application: 'restart-required', restartReason: 'no-hmr', ...extra })
  const failed = (stage, target, code) => ({ changed: false, application: 'failed', stage, target, error: { code, diagnostic: code } })
  const bundles = new Map((options.bundles ?? []).map((row) => [row.name, {
    installed: true, availability: 'installation', official: true, optional: true,
    update: null, removable: false, ...row
  }]))
  const entries = options.entries ?? []
  const plugins = new Map((options.plugins ?? entries.map((entry) => ({
    entryId: entry.id, enabled: !entry.disabled, readOnlyReason: undefined
  }))).map((row) => [row.entryId, { ...row }]))
  const parseSpec = (spec) => {
    const at = typeof spec === 'string' ? spec.lastIndexOf('@') : -1
    return at <= 0 ? { name: spec, version: null } : { name: spec.slice(0, at), version: spec.slice(at + 1) }
  }
  const manager = {
    calls, bundles, plugins, options,
    ownerEntryId: 'plugin-manager',
    profile: { name: pc.name, dir: pc.dir, installAnchor: pc.installAnchor },
    listBundles: async (opts) => {
      calls.push(['listBundles', opts])
      const names = Array.isArray(opts?.names) ? opts.names : null
      return [...bundles.values()].filter((row) => names === null || names.includes(row.name)).map((row) => ({ ...row }))
    },
    listPlugins: async () => {
      calls.push(['listPlugins'])
      return [...plugins.values()].map((row) => ({ ...row }))
    },
    inspect: async () => ({ ok: true }),
    installBundle: async (spec, opts = {}) => {
      calls.push(['installBundle', spec, opts])
      const forced = await options.installBundle?.(spec, opts)
      if (forced !== undefined) return forced
      const { name, version } = parseSpec(spec)
      if (typeof name !== 'string' || name === '' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(String(version))) {
        return failed('install', String(spec), 'invalid-spec')
      }
      if (bundles.get(name)?.installed === true) return failed('install', name, 'already-installed')
      bundles.set(name, {
        name, version, installed: true, enabled: opts.enabled !== false,
        availability: 'profile', official: false, optional: false,
        update: 'registry', removable: true
      })
      return restart({ bundle: name, version, stage: 'install', target: name })
    },
    removeBundle: async (name) => {
      calls.push(['removeBundle', name])
      const forced = await options.removeBundle?.(name)
      if (forced !== undefined) return forced
      const row = bundles.get(name)
      if (row?.installed !== true) return failed('remove', name, 'not-managed')
      if (row.removable !== true || row.readOnlyReason !== undefined) return failed('remove', name, 'not-removable')
      bundles.delete(name)
      return restart({ stage: 'remove', target: name })
    },
    updateBundle: async (name, version) => {
      calls.push(['updateBundle', name, version])
      const forced = await options.updateBundle?.(name, version)
      if (forced !== undefined) return forced
      const row = bundles.get(name)
      if (row?.installed !== true) return failed('update', name, 'not-managed')
      const from = row.version
      row.version = version
      return { from, to: version, step: 'install', result: restart({ stage: 'install', target: name }) }
    },
    setPluginEnabled: async (id, enabled) => {
      calls.push(['setPluginEnabled', id, enabled])
      const forced = await options.setPluginEnabled?.(id, enabled)
      if (forced !== undefined) return forced
      const row = plugins.get(id)
      if (row === undefined) return failed('enable', id, 'unknown-plugin')
      if (typeof row.readOnlyReason === 'string' && row.readOnlyReason !== '') return failed('enable', id, row.readOnlyReason)
      row.enabled = enabled
      for (const entry of entries) if (entry.id === id) entry.disabled = !enabled
      return restart({ stage: 'enable', target: id, enabled })
    },
    setBundleEnabled: async (name, enabled) => {
      calls.push(['setBundleEnabled', name, enabled])
      const forced = await options.setBundleEnabled?.(name, enabled)
      if (forced !== undefined) return forced
      const row = bundles.get(name)
      if (row === undefined) return failed('enable', name, 'unknown-bundle')
      row.enabled = enabled
      return restart({ stage: 'enable', target: name, enabled })
    },
    setVersionExemption: async (...args) => {
      calls.push(['setVersionExemption', ...args])
      const forced = await options.setVersionExemption?.(...args)
      if (forced !== undefined) return forced
      return restart({ stage: 'enable', target: args[0], enabled: false })
    },
    listVersionExemptions: async () => ({ exemptions: {}, warnings: [] }),
    waitForInstall: async () => {},
    cancelInstall: async () => {}
  }
  return manager
}
