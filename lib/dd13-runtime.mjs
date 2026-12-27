// 1.3.1（P3）：每次启动快探测 + 后台慢探测 + 指纹变化触发完整重探。
// 1.3.2（P7）：这里仍只做「读事实 → 决定能力 → 写前断言」，不执行任何插件安装。
// 桌面形态下被委托的方法（desktopDelegated）在策略 capability 'delegate' 放行后才执行，
// 具体动作由 index.js 调官方 pluginManager（dd13-desktop.mjs 负责结果翻译）；其余写方法仍拒绝。
import {trusted} from './dd13-trusted.mjs'
import {AsyncLocalStorage} from 'node:async_hooks'
import {basename, isAbsolute, join, resolve} from 'node:path'
import {statSync, readFileSync} from 'node:fs'
import {readFile} from 'node:fs/promises'
import {performance} from 'node:perf_hooks'
import {assertCapability, decide, release, resolvePolicy} from './dd13-policy.mjs'
import {atomicWrite,busy,digest,forDirectory,getPolicy,identity,readSmall,regularDirectory,samePath} from './dd13-config.mjs'

export const readMethods = new Set([
  'policyStatus','list','getSources','diagnose','verifyProfile','uninstallPreview','operationHistory',
  'scenarioList','getRescueConfig','getDownloadConfig','getUpdateConfig','selfUpdateStatus',
  'selfUpdateTestStatus','officialBundles','officialBundlesRefresh','updateProgress',
  'marketRehearseStatus','modShadowTestStatus','agentSessionStatus'
])
// 未知 Remote 方法一律拒绝（fail-closed）。旧本地写入口只覆盖白名单里的方法。
export const mutations = Object.freeze({
  setSources:'local', setEnabled:'local', resetToggles:'local', update:'local',
  quarantine:'quarantine', repairHarness:'repair', restartHarness:'engine', fixProfile:'repair',
  uninstallPackages:'local', undoOperation:'local', setSourceOverride:'local', setRescueConfig:'repair',
  setUpdateConfig:'local', checkDownloads:'local', updateBrowser:'local', resolveDownloadUrl:'local',
  scenarioSave:'scenarios', scenarioUpdate:'scenarios', scenarioDelete:'scenarios', scenarioApply:'scenarios',
  selfUpdatePrepare:'selfUpdate', selfUpdateTest:'selfUpdate', selfUpdateDecide:'selfUpdate',
  officialSetBundleEnabled:'local', officialSetVersionExemption:'local',
  marketInstall:'market', marketRehearse:'market', marketCommitInstall:'market', marketSearch:'market',
  refresh:'local', modShadowTest:'local', interruptAgentSessions:'local'
})
const intent = new AsyncLocalStorage()
export function checkQueued(dd) {
  const key=intent.getStore()
  if (key) assertCapability(dd.current(),key)
}
// 1.3.2（P7）：桌面形态下真正接了官方 pluginManager 委托的写入口。
// 每一个都在 index.js 里有 desktop 分支；不在表里的写方法在桌面仍按旧口径拒绝（'desktop'）。
export const desktopDelegated = Object.freeze(new Set([
  'setEnabled','quarantine','uninstallPackages','update','officialSetBundleEnabled','officialSetVersionExemption',
  // refresh 只做只读网络版本查询（不写 profile、不跑 pnpm）；桌面委托下用于刷新「可更新」列表。
  'refresh'
]))
export function protectMethod(name,fn) {
  if (readMethods.has(name)) return fn
  return async function(...args) {
    // 等「当前这一轮」探测（指纹变化会换新的 ready Promise）。
    await this.dd.ready
    const view = this.dd.current()
    // 只有桌面形态才按委托能力判定；web / 第三方形态维持原有 capability 分类。
    const delegated = view.form === 'desktop' && desktopDelegated.has(name)
    // 桌面委托方法统一走 capability 'delegate'；其余方法仍按各自的 capability 判定。
    const key = delegated ? 'delegate' : mutations[name]
    assertCapability(view,key)
    if (view.form !== 'web') {
      // 只有已实现并登记的方法才允许在 desktop 下进入执行体；其余形态/方法一律拒绝。
      if (view.form === 'desktop' && delegated) return intent.run(key,()=>fn.apply(this,args))
      throw Object.assign(new Error('桌面操作必须通过官方委托入口'),{code:'desktop'})
    }
    return intent.run(key,()=>fn.apply(this,args))
  }
}
export function withDeadline(task,ms=1200) {
  const controller = new AbortController()
  let timer
  return Promise.race([
    Promise.resolve().then(()=>task(controller.signal)),
    new Promise((_,reject)=>{ timer = setTimeout(()=>{
      controller.abort()
      reject(new Error('PROBE_TIMEOUT'))
    },ms) })
  ]).finally(()=>clearTimeout(timer))
}
function readAnchor(anchor) {
  if (!isAbsolute(anchor) || basename(anchor)!=='package.json' || statSync(anchor).size>1048576) return null
  const {name,version} = JSON.parse(readFileSync(anchor,'utf8'))
  if (name !== '@deepseek-ai/dsh' || typeof version !== 'string' || version==='0.1.7-rc.1' ||
      !/^0\.(?:1\.(?:[7-9]|[1-9]\d+)|[23]\.(?:0|[1-9]\d*))(?:-rc\.[1-9]\d*)?$/.test(version)) return null
  return version
}
function factsOf(ctx,dir) {
  const pc = ctx.get?.('profileContext') ?? ctx.profileContext
  const loc = forDirectory(dir)
  if (!loc || !pc || !regularDirectory(loc.dir) || !samePath(pc.dir,loc.dir) ||
      !samePath(pc.home,loc.home) || pc.name!==basename(loc.dir) ||
      !Array.isArray(pc.startedBundles)) return null
  if(!['web','desktop'].includes(pc.name)) {
    if(!isAbsolute(pc.installAnchor) || basename(pc.installAnchor)!=='package.json' || statSync(pc.installAnchor).size>1048576)return null
    const manifest=JSON.parse(readFileSync(pc.installAnchor,'utf8'))
    const extra=trusted.resolve(getPolicy(loc).values.adapter,pc.name,manifest)
    return extra?{loc,pc,version:extra.version,form:'third-party',extra}:null
  }
  const version = readAnchor(pc.installAnchor)
  if (!version || !['web','desktop'].includes(pc.name)) return null
  return {loc,pc,version,form:pc.name}
}
async function readManifest(loc,full,signal) {
  const file = join(loc.dir,'package.json')
  if (!full) return identity(file)!=='-'
  if (statSync(file).size > 1048576) return false
  const data = JSON.parse(await readFile(file,{encoding:'utf8',signal}))
  return data && typeof data==='object' && !Array.isArray(data) &&
    (!data.dsh?.profile?.bundles || Array.isArray(data.dsh.profile.bundles))
}
// 指纹覆盖：引擎版本、宿主形态、Node、安装锚点与 profile 清单、已启动 bundles。
// 安装/更新/卸载/启停都会改变后两项之一 → 触发一次「完整」重探（full=true）。
function fingerprintOf(f) {
  return digest(JSON.stringify([release,f.version,f.form,process.versions.node,
    identity(f.pc.installAnchor),identity(join(f.loc.dir,'package.json')),f.pc.startedBundles]))
}
// 官方 pluginManager 的最小委托合同：缺任何一个方法就不放行桌面委托（policy 事实 manager=false）。
const managerContract=['listBundles','listPlugins','inspect','installBundle','removeBundle','updateBundle',
  'setPluginEnabled','setBundleEnabled','listVersionExemptions','waitForInstall','cancelInstall']
