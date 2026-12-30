// 1.3.1: INI policy, capability table, atomic committed writes, and the live host probe.
import test from 'node:test'
import assert from 'node:assert/strict'
import {join,dirname} from 'node:path'
import {writeFileSync,readFileSync,readdirSync,mkdirSync,rmSync} from 'node:fs'
import {parseIni,editIni,resolvePolicy,decide,assertCapability,port,isName} from '../lib/dd13-policy.mjs'
import {getPolicy,paths,savePolicy,profiles,identity} from '../lib/dd13-config.mjs'
import {createRuntime,consolePolicy} from '../lib/dd13-runtime.mjs'
import {profile} from './dd13-fixture.mjs'
const ini = s=>'[drydock]\n'+s+'\n'
function layout(t,form='web') {
  const dir=profile('dd13 测试 ',form),home=dirname(dirname(dir))
  const pc={name:form,dir,home,startedBundles:[],installAnchor:join(home,'package.json')}
  writeFileSync(join(dir,'package.json'),'{}')
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  return {ctx:{profileContext:pc},pc,dir,home,loc:paths(home,form)}
}
test('CLI > env > profile > global > default with field provenance',()=>{
  const p=resolvePolicy({global:ini('controlPort=4111\npackages=off'),profile:ini('label=edit\ncontrolPort=5111'),
    env:{controlPort:7111,rescuePort:8222},cli:{controlPort:9111}})
  assert.deepEqual([p.values.controlPort,p.values.label,p.source.controlPort,p.source.rescuePort,
    p.source.label,p.source.packages,p.source.mode],[9111,'edit','cli','env','profile','global','builtin'])
})
test('normalization, round trip and no executable fields',()=>{
  for(const x of ['-1',0,65536,true,1.2,'1e4',' 123','NaN',null]) assert.equal(port(x),null)
  for(const x of ['..','.bin','node_modules','NUL','x/../../','CON.txt','test.']) assert.equal(isName(x),false)
  const p=parseIni(ini('controlPort=01234\nlabel=desk-1\nhook=throw bad'))
  assert.equal(p.ok,true)
  assert.equal(p.values.controlPort,1234)
  assert.equal(p.values.hook,undefined)
  assert.deepEqual(parseIni(editIni('',p.values)).values,p.values)
  assert.deepEqual(JSON.parse(JSON.stringify(p.values)),p.values)
})
test('preserve comments, foreign sections and unowned keys',()=>{
  const next=editIni(ini('mode=web\n; keep\nextra=x')+'[other]\nmode=y\n',{mode:'safe',controlPort:4567})
  assert.ok(next.includes('; keep\nextra=x\ncontrolPort=4567\n[other]\nmode=y'))
  assert.equal(parseIni(next).values.mode,'safe')
})
for (const s of ['controlPort=70000','mode=web\nmode=desktop','rescue=on','packages=__proto__','a\0b',
  'label=../x','controlPort=22\nrescuePort=22','mode=bad','adapter=file:///x']) {
  test('reject dirty layer '+JSON.stringify(s),()=>{
    const p=resolvePolicy({global:ini('packages=off'),profile:ini(s)})
    assert.equal(p.valid,false)
    assert.equal(p.values.packages,'off')
    assert.equal(decide(p,{verified:true,form:'web',probe:'ok',locked:false}).mode,'read-only')
  })
}
test('known official profiles only, no INI override of facts',()=>{
  const base={verified:true,probe:'ok',locked:false,form:'web'}
  const d=(over={},s='mode=auto')=>decide(resolvePolicy({global:ini(s)}),{...base,...over})
  assertCapability(d(),'local')
  assert.throws(()=>assertCapability(d(),'__proto__'))
  for(const form of ['unknown','community','toString','desktop','web-copy']) assert.equal(d({form}).capabilities.local.allow,false)
  for(const bad of [{locked:null},{verified:false},{probe:'pending'},{probe:'timeout'}])
    assert.equal(d(bad,'mode=web').mode,'read-only')
  assert.equal(d({},'mode=desktop').code,'mismatch')
  for(const running of [true,false,null]) {
    const view=d({surface:'console',form:'desktop',running})
    assert.equal(view.capabilities.repair.allow,running===false)
    assert.equal(view.capabilities.engine.allow,false)
  }
})
test('1.3.2 desktop delegation: delegate/quarantine/repair/selfUpdate/scenarios open only with a verified manager contract; market stays later',()=>{
  const base={verified:true,probe:'ok',locked:false,form:'desktop',manager:true}
  const policy=resolvePolicy({global:ini('mode=auto')})
  const view=decide(policy,base)
  assert.equal(view.mode,'delegated')
  assert.equal(view.adapter,'official-desktop')
  for(const k of ['delegate','quarantine','repair','selfUpdate','scenarios']) assert.equal(view.capabilities[k].allow,true,k)
  for(const k of ['local','engine','market']) {
    assert.equal(view.capabilities[k].allow,false,k)
  }
  assert.equal(view.capabilities.engine.code,'desktop')
  assert.equal(view.capabilities.market.code,'later')
  // 1.3.2-rc.3：桌面场景与委托同一套门控，不再 later。
  assert.equal(view.capabilities.scenarios.code,'ok')
  assert.equal(view.capabilities.inspect.allow,true)
  // 没有官方管理器 / 契约不符 → 仍只读，绝不 AUTO 放行委托。
  for(const manager of [false,undefined]) {
    const missing=decide(policy,{...base,manager})
    assert.equal(missing.mode,'read-only')
    assert.equal(missing.capabilities.delegate.code,'manager')
    assert.equal(missing.capabilities.quarantine.allow,false)
    assert.equal(missing.capabilities.repair.code,'manager')
    assert.equal(missing.capabilities.selfUpdate.code,'manager')
    assert.equal(missing.capabilities.scenarios.code,'manager')
    assert.equal(missing.capabilities.market.code,'manager')
  }
  // safe / bad-config / pending / failed / unverified / locked 都不能被委托绕过。
  for(const bad of [{mode:'safe'},{probe:'pending'},{probe:'failed'},{verified:false},{locked:true}]) {
    const v=decide(resolvePolicy({global:ini(bad.mode?`mode=${bad.mode}`:'mode=auto')}),{...base,...bad})
    assert.equal(v.capabilities.delegate.allow,false,JSON.stringify(bad))
    assert.equal(v.capabilities.quarantine.allow,false,JSON.stringify(bad))
    assert.equal(v.capabilities.repair.allow,false,JSON.stringify(bad))
    assert.equal(v.capabilities.selfUpdate.allow,false,JSON.stringify(bad))
    assert.equal(v.capabilities.scenarios.allow,false,JSON.stringify(bad))
    assert.equal(v.mode,'read-only',JSON.stringify(bad))
  }
  const mismatch=decide(resolvePolicy({global:ini('mode=web')}),base)
  assert.equal(mismatch.capabilities.delegate.allow,false)
  assert.equal(mismatch.capabilities.repair.allow,false)
  assert.equal(mismatch.capabilities.selfUpdate.allow,false)
  assert.equal(mismatch.capabilities.scenarios.allow,false)
  // packages=off 关闭委托动作；rescue=off 关闭隔离与安全救援；selfUpdate=off 只关自更新。
  const packagesOff=decide(resolvePolicy({global:ini('packages=off')}),base)
  assert.equal(packagesOff.capabilities.delegate.code,'disabled')
  assert.equal(packagesOff.capabilities.quarantine.allow,false)
  assert.equal(packagesOff.capabilities.scenarios.code,'disabled')
  // 1.3.2-rc.3：scenarios=off 只关场景；委托/其它能力不受影响。market 仍 later。
  const scenariosOff=decide(resolvePolicy({global:ini('scenarios=off')}),base)
  assert.equal(scenariosOff.capabilities.scenarios.code,'disabled')
  assert.equal(scenariosOff.capabilities.delegate.allow,true)
  assert.equal(scenariosOff.capabilities.market.code,'later')
  // repair 能力本身只看 base/rescue/manager；桌面入口仍要过 delegate 门（packages=off → delegate disabled，调用被拒）。
  assert.equal(packagesOff.capabilities.delegate.code,'disabled')
  assert.equal(packagesOff.capabilities.selfUpdate.allow,false)
  const rescueOff=decide(resolvePolicy({global:ini('rescue=off')}),base)
  assert.equal(rescueOff.capabilities.quarantine.code,'disabled')
  assert.equal(rescueOff.capabilities.repair.code,'disabled')
  assert.equal(rescueOff.capabilities.selfUpdate.allow,true)
  assert.equal(rescueOff.capabilities.delegate.allow,true)
  assert.equal(rescueOff.capabilities.scenarios.allow,true)
  const selfUpdateOff=decide(resolvePolicy({global:ini('selfUpdate=off')}),base)
  assert.equal(selfUpdateOff.capabilities.selfUpdate.code,'disabled')
  assert.equal(selfUpdateOff.capabilities.repair.allow,true)
  assert.equal(selfUpdateOff.capabilities.delegate.allow,true)
  assert.equal(selfUpdateOff.capabilities.scenarios.allow,true)
  // 外部控制器（console）上的 desktop 不能借 consolePolicy 连运行中的桌面服务；只有 repair 在已停机时才放行。
  const offline=decide(policy,{...base,surface:'console',running:false})
  assert.equal(offline.capabilities.repair.allow,true)
  assert.equal(offline.capabilities.engine.allow,false)
  assert.equal(offline.capabilities.delegate.allow,false)
  assert.equal(offline.capabilities.selfUpdate.allow,false)
  assert.equal(offline.capabilities.selfUpdate.code,'outside')
  assert.equal(offline.capabilities.scenarios.allow,false)
  assert.equal(offline.capabilities.scenarios.code,'outside')
  const online=decide(policy,{...base,surface:'console',running:true})
  assert.equal(online.capabilities.repair.allow,false)
  assert.equal(online.capabilities.delegate.allow,false)
  assert.equal(online.capabilities.selfUpdate.allow,false)
  assert.equal(online.capabilities.scenarios.allow,false)
  assert.equal(online.capabilities.scenarios.code,'offline')
  // web 形态保持原口径：场景/撤销仍受 local 能力；market 不因桌面放场景而变化。
  const web=decide(resolvePolicy({global:ini('mode=auto')}),{verified:true,probe:'ok',locked:false,form:'web'})
  assert.equal(web.mode,'local')
  assert.equal(web.capabilities.scenarios.allow,true)
  assert.equal(web.capabilities.market.allow,true)
  assert.equal(web.capabilities.delegate.allow,false)
})
test('failed commit leaves original intact, stale writes and accidental overwrite refused',t=>{
  const {loc}=layout(t)
  savePolicy(loc,'profile',{mode:'safe'})
  const before=readFileSync(loc.profile,'utf8')
  assert.throws(()=>savePolicy(loc,'profile',{mode:'web'}),/EXISTS/)
  assert.throws(()=>savePolicy(loc,'profile',{mode:'auto'},{replace:true,commit(){throw new Error('full')}}),/full/)
  assert.equal(readFileSync(loc.profile,'utf8'),before)
  assert.deepEqual(readdirSync(dirname(loc.profile)),['drydock.ini'])
  writeFileSync(loc.profile,Buffer.from([255,254]))
  assert.equal(getPolicy(loc).valid,false)
  assert.throws(()=>savePolicy(loc,'profile',{mode:'auto'},{replace:true}))
})
test('profile discovery filters package-manager directories',t=>{
  const {home}=layout(t)
  for(const n of ['desktop','other','node_modules','.pnpm','empty']){
    const dir=join(home,'profiles',n)
    mkdirSync(dir)
    if(n!=='empty')writeFileSync(join(dir,'package.json'),'{}')
  }
  assert.deepEqual(profiles(home),['web','desktop','other'])
  assert.deepEqual(profiles(join(home,'absent')),['web','desktop'])
})
test('service uses real path, anchor, install fingerprint and hot read on each write',async t=>{
  const {dir,ctx,loc,pc}=layout(t)
  const first=createRuntime(ctx,dir)
  assert.equal(first.current().mode,'read-only')
  await first.ready
  assert.equal(first.current().mode,'local')
  assert.equal(first.snapshot().probe.full,true)
  const next=createRuntime(ctx,dir)
  await next.ready
  assert.equal(next.snapshot().probe.full,false)
  pc.startedBundles.push('demo')
  const third=createRuntime(ctx,dir)
  await third.ready
  assert.equal(third.snapshot().probe.full,true)
  savePolicy(loc,'global',{mode:'safe'})
  assert.equal(third.current().code,'forced-safe')
  assert.equal(consolePolicy(dir,'engine').status,409)
  pc.name='desktop'
  assert.equal(third.current().mode,'read-only')
})
// 1.3.1 运行期重探：1.3.0 的首次探针只在构造时做，之后 profile/启动清单/引擎变了仍会沿用旧的 local 判定。
// 现由 current() 每次核对指纹；变化则立刻降为 pending/read-only，等完整重探 ok 才恢复。
test('runtime re-probes when fingerprint facts change after an ok probe',async t=>{
  const {dir,ctx}=layout(t)
  const rt=createRuntime(ctx,dir)
  await rt.ready
  assert.equal(rt.current().mode,'local')
  const before=rt.snapshot().probe
  assert.equal(before.phase,'ok')
  writeFileSync(join(dir,'package.json'),JSON.stringify({name:'changed',private:true,dependencies:{}}))
  const hot=rt.current()
  assert.equal(hot.mode,'read-only')
  assert.equal(hot.code,'pending')
  assert.equal(rt.snapshot().probe.phase,'pending')
  await rt.ready
  assert.equal(rt.current().mode,'local')
  assert.equal(rt.snapshot().probe.phase,'ok')
  assert.equal(rt.snapshot().probe.full,true)
  assert.notEqual(rt.snapshot().probe.fingerprint,before.fingerprint)
})
test('runtime re-probes when startedBundles changes and refuses stale-ok access until settled',async t=>{
  const {dir,ctx,pc}=layout(t)
  const rt=createRuntime(ctx,dir)
  await rt.ready
  assert.equal(rt.current().mode,'local')
  pc.startedBundles.push('added-plugin')
  assert.equal(rt.current().mode,'read-only')
  assert.equal(rt.current().code,'pending')
  await rt.ready
  assert.equal(rt.current().code,'ok')
  assert.equal(rt.snapshot().probe.full,true)
})
// 1.3.2-rc.2 真机修复：Electron 的 asar 里 stat().ino 每次调用递增 → 若把 ino 放进指纹，
// 真机 current() 每次都会判「指纹变了」→ pending → 只读，委托页永远起不来。
// 断言：identity 只由 size/mtime/ctime 组成（无 ino），同文件重复读取稳定，文件变了就变。
test('identity excludes ino so Electron asar anchors have a stable fingerprint',async t=>{
  const {dir}=layout(t)
  const file=join(dir,'package.json')
  const a=identity(file)
  assert.equal(a.split(':').length,3)
  assert.equal(identity(file),a)
  writeFileSync(file,JSON.stringify({name:'changed',private:true,dependencies:{}}))
  assert.notEqual(identity(file),a)
})
test('timeout is bounded and late evidence cannot grant access',async t=>{
  const {ctx,dir}=layout(t)
  let finish
  const rt=createRuntime(ctx,dir,{slow:()=>new Promise(r=>{finish=r}),timeout:15})
  await rt.ready
  finish(true)
  await new Promise(r=>setImmediate(r))
  assert.equal(rt.current().code,'probe-failed')
})
test('rejection and unavailable loader degrade without throwing',async t=>{
  const {ctx,dir,pc}=layout(t)
  for(const c of [ctx,{get(){throw new Error('missing')}}]){
    const rt=createRuntime(c,dir,{slow:async()=>{throw new Error('error')}})
    await rt.ready
    assert.equal(rt.current().mode,'read-only')
  }
  writeFileSync(pc.installAnchor,JSON.stringify({name:'@deepseek-ai/dsh',version:'0.4.0'}))
  assert.equal(createRuntime(ctx,dir).current().mode,'read-only')
})
test('cold-start probe timeout retries with backoff and recovers only after a real ok',async t=>{
  const {ctx,dir}=layout(t)
  let calls=0
  const rt=createRuntime(ctx,dir,{
    timeout:15,retryDelays:[20,30],
    slow:async()=>{calls++;if(calls===1)return new Promise(()=>{});return true}
  })
  await rt.ready
  assert.equal(rt.current().code,'probe-failed')
  assert.equal(calls,1)
  for(let i=0;i<100&&rt.current().mode!=='local';i++)await new Promise(r=>setTimeout(r,5))
  await rt.ready
  assert.ok(calls>=2,'定时器应在超时后重新探测')
  assert.equal(rt.snapshot().probe.phase,'ok')
  assert.equal(rt.current().adapter,'official-web')
  assert.equal(rt.current().capabilities.local.allow,true)
})
