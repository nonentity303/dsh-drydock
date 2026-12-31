// 1.3.1（P7）：桌面形态官方委托 host 合同 —— 真实 PluginManagerPro + Typert 编解码，官方 manager 用记录桩。
// 覆盖：delegated 判定、setEnabled / quarantine / uninstallPackages / update / 官方 bundle 开关与豁免撤销路由到官方服务、
// 未委托的写方法仍被总闸拒绝、以及官方失败结果原样翻回客户端形状（不抛裸异常、不私自写 profile）。
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {openHost} from './dd13-host-fixture.mjs'

function officialStub(pc, options={}) {
  const calls=[]
  const state={plugins:[
    {entryId:'p1',enabled:true},
    {entryId:'p2',enabled:true},
    {entryId:'p3',enabled:false}
  ]}
  const restart=(extra={})=>({changed:true, application:'restart-required', restartReason:'no-hmr', ...extra})
  const manager = {
    calls,
    state,
    ownerEntryId:'plugin-manager',
    profile:{name:pc.name, dir:pc.dir, installAnchor:pc.installAnchor},
    listBundles: async (opts) => { calls.push(['listBundles',opts]); return options.bundles ?? [] },
    listPlugins: async () => state.plugins.map(p=>({...p})),
    inspect: async () => ({ok:true}),
    installBundle: async (...a) => { calls.push(['installBundle',...a]); return restart({stage:'install'}) },
    removeBundle: async (name) => {
      calls.push(['removeBundle',name])
      if (options.removeBundle) return options.removeBundle(name)
      return restart({stage:'remove', target:name})
    },
    updateBundle: async (name, version) => {
      calls.push(['updateBundle',name,version])
      if (options.updateBundle) return options.updateBundle(name,version)
      return {from:'1.0.0', to:version, step:'install', result:restart({stage:'install', target:name})}
    },
    setPluginEnabled: async (id, enabled) => {
      calls.push(['setPluginEnabled',id,enabled])
      if (options.setPluginEnabled) return options.setPluginEnabled(id,enabled)
      const row=state.plugins.find(p=>p.entryId===id)
      if(!row) return {changed:false, application:'failed', stage:'enable', target:id, enabled, error:{code:'unknown-plugin'}}
      row.enabled=enabled
      return restart({stage:'enable', target:id, enabled})
    },
    setBundleEnabled: async (name, enabled) => {
      calls.push(['setBundleEnabled',name,enabled])
      if (options.setBundleEnabled) return options.setBundleEnabled(name,enabled)
      return restart({stage:'enable', target:name, enabled})
    },
    setVersionExemption: async (...a) => {
      calls.push(['setVersionExemption',...a])
      if (options.setVersionExemption) return options.setVersionExemption(...a)
      return restart({stage:'enable', target:a[0], enabled:false})
    },
    listVersionExemptions: async () => ({exemptions:{}, warnings:[]}),
    waitForInstall: async () => {},
    cancelInstall: async () => {}
  }
  return manager
}

const entry = (id, configId) => ({id, options:{id:configId, name:configId}, disabled:false, fiber:{state:2}})
const read = (h) => readFileSync(join(h.dir,'package.json'),'utf8')

// —— 1. 委托能力开放 + setEnabled / refresh / 官方 bundle 开关与豁免撤销 ——
{
  const entries=[entry('p1','demo-a'), entry('p2','demo-b')]
  const h=openHost('desktop', pc=>officialStub(pc), {entries})
  try {
    h.host.runSelfUpdateCli=()=>{throw new Error('unexpected CLI dispatch')}
    const before=read(h)
    const view=await h.rpc('policyStatus')
    assert.equal(view.form,'desktop')
    assert.equal(view.adapter,'official-desktop')
    assert.equal(view.mode,'delegated')
    assert.equal(view.code,'ok')
    assert.equal(view.capabilities.delegate.allow,true)
    assert.equal(view.capabilities.quarantine.allow,true)
    for(const k of ['local','engine','market']) assert.equal(view.capabilities[k].allow,false,k)
    // 1.3.2-rc.3：桌面场景与委托同一套门控开放；市场仍 later。
    assert.equal(view.capabilities.scenarios.allow,true)
    assert.equal(view.capabilities.scenarios.code,'ok')
    assert.equal(view.capabilities.market.code,'later')
    // 1.3.2-rc.2：桌面 delegated 下安全救援（repair）与自更新（selfUpdate）已开放；engine/local 仍拒绝。
    assert.equal(view.capabilities.repair.allow,true)
    assert.equal(view.capabilities.selfUpdate.allow,true)
    assert.equal(view.capabilities.engine.code,'desktop')
    assert.equal(view.capabilities.market.code,'later')
    // 真实走一遍 Typert 输入/输出 codec：EntryId、boolean 与返回条目形状都必须过线。
    const off=await h.rpc('setEnabled','p1',false)
    assert.equal(off.enabled,false)
    assert.equal(off.items[0].entryId,'p1')
    assert.equal(off.items[0].status,'restart-required')
    assert.equal(typeof off.items[0].message,'string')
    assert.deepEqual(h.manager.calls.at(-1),['setPluginEnabled','p1',false])
    const on=await h.rpc('setEnabled','p3',true)
    assert.equal(on.items[0].status,'restart-required')
    assert.deepEqual(h.manager.calls.at(-1),['setPluginEnabled','p3',true])
    // 未知条目由官方失败结果翻译为 failed item（不抛裸异常）。
    const unknown=await h.host.setEnabled('nope',true)
    assert.equal(unknown.items[0].status,'failed')
    assert.match(unknown.items[0].message,/找不到这个插件条目/)
    assert.deepEqual(h.manager.calls.at(-1),['setPluginEnabled','nope',true])
    // refresh 在桌面委托下放行（只读版本查询）；sources 清空 → 不触网、直接返回快照。
    h.host.sources=[]
    const refreshed=await h.host.refresh()
    assert.equal(typeof refreshed.lastRefresh.checked,'number')
    // 官方 bundle 开关 / 撤销版本豁免：走官方 ChangeResult，不落本地 pnpm。
    const bundle=await h.rpc('officialSetBundleEnabled','@deepseek-ai/dsh-demo',false)
    assert.equal(bundle.ok,true)
    assert.deepEqual(h.manager.calls.at(-1),['setBundleEnabled','@deepseek-ai/dsh-demo',false])
    const revoked=await h.rpc('officialSetVersionExemption','demo@1.0.0','0.3.0-rc.5')
    assert.equal(revoked.ok,true)
    assert.deepEqual(h.manager.calls.at(-1),['setVersionExemption','demo@1.0.0','0.3.0-rc.5',false,false])
    // 宿主不直接改写 profile 清单。
    assert.equal(read(h),before)
  } finally { h.close() }
}