function hasManagerContract(manager){try{return !!manager && managerContract.every(k=>typeof manager[k]==='function')}catch{return false}}

export function createRuntime(ctx,dir,{slow=readManifest,timeout=1400,clock=()=>performance.now(),retryDelays=[500,1000,2000,4000,8000,15000,30000]}={}) {
  const start = clock()
  let facts=null, fingerprint=null, full=true, phase='pending', fastMs, stamp=null
  let generation=0, probe=Promise.resolve(), retryTimer=null, retryCount=0
  function adopt(f,useFull=true){facts=f;fingerprint=fingerprintOf(f);stamp=join(f.loc.home,'.drydock','probe-'+f.form+'.json');full=useFull}
  try {
    facts = factsOf(ctx,dir)
    if (facts) {
      adopt(facts,true)
      try { full = JSON.parse(readSmall(stamp)).fingerprint !== fingerprint } catch {}
    }
  } catch { facts=null }
  fastMs = Math.round((clock()-start)*1000)/1000
  function policy() {
    const loc=facts?.loc ?? forDirectory(dir)
    return loc ? getPolicy(loc) : resolvePolicy()
  }
  const operations = new Set()
  try {
    ctx.on?.('plugin-manager/operation',ev=>{
      if(!ev?.id)return
      if(ev.phase==='started')operations.add(ev.id)
      else operations.delete(ev.id)
    })
  } catch {}
  function official(){
    try {
      if(!facts || facts.form!=='desktop')return null
      const service = ctx.get?.('pluginManager') ?? ctx.pluginManager
      if(!hasManagerContract(service) || !service.ownerEntryId || service.profile?.name!=='desktop' ||
        !samePath(service.profile.dir,facts.loc.dir) ||
        service.profile.installAnchor!==facts.pc.installAnchor)return null
      const owner=ctx.loader.resolve(service.ownerEntryId)
      if(owner?.options?.name!=='@deepseek-ai/dsh-plugin-manager')return null
      return service
    } catch {return null}
  }
  function beginProbe(isRetry=false){
    if(retryTimer!==null){clearTimeout(retryTimer);retryTimer=null}
    if(!isRetry)retryCount=0
    if(!facts){phase='unknown';probe=Promise.resolve();return probe}
    phase='pending'
    const gen=++generation, useFull=full, fpAtStart=fingerprint, current=facts
    probe=withDeadline(signal=>slow(current.loc,useFull,signal),timeout).then(ok=>{
      if(gen!==generation)return
      phase = ok===true ? 'ok' : 'failed'
      if(phase==='ok')retryCount=0
      // 只缓存摘要。缓存本身不授权——每次仍要重新核对事实与指纹；变了就完整重探。
      if (useFull && phase==='ok' && fingerprint===fpAtStart && policy().valid) {
        try { atomicWrite(stamp,JSON.stringify({fingerprint}),{replace:true}) } catch {}
      }
    }).catch(error=>{
      if(gen!==generation)return
      phase='failed'
      // 冷启动首次完整探测可能只是在磁盘/CPU 忙时超过 1.4s；只对超时重试，并始终维持只读直到 ok。
      // 不重试非超时错误（坏清单/策略等确定性失败），也不会把超时当作放行依据。
      if(error&&error.message==='PROBE_TIMEOUT'&&retryDelays.length>0){
        const delay=retryDelays[Math.min(retryCount,retryDelays.length-1)]
        retryCount++
        retryTimer=setTimeout(()=>{retryTimer=null;if(gen===generation)beginProbe(true)},delay)
        retryTimer.unref?.()
      }
    })
    return probe
  }
  function current() {
    let valid = false
    try {
      const fresh = factsOf(ctx,dir)
      if (fresh) {
        const fp = fingerprintOf(fresh)
        if (!facts || fp !== fingerprint || !samePath(fresh.loc.dir, facts.loc.dir)) {
          // 1.3.1：安装/更新/卸载/启停等改了指纹 → 立刻降为 pending + 后台完整重探。
          adopt(fresh,true)
          beginProbe()
        }
        valid = true
      }
    } catch {}
    const view=decide(policy(),{form:facts?.form || 'unknown', verified:valid, probe:phase,
      manager:!!official(), locked:!valid || busy(dir) || operations.size>0, surface:'host'})
    return facts?.extra && valid && phase==='ok' && policy().valid ? Object.freeze({...view,adapter:facts.extra.id,code:'third-party',reason:'受信任的第三方诊断适配，只读'}) : view
  }
  // 第一次探测在构造后后台开始（快探测已同步完成）。ready 是 getter：总是等「最新」的一轮。
  beginProbe()
  function snapshot() {
    const view = current(), p = policy()
    return {...view,source:p.source,values:p.values,issues:p.issues,
      probe:{phase,full,fastMs,fingerprint:fingerprint?.slice(0,12) || '-',version:facts?.version || '-'}}
  }
  // 1.3.1 修复：getter 先调 current() 核对指纹，再返回 probe。
  // 否则 profile 在两次调用之间变化时，ready 仍是上一轮已 resolved 的 Promise：
  // 写入口 await 它 → current() 才发现变化并起新 probe → 立刻以 pending 拒绝（真实可写却被拒）。
  // 现在 await ready 会等到「指纹变化后新起的那一轮」完成；期间 current() 仍如实显示 pending/只读。
  // official() 是 1.3.2 桌面委托的唯一服务来源：只有 facts 与 owner/profile/installAnchor 全部对上才返回服务，
  // 否则 null（绝不把别的服务或不受信任的 manager 当成官方委托入口）。
  return {get ready(){current();return probe},current,snapshot,official}
}

