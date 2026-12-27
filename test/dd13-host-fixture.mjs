// 1.3.1 隔离 Cordis 测试外壳：用真实 PluginManagerPro、Typert codec 与 manifest（非 mock 返回）。
// 源自 1.3.x dev.4 的 demo/host.mjs（仅作测试工具使用，不随包发布）。
import {join,dirname} from 'node:path'
import {writeFileSync,rmSync} from 'node:fs'
import {pathToFileURL} from 'node:url'
import {PluginManagerPro} from '../lib/index.js'
import {TYPERT} from '../lib/remote.js'
import {profile,inProfile} from './dd13-fixture.mjs'

export const contracts = new Map(TYPERT.invocations.map(x=>[x.method,x]))
export function openHost(form='web',serviceFactory,options={}) {
  const dir=profile('drydock demo ',form),home=dirname(dirname(dir))
  writeFileSync(join(dir,'package.json'),JSON.stringify({name:'dd-sample',private:true,dependencies:{},dsh:{profile:{bundles:[]}}}))
  writeFileSync(join(dir,'cordis.patch.yml'),'[]\n')
  const callbacks = new Map()
  let manager
  const extraEntries = options.entries ?? []
  const ctx=inProfile({
    loader:{ctx:{baseUrl:pathToFileURL(dir+'/').href},entries:()=>extraEntries,resolve:id=>id==='plugin-manager'?{options:{name:'@deepseek-ai/dsh-plugin-manager'}}:extraEntries.find(e=>e.id===id)},
    reflect:{provide(){}}, logger:{info(){}},
    on:(event,fn)=>callbacks.set(event,fn),
    inject:(names,ok,fail)=>names.includes('pluginManager') && manager ? ok(ctx) : fail?.(),
    get:key=>key==='profileContext'?ctx.profileContext:key==='pluginManager'?manager:key==='agents'?options.agents:undefined,
    get pluginManager(){return manager}
  })
  manager=serviceFactory?.(ctx.profileContext)
  const host=new PluginManagerPro(ctx,{preheat:false})
  async function rpc(name,...args){
    const d=contracts.get(name)
    if (!d || d.parameters.length!==args.length) throw new Error('RPC_SHAPE')
    const inputs=d.parameters.map((p,i)=>p.codec.create().parse(args[i]))
    return d.result.create().parse(await host[name](...inputs))
  }
  return {dir,home,ctx,host,rpc,manager,callbacks,
    swap(next){manager=next},close:()=>rmSync(home,{recursive:true,force:true,maxRetries:3})}
}