// —— 2. quarantine / uninstallPackages / update 路由 ——
{
  const entries=[entry('p1','demo-a'), entry('p2','demo-b')]
  const h=openHost('desktop', pc=>officialStub(pc), {entries})
  try {
    const q=await h.rpc('quarantine',['p1'])
    assert.equal(q.items[0].entryId,'p1')
    assert.equal(q.items[0].status,'disabled')
    assert.equal(typeof q.items[0].message,'string')
    assert.deepEqual(h.manager.calls.at(-1),['setPluginEnabled','p1',false])
    assert.equal(h.manager.state.plugins.find(p=>p.entryId==='p1').enabled,false)

    // 1.3.2：桌面委托卸载前必须先通过隔离卸载预演（host 硬闸门）→ 未预演记录时拒绝，不调用官方 removeBundle。
    const gatedU=await h.rpc('uninstallPackages',['@scope/demo-b'],{cascade:false})
    assert.equal(gatedU.items[0].status,'rehearsal-required')
    assert.equal(gatedU.items[0].code,'rehearsal-required')
    assert.equal(h.manager.calls.filter(c=>c[0]==='removeBundle').length,0)
    h.host.recordUninstallRehearsalPass('@scope/demo-b',['@scope/demo-b'])
    const u=await h.rpc('uninstallPackages',['@scope/demo-b'],{cascade:false})
    assert.equal(u.items[0].packageName,'@scope/demo-b')
    assert.equal(u.items[0].status,'removed')
    assert.equal(u.items[0].verifyOk,true)
    assert.deepEqual(h.manager.calls.filter(c=>c[0]==='removeBundle').at(-1),['removeBundle','@scope/demo-b'])

    // update：本 profile 没有已安装版本 → not-managed，不调用官方 updateBundle，也不跑 pnpm。
    const before=read(h)
    const up=await h.rpc('update',['demo-a'])
    assert.equal(up.items[0].packageName,'demo-a')
    assert.equal(up.items[0].status,'not-managed')
    assert.equal(h.manager.calls.filter(c=>c[0]==='updateBundle').length,0)
    assert.equal(read(h),before)
  } finally { h.close() }
}

// —— 3. 官方失败的 ChangeResult / 抛出的异常都翻成 failed 报告 ——
{
  const entries=[entry('p1','demo-a')]
  const h=openHost('desktop', pc=>officialStub(pc,{
    setPluginEnabled: async (id,enabled) => ({changed:false, application:'failed', stage:'enable', target:id, enabled, error:{code:'management-required'}}),
    removeBundle: async () => ({changed:false, application:'failed', stage:'remove', target:'demo-x', error:{code:'not-removable'}})
  }), {entries})
  try {
    const r=await h.rpc('setEnabled','p1',false)
    assert.equal(r.items[0].status,'failed')
    assert.match(r.items[0].message,/官方管理流程/)
    h.host.recordUninstallRehearsalPass('demo-x',['demo-x'])
    const u=await h.rpc('uninstallPackages',['demo-x'],{cascade:false})
    assert.equal(u.items[0].status,'failed')
    assert.match(u.items[0].message,/不可移除/)
    // 服务直接抛异常（锁超时 / disposed）：同样翻成失败结果而不是让 RPC 崩掉。
    h.manager.setPluginEnabled = async () => { throw new Error('lock timeout') }
    const t=await h.rpc('setEnabled','p1',true)
    assert.equal(t.items[0].status,'failed')
    assert.match(t.items[0].message,/调用失败：lock timeout/)
    assert.equal(typeof t.snapshot,'object')
  } finally { h.close() }
}

