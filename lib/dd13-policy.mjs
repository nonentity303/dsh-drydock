// Shared by the browser, the CLI and the host. No environment reads here.
// 1.3.2：桌面形态在官方 pluginManager 契约成立时开放委托（delegate / quarantine）；
// 1.3.2-rc.2 起桌面委托再开放 selfUpdate（官方 updateBundle）与 repair（安全救援：fixProfile / repairHarness / restartHarness 手动指引）；
// 1.3.2-rc.3：桌面委托开放 scenarios（场景保存/更新/删除/应用，走官方 setPluginEnabled；同受 packages=off / scenarios=off / manager / 锁门控）；
// 市场安装仍记为 later（1.3.3 批次）。
export const release = '1.3.2'
export const isName = value => typeof value === 'string' &&
  /^[a-zA-Z0-9][\w.-]{0,63}$/.test(value) && !/[.]$/.test(value) &&
  !/^(?:node_modules|con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(value)
export function port(value) {
  return ['string', 'number'].includes(typeof value) && /^\d{1,5}$/.test(String(value)) &&
    +value >= 1 && +value <= 65535 ? Number(value) : null
}

const fields = Object.freeze({
  mode: ['auto','safe','web','desktop'],
  adapter: 'name',
  label: 'name',
  controlPort: 'port',
  rescuePort: 'port',
  packages: ['auto','off'],
  rescue: ['auto','off'],
  selfUpdate: ['auto','off'],
  market: ['auto','off'],
  scenarios: ['auto','off']
})
const defaults = Object.freeze({
  mode:'auto', adapter:'auto', label:'auto', controlPort:3081, rescuePort:3082,
  packages:'auto', rescue:'auto', selfUpdate:'auto', market:'auto', scenarios:'auto'
})
function normalize(k,v) {
  const rule = fields[k]
  if (rule === 'name') return isName(v) ? v : null
  if (rule === 'port') return port(v)
  return Array.isArray(rule) && rule.includes(v) ? v : null
}

// An invalid layer cannot partially grant access. Unknown future keys are retained
// on disk, ignored at runtime and reported without echoing their values.
export function parseIni(text = '') {
  const issues = [], values = {}, lines = []
  const issue = (line,code,level='error') => issues.push({line,code,level})
  if (typeof text !== 'string' || text.length > 32768 || /[\x00-\x08\x0b\x0c\x0e-\x1f\ufffd]/.test(text)) {
    issue(0,'invalid-file')
    return {ok:false, values, issues, lines}
  }
  let section = ''
  for (const [idx,raw] of text.replace(/^\ufeff/,'').split(/\r?\n/).entries()) {
    const line = idx+1, s = raw.trim(), item = {raw,section}
    lines.push(item)
    if (!s || /^[;#]/.test(s)) continue
    const h = s.match(/^\[([a-zA-Z][\w.-]{0,63})\]$/)
    if (h) {
      item.header = section = h[1]
      if (section !== 'drydock') issue(line,'foreign-section','warning')
      continue
    }
    if (section && section !== 'drydock') continue
    const kv = s.match(/^([a-zA-Z][\w.-]{0,63})\s*=\s*(.*?)\s*$/)
    if (!kv || !section) { issue(line,'syntax'); continue }
    const [,k,v] = kv
    if (!Object.hasOwn(fields,k)) { issue(line,'unknown-key','warning'); continue }
    if (Object.hasOwn(values,k)) { issue(line,'duplicate'); continue }
    item.key = k
    const value = normalize(k,v)
    if (value === null) issue(line,'invalid-'+k)
    else values[k] = value
  }
  if (values.controlPort && values.controlPort === values.rescuePort) issue(0,'same-port')
  const ok = !issues.some(e => e.level === 'error')
  return {ok, values:ok ? values : {}, issues, lines}
}
export function editIni(original, changes) {
  const parsed = parseIni(original)
  if (!parsed.ok) throw new Error('INVALID_EXISTING_INI')
  const todo = new Map()
  for (const [key,v] of Object.entries(changes)) {
    if (!Object.hasOwn(fields,key) || normalize(key,v) === null) throw new Error('INVALID_OPTION')
    todo.set(key,normalize(key,v))
  }
  const output = []
  let insertAt = -1
  for (const {header,section,raw,key} of parsed.lines) {
    if (key && todo.has(key)) {
      output.push(key+'='+todo.get(key))
      todo.delete(key)
    } else output.push(raw)
    if (header === 'drydock' || (!header && section === 'drydock')) insertAt = output.length
  }
  if (insertAt < 0) {
    if (!original) output.length = 0
    output.push('[drydock]')
    insertAt = output.length
  }
  while (insertAt > 0 && output[insertAt-1] === '') insertAt--
  output.splice(insertAt,0,...Array.from(todo,([k,v])=>k+'='+v))
  const next = output.join('\n').replace(/\n*$/,'\n')
  if (!parseIni(next).ok) throw new Error('INVALID_MERGE')
  return next
}

export function resolvePolicy({global='',profile='',env={},cli={}}={}) {
  const values = {...defaults}
  const source = Object.fromEntries(Object.keys(defaults).map(k=>[k,'builtin']))
  const issues = []
  for (const [scope,input] of Object.entries({global,profile,env,cli})) {
    let result
    try {
      result = ['env','cli'].includes(scope)
        ? parseIni(editIni('',input)) : parseIni(input)
    } catch { result = {values:{},issues:[{line:0,level:'error',code:'bad-option'}]} }
    for (const e of result.issues) issues.push({...e,source:scope})
    for (const [k,v] of Object.entries(result.values)) {
      values[k] = v
      source[k] = scope
    }
  }
  if (values.controlPort === values.rescuePort) issues.push({source:'merged',line:0,level:'error',code:'same-port'})
  return {values,source,issues,valid:!issues.some(e=>e.level==='error')}
}

export const adapters = Object.freeze({
  web:Object.freeze({id:'official-web', route:'local', takeover:true}),
  desktop:Object.freeze({id:'official-desktop', route:'delegated', takeover:false}),
  safe:Object.freeze({id:'safe', route:'read-only', takeover:false})
})
export const labels = Object.freeze({
  inspect:'只读诊断', local:'本地包操作', engine:'启停 Web 引擎', repair:'写入修复',
  delegate:'委托包操作', selfUpdate:'管理器自更新', quarantine:'停用异常插件',
  market:'市场安装', scenarios:'场景应用'
})
export const reasons = Object.freeze({
  'ok':'允许', 'bad-config':'配置损坏，已回落到只读基线', 'forced-safe':'策略指定只读',
  'unverified':'缺少可信宿主证据', 'mismatch':'策略与运行环境不符', 'pending':'正在复核宿主',
  'probe-failed':'探测失败或超时', 'locked':'官方管理器繁忙或锁状态未知',
  'desktop':'桌面应用持有引擎，禁止直接写入', 'web':'仅桌面宿主使用官方委托',
  'manager':'官方管理器缺失或契约不符', 'disabled':'策略已关闭此功能',
  'later':'当前批次尚未开放', 'offline':'桌面应用未确认完全退出', 'outside':'外部控制台不连接运行中的桌面服务',
  'unknown':'未登记此操作'
})

// Facts originate in the host. The wire API accepts commands only, never facts or grants.
export function decide(policy,facts) {
  const p = policy.values, form = facts.form
  const candidate = ['web','desktop'].includes(form) ? adapters[form] : adapters.safe
  const gate = !policy.valid ? 'bad-config' : p.mode === 'safe' ? 'forced-safe' :
    candidate === adapters.safe || facts.verified !== true ? 'unverified' :
    (p.mode !== 'auto' && p.mode !== form) || (p.adapter !== 'auto' && p.adapter !== candidate.id) ? 'mismatch' :
    facts.probe === 'pending' ? 'pending' : facts.probe !== 'ok' ? 'probe-failed' : null
  const desktop = form === 'desktop'
  const outside = facts.surface === 'console'
  const busy = facts.locked !== false ? 'locked' : null
  const running = desktop && outside && facts.running !== false ? 'offline' : null
  const base = gate || busy || running
  const packages = p.packages === 'off' ? 'disabled' : null
  const rescue = p.rescue === 'off' ? 'disabled' : null
  const local = base || (desktop ? 'desktop' : null)
  // 1.3.1：桌面官方委托只在「非外部控制台 + 运行环境事实成立 + 官方管理器契约可用」时开放。
  // 管理器缺失/契约不符 -> 'manager'；外部控制台（3081/3082 等离线控制面）不连运行中的桌面服务。
  const delegated = base || (outside ? 'outside' : !desktop ? 'web' :
    facts.manager === true ? null : 'manager')
  const via = desktop ? delegated : local
  // 1.3.2-rc.3：场景不再押后 —— 桌面走官方 setPluginEnabled（不写 patch、不跑 pnpm），与委托共用同一套门控：
  // base（只读/锁/探测/外部控制台）、packages=off、scenarios=off、manager 缺失都拒绝。
  // 市场安装仍保持桌面 later（1.3.3 批次），本轮不放开。
  const marketLater = release !== '1.3.3' && desktop ? 'later' : null
  // 1.3.2-rc.2：桌面自更新改走官方插件管理器（updateBundle），不再保持 later；
  // 外部控制台/只读/管理器缺失仍拒绝，selfUpdate=off 仍收紧。
  const selfUpdate = desktop ? (base || (outside ? 'outside' : facts.manager === true ? null : 'manager')) : local
  // 1.3.2-rc.2：桌面安全救援开放（只走官方委托的 setBundleEnabled / setPluginEnabled 与手动重启指引，不写 profile 清单/补丁）；
  // 外部控制台 desktop 仍按原逻辑：base || rescue || null（停机时放行）。
  const repair = base || rescue || (desktop && !outside ? (facts.manager === true ? null : 'manager') : null)
  const denial = {
    inspect:null, local:local || packages, engine:local || rescue,
    repair,
    delegate:delegated || packages, selfUpdate:selfUpdate || packages || (p.selfUpdate === 'off' ? 'disabled' : null),
    quarantine:via || rescue || packages,
    market:via || packages || marketLater || (p.market === 'off' ? 'disabled' : null),
    scenarios:via || packages || (p.scenarios === 'off' ? 'disabled' : null)
  }
  const capabilities = Object.fromEntries(Object.entries(denial).map(([k,v]) =>
    [k, Object.freeze({allow:v === null,code:v || 'ok',reason:reasons[v || 'ok']})]))
  const blocked = !Object.values(capabilities).slice(1).some(c=>c.allow)
  const code = base || (blocked ? (desktop ? denial.delegate : denial.local) : 'ok')
  return Object.freeze({form,adapter:gate ? 'safe' : candidate.id, mode:blocked ? 'read-only' :
    desktop && outside ? 'offline' : candidate.route, code, reason:reasons[code],
    capabilities:Object.freeze(capabilities)})
}
export function assertCapability(view,key) {
  const c = typeof key === 'string' && Object.hasOwn(view.capabilities,key) ? view.capabilities[key] : null
  if (!c?.allow) throw Object.assign(new Error(c?.reason || reasons.unknown),{code:c?.code || 'unknown'})
  return true
}
