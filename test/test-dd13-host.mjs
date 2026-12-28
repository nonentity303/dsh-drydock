// 1.3.1 host contract: 真实 PluginManagerPro + Typert 编解码，逐表单验证策略与写入口。
import assert from 'node:assert/strict'
import {readFileSync,writeFileSync,unlinkSync} from 'node:fs'
import {join} from 'node:path'
import {paths,savePolicy} from '../lib/dd13-config.mjs'
import {mutations,readMethods} from '../lib/dd13-runtime.mjs'
import {release} from '../lib/dd13-policy.mjs'
import {openHost,contracts} from './dd13-host-fixture.mjs'

for (const method of contracts.keys()) {
  assert.ok(readMethods.has(method) || Object.hasOwn(mutations,method),
    'classify '+method+' (未分类的 RPC 不会受策略门禁)')
}
for(const form of ['web','desktop','community']) {
  const h=openHost(form)
  try {
    h.host.runSelfUpdateCli=()=>{throw new Error("unexpected CLI dispatch")}
    const view=await h.rpc('policyStatus')
    const snap=await h.rpc('list')
    assert.deepEqual(snap.policy,view)
    const file=join(h.dir,'package.json'), before=readFileSync(file,'utf8')
    const loc=paths(h.home,form)
    if(form==='web'){
      assert.equal(view.mode,'local')
      await h.rpc('scenarioSave','工作')
      assert.equal((await h.rpc('scenarioList')).scenarios.length,1)
      savePolicy(loc,'profile',{scenarios:'off'})
      await assert.rejects(h.rpc('scenarioSave','受限'),{code:'disabled'})
      // Deny a queued write if an external wizard restricts policy in the meantime.
      let releaseQueue
      h.host.mutationTail=new Promise(r=>{releaseQueue=r})
      const operation=h.rpc('setSourceOverride','demo','local')
      await new Promise(r=>setImmediate(r))
      savePolicy(loc,'profile',{mode:'safe'},{replace:true})
      releaseQueue()
      await assert.rejects(operation,{code:'forced-safe'})
      writeFileSync(loc.profile,'[drydock]\nmode=auto\n')
      writeFileSync(join(h.dir,'package.json.lock'),'busy')
      await assert.rejects(h.rpc('setEnabled','id',false),{code:'locked'})
      unlinkSync(join(h.dir,'package.json.lock'))
      writeFileSync(loc.profile,'[drydock]\nmode=unknown\n')
      assert.equal((await h.rpc('list')).policy.mode,'read-only')
    } else {
      assert.equal(view.mode,'read-only')
      assert.equal(view.adapter,form==='community'?'safe':'official-desktop')
    }
    for(const method of Object.keys(mutations)){
      assert.equal(typeof h.host[method],'function')
      if (form === 'desktop' && method === 'cancelInstall') {
        // 1.3.2-rc.2（B-1）：桌面 cancelInstall 绕过 await ready/总闸（安装持锁时也要能取消）→
        // 管理器缺失时不 reject，而是方法体内 catch 返回 failed 结果（见 test-desktop-install-delegation）。
        const cancelled = await h.rpc('cancelInstall', 'probe')
        assert.equal(cancelled.ok, false)
        assert.equal(cancelled.status, 'failed')
        assert.match(cancelled.message, /官方插件管理器不可用/)
        continue
      }
      await assert.rejects(async()=>h.host[method](),e=>!!e.code && e.code!=='ERR_ASSERTION',method)
    }
    assert.equal(readFileSync(file,'utf8'),before)
    assert.equal((await h.rpc('verifyProfile')).ok,true)
    console.log(form,view.adapter,view.mode,view.probe.fastMs+' ms',Object.keys(mutations).length+' protected')
  } finally { h.close() }
}

// 1.3.1 运行期热重探：在同一个宿主上改了 profile 清单（指纹变化）→ 立刻拒绝写；重新 ok 后才恢复。
// 这是对 1.3.0「构造时探一次、之后死用」缺陷的端到端回归。
{
  const h=openHost('web')
  try {
    await h.host.dd.ready
    const rt=h.host.dd
    assert.equal(rt.current().mode,'local')
    writeFileSync(join(h.dir,'package.json'),JSON.stringify({name:'dd-sample',private:true,dependencies:{},dsh:{profile:{bundles:['late']}}}))
    assert.equal(rt.current().mode,'read-only')
    assert.equal(rt.current().code,'pending')
    // 写入口 await dd.ready：等的是「指纹变化后新起的那一轮」重探，而不是复用旧 ok；重探 ok 后恢复可写。
    await rt.ready
    assert.equal(rt.current().code,'ok')
    assert.equal(rt.snapshot().probe.full,true)
    await h.rpc('scenarioSave','重探后恢复可写')
  } finally { h.close() }
}
console.log('PASS '+release+' · PluginManagerPro + Typert host input/output codecs')
