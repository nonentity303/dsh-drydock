import React, {useState} from 'react'
export function PolicyStatus({policy,api}) {
  const [message,set] = useState('')
  if (!policy) return null
  const run = async(name)=>{
    try {
      const result = await api[name]()
      set(name==='diagnose' ? '诊断发现 '+result.issues.length+' 项' : '启动自检发现 '+result.issues.length+' 项')
    } catch { set('检查未完成，请刷新后重试') }
  }
  return <section data-drydock-policy={policy.mode} aria-label="运行策略"
    style={{padding:'10px 12px',fontSize:13,border:'1px solid currentColor',borderRadius:8,lineHeight:1.7}}>
    <b>{policy.adapter} · {policy.mode}</b>　{policy.code==='ok' ? '' : policy.reason}
    {policy.mode==='delegated' ? <div>桌面委托：启停 / 更新 / 卸载 / 安装 / 安全救援 / 本插件自更新交给官方插件管理器执行；市场、场景、自动隔离、换源与下载目录暂未开放。</div> : null}
    <details><summary>生效配置与能力</summary>
      <p>DSH {policy.probe.version} · {policy.probe.phase} · {policy.probe.fastMs} ms</p>
      {Object.entries(policy.values).map(([k,v])=><div key={k}>{k} = {String(v)} ({policy.source[k]})</div>)}
      {policy.issues.map((problem,i)=><div key={i}>{problem.source} L{problem.line} · {problem.code}</div>)}
      {Object.entries(policy.capabilities).map(([k,v])=><div key={k}>{k} · {v.reason}</div>)}
    </details>
    {api && <div><button onClick={()=>run('diagnose')}>只读诊断</button>{' '}
      <button onClick={()=>run('verifyProfile')}>启动自检</button> <span aria-live="polite">{message}</span></div>}
  </section>
}
