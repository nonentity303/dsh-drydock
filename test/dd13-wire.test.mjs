// 1.3.1: official cache timestamps on the wire + nullable timestamps + unsafe anchor denies writes.
import test from 'node:test'
import assert from 'node:assert/strict'
import {writeFileSync} from 'node:fs'
import {openHost} from './dd13-host-fixture.mjs'

test('official cache timestamps match the wire codec on cold read, hit, forced refresh and degraded read',async t=>{
  let count=0,fail=false
  const h=openHost('web',()=>({
    listVersionExemptions:()=>({exemptions:{},warnings:[]}),
    listBundles(){
      if(fail)throw new Error('fixture unavailable')
      count++
      return [{name:'sample-wire',version:'1.0.0',enabled:true}]
    }
  }))
  t.after(()=>h.close())
  const cold=await h.rpc('officialBundles')
  assert.ok(cold.ok && cold.available)
  assert.equal(new Date(cold.cachedAt).toISOString(),cold.cachedAt)
  assert.equal((await h.rpc('officialBundles')).cachedAt,cold.cachedAt)
  assert.equal(count,1)
  const refreshed=await h.rpc('officialBundlesRefresh')
  assert.equal(count,2)
  assert.equal(refreshed.bundles[0].name,'sample-wire')
  assert.ok(Number.isFinite(Date.parse(refreshed.cachedAt)))
  assert.equal(typeof h.host.officialCache.stats().cachedAt,'number')
  fail=true
  const fallback=await h.rpc('officialBundlesRefresh')
  assert.equal(fallback.degraded,true)
  assert.equal(fallback.cachedAt,refreshed.cachedAt)
})
test('unavailable manager has nullable timestamp and unsafe anchor version denies operations',async t=>{
  const h=openHost('web')
  t.after(()=>h.close())
  assert.equal((await h.rpc('officialBundles')).cachedAt,null)
  assert.equal((await h.rpc('policyStatus')).mode,'local')
  writeFileSync(h.ctx.profileContext.installAnchor,JSON.stringify({name:'@deepseek-ai/dsh',version:'0.1.7-rc.1'}))
  assert.equal((await h.rpc('policyStatus')).mode,'read-only')
  await assert.rejects(h.host.scenarioSave('blocked'))
})