// 3081/3082 控制面（包操作/引擎/修复）的同一张能力表。离线管理保留原来的锁检查。
export function consolePolicy(dir,key) {
  try {
    const loc = forDirectory(dir), form = basename(resolve(dir))
    if (loc && regularDirectory(dir) && ['web','desktop'].includes(form)) {
      const cfg = getPolicy(loc)
      const view = decide(cfg,{form,verified:true,probe:'ok',surface:'console',running:false,locked:busy(dir)})
      const row = key==='packages' ? (cfg.values.packages==='off' ? {allow:false,code:'disabled',reason:'策略已关闭包操作'} : (form==='web' ? view.capabilities.local : decide({...cfg,values:{...cfg.values,rescue:'auto'}},{form,verified:true,probe:'ok',surface:'console',running:false,locked:busy(dir)}).capabilities.repair)) : view.capabilities[key]
      if (row?.allow) return null
      return refusal(row?.code || 'unknown',row?.reason || '未登记操作')
    }
  } catch {}
  return refusal('unverified','未确认 profile 归属')
}
export function configuredPort(dir,key,fallback) {
  try { const p = getPolicy(forDirectory(dir)); if (p.valid) return p.values[key] } catch {}
  return fallback
}
function refusal(code,message) { return {ok:false,status:409,code,message,error:message,readOnly:true} }
