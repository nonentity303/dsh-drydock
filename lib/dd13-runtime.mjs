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
import {atomicWrite,busy,busyState,digest,forDirectory,getPolicy,identity,readSmall,regularDirectory,samePath} from './dd13-config.mjs'

export const readMethods = new Set([
  'policyStatus','list','getSources','diagnose','verifyProfile','uninstallPreview','operationHistory',
  'scenarioList','getRescueConfig','getDownloadConfig','getUpdateConfig','selfUpdateStatus',
  'selfUpdateTestStatus','officialBundles','officialBundlesRefresh','updateProgress',
  'marketRehearseStatus','modShadowTestStatus','agentSessionStatus',
  // 1.3.2：卸载预演的只读状态查询（启动预演 modUninstallRehearse 是写入口，见 mutations）。
  'modUninstallRehearseStatus',
  // 1.3.2-rc.2（A）：桌面委托的安装源检查只读（不写 profile；host 内非 desktop 仍抛 code:'desktop'）。
  'inspectInstall'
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
  refresh:'local', modShadowTest:'local', interruptAgentSessions:'local',
  // 1.3.2：卸载预演（隔离 home 里装删起一次，不碰当前 profile；web 形态才放行，桌面仍拒绝）。
  modUninstallRehearse:'local',
  // 1.3.2-rc.2（A）：桌面包安装委托（web 形态经 delegate 能力拒绝 'web'；桌面委托走官方 pluginManager）。
  installBundle:'delegate', cancelInstall:'delegate'
})
const intent = new AsyncLocalStorage()
export function checkQueued(dd) {
  const stored=intent.getStore()
  if (!stored) return
  // 1.3.2-rc.2：store 可带多个能力键（delegate + 主题），排队期间任一被收紧（如 rescue=off）都在执行前拒绝。
  const keys=Array.isArray(stored) ? stored : [stored]
  const view=dd.current()
  for (const key of keys) if (key) assertCapability(view,key)
}
// 1.3.2（P7）：桌面形态下真正接了官方 pluginManager 委托的写入口。
// 每一个都在 index.js 里有 desktop 分支；不在表里的写方法在桌面仍按旧口径拒绝（'desktop'）。
export const desktopDelegated = Object.freeze(new Set([
  'setEnabled','quarantine','uninstallPackages','update','officialSetBundleEnabled','officialSetVersionExemption',
  // refresh 只做只读网络版本查询（不写 profile、不跑 pnpm）；桌面委托下用于刷新「可更新」列表。
  'refresh',
  // 1.3.2-rc.2（A）：桌面包安装委托（官方 inspect / installBundle / cancelInstall）。
  'installBundle','cancelInstall',
  // 1.3.2-rc.2（B）：桌面自更新委托（官方 updateBundle）；selfUpdateTest 仍在隔离 home/端口做 shadow-boot，不碰当前 profile。
  'selfUpdatePrepare','selfUpdateTest','selfUpdateDecide',
  // 1.3.2-rc.2（C）：桌面安全救援（坏 bundle 经官方 setBundleEnabled；失败条目经官方 setPluginEnabled；重启只给手动指引）。
  'fixProfile','repairHarness','restartHarness',
  // 1.3.2-rc.2（D）：桌面 delegated 更新前的隔离预演。modShadowTest 只在隔离 DSH_HOME / 临时端口里
  // 装包 + 起一次（shadow-boot 不写当前 profile），桌面形态必须能预演，否则只能静默直更（用户明确禁止）。
  // 放行后仍走 capability 'delegate'：manager 契约不成立、packages=off、锁未确认时照样拒绝。
  // 预演通过后的桌面 update 还受 host 侧「同包同版本」预演记录闸门约束（见 index.js desktopUpdateOne）。
  'modShadowTest',
  // 1.3.2：桌面委托卸载前的隔离预演（与 modShadowTest 同理：只在隔离 DSH_HOME/临时端口里还原依赖集并移除目标包，
  // 不碰当前 profile；放行后仍走 capability 'delegate'，packages=off/锁未确认时照样拒绝）。
  'modUninstallRehearse'
  ,
  // 1.3.2-rc.3：桌面回滚改走官方 pluginManager（setPluginEnabled / setBundleEnabled / removeBundle / installBundle），
  // 绝不 spawn pnpm、绝不直接写 profile 清单/patch；仍受 capability delegate（含 packages=off / manager / 锁）门控。
  'undoOperation',
  // 1.3.2-rc.3：桌面场景方案 —— save/update/delete 只写 drydock 侧车；apply 经官方 setPluginEnabled，
  // 仍受 delegate + scenarios 主题能力约束（scenarios=off / packages=off / manager / 锁都拒绝，排队复查同理）。
  'scenarioSave','scenarioUpdate','scenarioDelete','scenarioApply'
]))
export function protectMethod(name,fn) {
  if (readMethods.has(name)) return fn
  return async function(...args) {
    // 1.3.2-rc.2（B-1）：取消安装必须在安装进行中也可用 —— 官方 installBundle 持 package.json.lock 且发
    // plugin-manager/operation started → runtime 判 locked（或指纹变化 pending），await ready + 总闸会让取消永远失败。
    // 只在「当前事实形态是 desktop」时绕过就绪/能力总闸；方法体内自行校验 form 与 packages=off（其他策略不拦取消）。
    if (name === 'cancelInstall' && this.dd?.current?.().form === 'desktop') return fn.apply(this,args)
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
      if (view.form === 'desktop' && delegated) {
        // 1.3.2-rc.2：桌面委托方法还要受各自主题能力收紧（selfUpdate=off / rescue=off → disabled）。
        // 'delegate' 已被 packages=off 收紧；'local' 是桌面禁用的本地写能力（委托按 delegate 放行）；
        // 'engine' 在桌面恒为拒绝，但 restartHarness 的桌面分支只返回手动指引、不 spawn 不退出，故不重复断言。
        const topic = mutations[name]
        const queuedKeys = [key]
        if (topic && topic !== 'local' && topic !== 'engine' && topic !== 'delegate') {
          assertCapability(view, topic)
          // 1.3.2-rc.2：排队到期时 checkQueued 要按同一组能力键复查（只查 delegate 会漏掉 rescue=off / selfUpdate=off）。
          queuedKeys.push(topic)
        }
        return intent.run(queuedKeys,()=>fn.apply(this,args))
      }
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
    // 1.3.2（issue #28）：只读原因带出锁持有者信息（pid/文件/陈旧与否），别只剩一张无解释的调试卡。
    let lock = null
    try {
      const state = busyState(dir)
      if (state.busy || state.pid !== null || state.reason !== 'none') {
        lock = { busy: state.busy === true, reason: state.reason, pid: state.pid, file: state.file ? basename(state.file) : null }
      }
    } catch {}
    return {...view,source:p.source,values:p.values,issues:p.issues,
      ...(lock === null ? {} : {lock}),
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
