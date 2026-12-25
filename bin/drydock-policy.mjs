#!/usr/bin/env node
import {parseArgs} from 'node:util'
import {getPolicy, paths, profiles} from '../lib/dd13-config.mjs'
import {decide} from '../lib/dd13-policy.mjs'

try {
  const {values} = parseArgs({options:{home:{type:'string'},profile:{type:'string'},mode:{type:'string'},
    list:{type:'boolean'},help:{type:'boolean'}}})
  const home = values.home || process.env.DSH_HOME
  if (values.help || !home) {
    console.log('drydock-policy --home DIR [--profile web|desktop|NAME] [--list] [--mode safe]')
    if (!values.help) process.exitCode=2
  } else if (values.list) console.log(JSON.stringify(profiles(home)))
  else {
    const name=values.profile || 'web'
    const env = {}
    if (process.env.DSH_LAUNCHER_PORT) env.controlPort=process.env.DSH_LAUNCHER_PORT
    if (process.env.DSH_RESCUE_PORT) env.rescuePort=process.env.DSH_RESCUE_PORT
    const p = getPolicy(paths(home,name),{env,cli:values.mode?{mode:values.mode}:{}})
    const preview = decide(p,{form:name,verified:false,probe:'unknown'})
    console.log(JSON.stringify({name,homeSource:values.home?'cli':'DSH_HOME',...p,offline:preview,
      note:'离线只读。生效能力须从运行中宿主的 policyStatus 获取。'},null,2))
    if(!p.valid) process.exitCode=1
  }
} catch { console.error('无法读取配置，请检查选项与目录'); process.exitCode=2 }