// —— 4. 未委托的写方法在 delegated 形态下仍被总闸拒绝（按各自 capability，不进入执行体） ——
{
  const entries=[entry('p1','demo-a')]
  const h=openHost('desktop', pc=>officialStub(pc), {entries})
  try {
    const before=read(h)
    for(const [name,code,args] of [
      ['resetToggles','desktop',[]], ['setSources','desktop',[[null]]],
      ['setSourceOverride','desktop',['demo-a',null]], ['setUpdateConfig','desktop',[{rehearsal:'single'}]],
      ['setRescueConfig','desktop',[{autoQuarantine:true}]], ['checkDownloads','desktop',[]],
      ['marketSearch','later',['q']]
    ]) {
      await assert.rejects(async()=>h.host[name](...args), e=>e.code===code, `${name} should be denied with ${code}`)
    }
    // 1.3.2-rc.3：undoOperation / scenarioSave 已委托（不再按 desktop/later 拒绝）；
    // 未知记录安全返回 ok:false，场景保存只写 sidecar（不改 profile 清单）。
    const noRecord=await h.rpc('undoOperation','missing-id')
    assert.equal(noRecord.ok,false)
    assert.match(noRecord.message,/未找到该操作记录/)
    const saved=await h.rpc('scenarioSave','桌面场景')
    assert.equal(saved.scenarios[0].name,'桌面场景')
    assert.equal(saved.scenarios[0].states['demo-a'],true)
    assert.equal(read(h),before)
    // 1.3.2-rc.2：fixProfile / repairHarness / restartHarness 已加入桌面委托 —— 健康 profile 上走安全分支，不写文件、不 spawn。
    const restart=await h.rpc('restartHarness')
    assert.equal(restart.accepted,false)
    assert.equal(restart.manual,true)
    assert.match(restart.message,/系统托盘/)
    const fixed=await h.rpc('fixProfile')
    assert.equal(fixed.ok,true)
    assert.equal(fixed.actions[0].action,'none')
    const repaired=await h.rpc('repairHarness')
    assert.ok(repaired.actions.some((a)=>a.action==='clear-cache'))
    assert.equal(typeof repaired.restartCommand,'string')
    assert.match(repaired.restartCommand,/系统托盘/)
    assert.equal(read(h),before)
    // 只读入口仍可用
    const diag=await h.rpc('diagnose')
    assert.ok(Array.isArray(diag.issues))
    const snap=await h.rpc('list')
    assert.equal(snap.policy.mode,'delegated')
    const verify=await h.rpc('verifyProfile')
    assert.equal(verify.ok,true)
  } finally { h.close() }
}

// —— 5. 官方服务缺失 / 契约不符 / 归属不符 → 回到只读且拒绝委托调用 ——
for(const mode of ['missing','partial','foreign-owner','wrong-profile']){
  const entries=[entry('p1','demo-a')]
  const h=openHost('desktop', pc=>{
    if(mode==='missing') return undefined
    const m=officialStub(pc)
    if(mode==='partial') delete m.setPluginEnabled
    if(mode==='foreign-owner') m.ownerEntryId='some-other-entry'
    if(mode==='wrong-profile') m.profile={...m.profile, name:'web'}
    return m
  }, {entries})
  try {
    const view=await h.rpc('policyStatus')
    assert.equal(view.mode,'read-only',mode)
    assert.equal(view.capabilities.delegate.code,'manager',mode)
    assert.equal(view.capabilities.quarantine.allow,false,mode)
    await assert.rejects(async()=>h.host.setEnabled('p1',false), e=>e.code==='manager', mode)
    await assert.rejects(async()=>h.host.quarantine(['p1']), e=>e.code==='manager', mode)
    await assert.rejects(async()=>h.host.uninstallPackages(['demo-a'],{cascade:false}), e=>e.code==='manager', mode)
    await assert.rejects(async()=>h.host.update(['demo-a']), e=>e.code==='manager', mode)
    await assert.rejects(async()=>h.host.refresh(), e=>e.code==='manager', mode)
    assert.equal(h.manager?.calls?.length ?? 0,0,mode)
  } finally { h.close() }
}

// —— 6. 桌面旧只读口径（无 manager）保持：宿主测试已覆盖，这里补一条 official 入口在无 manager 时也不可通过 ——
{
  const h=openHost('desktop')
  try {
    const view=await h.rpc('policyStatus')
    assert.equal(view.mode,'read-only')
    assert.equal(view.capabilities.delegate.code,'manager')
    await assert.rejects(async()=>h.host.officialSetBundleEnabled('x',true), e=>e.code==='manager')
  } finally { h.close() }
}
console.log('PASS 1.3.1 · desktop official delegation host contract')
