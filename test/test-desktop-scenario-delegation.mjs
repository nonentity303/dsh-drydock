#!/usr/bin/env node
// 1.3.2-rc.3：桌面场景方案 host 合同 —— 侧车 CRUD、只读 dry-run、经官方 setPluginEnabled 应用、跳过保护/不可寻址项、整批撤销与策略门控。
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {openHost} from './dd13-host-fixture.mjs'
import {paths, savePolicy} from '../lib/dd13-config.mjs'
import {hostedEntry, makeOfficialStub} from './dd13-delegation-stub.mjs'

const manifestText = (h) => readFileSync(join(h.dir, 'package.json'), 'utf8')
const callsTo = (h, name) => h.manager.calls.filter((call) => call[0] === name)

// —— 1. 保存/预览/应用/撤销/更新/删除；全程不直接写 profile，受保护与不可寻址项被跳过 ——
{
  const entries = [
    hostedEntry('p1', 'demo-a', true),
    hostedEntry('p2', 'demo-b', false),
    hostedEntry('p3', 'loader', true),
    hostedEntry('p4', 'demo-market', true)
  ]
  const plugins = [
    {entryId: 'p1', enabled: false}, {entryId: 'p2', enabled: true},
    {entryId: 'p3', enabled: false}, {entryId: 'p4', enabled: false, readOnlyReason: 'unaddressable'}
  ]
  const h = openHost('desktop', (pc) => makeOfficialStub(pc, {entries, plugins}), {entries})
  try {
    const before = manifestText(h)
    const view = await h.rpc('policyStatus')
    assert.equal(view.capabilities.delegate.allow, true)
    assert.equal(view.capabilities.scenarios.allow, true)
    assert.equal(view.capabilities.market.code, 'later')
    const saved = await h.rpc('scenarioSave', '工作')
    assert.equal(saved.scenarios.length, 1)
    const scenario = saved.scenarios[0]
    assert.equal(typeof scenario.id, 'string')
    assert.deepEqual(scenario.states, {'demo-a': false, 'demo-b': true, loader: false, 'demo-market': false})
    assert.deepEqual(scenario.counts, {enabled: 1, disabled: 3})
    assert.equal((await h.rpc('scenarioList')).scenarios[0].name, '工作')
    await assert.rejects(h.rpc('scenarioSave', '工作'), /已存在/)
    assert.equal(manifestText(h), before, '保存场景只写 drydock 侧车，不改 profile 清单')
    assert.equal(callsTo(h, 'setPluginEnabled').length, 0, '保存/列出场景不调用官方 manager')

    // 模拟运行态发生变化：前两项需要应用；loader 是救援保护条目，演示市场条目官方报 unaddressable。
    Object.assign(entries[0], {disabled: false, fiber: {state: 2}})
    Object.assign(entries[1], {disabled: true, fiber: {state: 0}})
    Object.assign(entries[2], {disabled: false, fiber: {state: 2}})
    Object.assign(entries[3], {disabled: false, fiber: {state: 2}})
    for (const id of ['p1', 'p2']) h.manager.plugins.get(id).enabled = entries.find((entry) => entry.id === id).disabled === false
    h.manager.plugins.get('p3').enabled = true
    h.manager.plugins.get('p4').enabled = true

    const preview = await h.rpc('scenarioApply', scenario.id, true)
    assert.equal(callsTo(h, 'setPluginEnabled').length, 0, 'dry-run 不调用官方写方法')
    assert.equal(callsTo(h, 'listPlugins').length > 0, true, 'dry-run 可以只读检查官方可写性')
    assert.equal((await h.rpc('operationHistory')).operations.length, 0, 'dry-run 不记历史')
    const pv = Object.fromEntries(preview.items.map((item) => [item.configId, item]))
    assert.deepEqual(Object.keys(pv).sort(), ['demo-a', 'demo-b', 'demo-market', 'loader'])
    for (const item of preview.items) { assert.equal(item.changed, true); assert.equal(item.status, null) }
    assert.equal(pv['demo-a'].current, true)
    assert.equal(pv['demo-a'].enabled, false)
    assert.equal(pv['demo-a'].protected, false)
    assert.equal(pv['demo-a'].reason, null)
    assert.equal(pv['demo-b'].current, false)
    assert.equal(pv['demo-b'].enabled, true)
    assert.equal(pv.loader.protected, true)
    assert.equal(typeof pv.loader.reason, 'string')
    assert.equal(pv['demo-market'].protected, true)
    assert.match(pv['demo-market'].reason, /没有可写的 profile 补丁目标|mkt-/)

    const applied = await h.rpc('scenarioApply', scenario.id, false)
    assert.deepEqual(callsTo(h, 'setPluginEnabled').map((call) => call.slice(1)), [['p1', false], ['p2', true]])
    const ai = Object.fromEntries(applied.items.map((item) => [item.configId, item]))
    assert.equal(ai['demo-a'].status, 'changed')
    assert.match(ai['demo-a'].reason, /重启桌?面?应用?|重启/)
    assert.equal(ai['demo-b'].status, 'changed')
    assert.match(ai['demo-b'].reason, /重启|已保存/)
    assert.equal(ai.loader.status, 'skipped')
    assert.equal(ai.loader.protected, true)
    assert.match(ai.loader.reason, /救援保护/)
    assert.equal(ai['demo-market'].status, 'skipped')
    assert.match(ai['demo-market'].reason, /没有可写的 profile 补丁目标|mkt-/)
    assert.equal(applied.snapshot.policy.mode, 'delegated')
    assert.equal(h.manager.plugins.get('p1').enabled, false)
    assert.equal(h.manager.plugins.get('p2').enabled, true)
    assert.equal(h.manager.plugins.get('p3').enabled, true, '保护项未被改动')
    assert.equal(h.manager.plugins.get('p4').enabled, true, '不可寻址项未被改动')
    let history = (await h.rpc('operationHistory')).operations
    assert.equal(history.length, 1)
    assert.equal(history[0].action, 'scenario-apply')
    assert.equal(history[0].undo.type, 'patch-state')
    assert.match(history[0].detail, /2 项切换.*2 项跳过/)
    const disk = JSON.parse(readFileSync(join(h.dir, 'plugin-manager.json'), 'utf8'))
    assert.deepEqual(disk.history.at(-1).undo.steps, [
      {op: 'set-plugin-enabled', entryId: 'p2', enabled: false},
      {op: 'set-plugin-enabled', entryId: 'p1', enabled: true}
    ])
    assert.equal(manifestText(h), before)

    const undone = await h.rpc('undoOperation', history[0].id)
    assert.equal(undone.ok, true)
    assert.deepEqual(callsTo(h, 'setPluginEnabled').slice(-2).map((call) => call.slice(1)), [['p2', false], ['p1', true]])
    assert.equal(h.manager.plugins.get('p1').enabled, true)
    assert.equal(h.manager.plugins.get('p2').enabled, false)
    assert.equal((await h.rpc('operationHistory')).operations[0].undone, true)
    assert.equal(manifestText(h), before)

    // 更新场景：捕获当前运行态；删除后列表为空；未知 id 安全报错。
    const updated = await h.rpc('scenarioUpdate', scenario.id)
    assert.deepEqual(updated.scenarios[0].states, {
      'demo-a': true, 'demo-b': false, loader: true, 'demo-market': true
    })
    assert.equal(typeof updated.scenarios[0].updatedAt, 'string')
    assert.equal(manifestText(h), before)
    const deleted = await h.rpc('scenarioDelete', scenario.id)
    assert.equal(deleted.scenarios.length, 0)
    await assert.rejects(h.rpc('scenarioApply', 'missing', true), /场景不存在/)
    await assert.rejects(h.rpc('scenarioDelete', 'missing'), /场景不存在/)
    assert.equal(callsTo(h, 'setPluginEnabled').length, 4, '只有两次应用与两次撤销调用官方写接口')
  } finally { h.close() }
}

// —— 2. 失败与重启提示：restart-required 仍算 changed；官方失败记 failed 且不进撤销；无变更不记历史 ——
{
  const entries = [hostedEntry('p1', 'demo-a', false), hostedEntry('p2', 'demo-b', false), hostedEntry('p3', 'demo-c', false)]
  const opts = {entries}
  opts.setPluginEnabled = (id) => id === 'p2'
    ? ({changed: true, application: 'applied'})
    : id === 'p3'
      ? ({changed: false, application: 'failed', stage: 'enable', target: id, error: {code: 'unknown-plugin'}})
      : undefined
  const h = openHost('desktop', (pc) => makeOfficialStub(pc, opts), {entries})
  try {
    const saved = await h.rpc('scenarioSave', '混合结果')
    const id = saved.scenarios[0].id
    for (const entry of entries) entry.disabled = true
    // 都改为目标启用：p1 restart-required→changed；p2 applied→changed；p3 failed→failed。
    const result = await h.rpc('scenarioApply', id, false)
    const by = Object.fromEntries(result.items.map((item) => [item.configId, item]))
    assert.equal(by['demo-a'].status, 'changed')
    assert.match(by['demo-a'].reason, /重启/)
    assert.equal(by['demo-b'].status, 'changed')
    assert.equal(by['demo-b'].reason, null)
    assert.equal(by['demo-c'].status, 'failed')
    assert.equal(typeof by['demo-c'].reason, 'string')
    const history = (await h.rpc('operationHistory')).operations
    assert.equal(history.length, 1)
    const disk = JSON.parse(readFileSync(join(h.dir, 'plugin-manager.json'), 'utf8'))
    assert.deepEqual(disk.history.at(-1).undo.steps.map((step) => step.entryId), ['p2', 'p1'], '只撤销成功项且倒序')
    assert.equal(disk.history.at(-1).undo.steps.some((step) => step.entryId === 'p3'), false)
    // 当前所有条目都被 stub 置为 enabled（未失败项），再次保存同一目标不产生写调用/新历史。
    const again = await h.rpc('scenarioSave', '现状')
    const callsBefore = callsTo(h, 'setPluginEnabled').length
    const noop = await h.rpc('scenarioApply', again.scenarios[0].id, false)
    assert.equal(noop.items.every((item) => item.changed === false && item.status === 'none'), true)
    assert.equal(callsTo(h, 'setPluginEnabled').length, callsBefore)
    assert.equal((await h.rpc('operationHistory')).operations.length, 1, '无变更不追加历史')
  } finally { h.close() }
}

// —— 3. 策略门控：scenarios=off / packages=off / manager 缺失均在入口拒绝，读列表与侧车仍在 ——
{
  const entries = [hostedEntry('p1', 'demo-a', false)]
  const h = openHost('desktop', (pc) => makeOfficialStub(pc, {entries}), {entries})
  try {
    await h.rpc('scenarioSave', '保留的场景')
    const loc = paths(h.home, 'desktop')
    const before = manifestText(h)
    savePolicy(loc, 'profile', {scenarios: 'off'})
    const view = await h.rpc('policyStatus')
    assert.equal(view.capabilities.scenarios.allow, false)
    assert.equal(view.capabilities.scenarios.code, 'disabled')
    await assert.rejects(h.rpc('scenarioSave', '不能保存'), (error) => error.code === 'disabled')
    await assert.rejects(h.rpc('scenarioUpdate', (await h.rpc('scenarioList')).scenarios[0].id), (error) => error.code === 'disabled')
    await assert.rejects(h.rpc('scenarioApply', (await h.rpc('scenarioList')).scenarios[0].id, true), (error) => error.code === 'disabled')
    assert.equal((await h.rpc('scenarioList')).scenarios.length, 1, '只读列表在 scenarios=off 时仍可看')
    assert.equal(callsTo(h, 'setPluginEnabled').length, 0)
    assert.equal(manifestText(h), before)
  } finally { h.close() }
}
{
  const entries = [hostedEntry('p1', 'demo-a', false)]
  const h = openHost('desktop', (pc) => makeOfficialStub(pc, {entries}), {entries})
  try {
    savePolicy(paths(h.home, 'desktop'), 'profile', {packages: 'off'})
    const view = await h.rpc('policyStatus')
    assert.equal(view.capabilities.delegate.allow, false)
    assert.equal(view.capabilities.scenarios.allow, false)
    assert.equal(view.capabilities.scenarios.code, 'disabled')
    for (const [name, args] of [
      ['scenarioSave', ['关闭时不能保存']], ['scenarioApply', ['missing', true]],
      ['undoOperation', ['missing']], ['officialSetBundleEnabled', ['@deepseek-ai/dsh-demo', true]],
      ['setEnabled', ['p1', false]]
    ]) await assert.rejects(h.rpc(name, ...args), (error) => error.code === 'disabled', name)
    assert.equal(h.manager.calls.length, 0)
    const before = manifestText(h)
    assert.equal(manifestText(h), before)
  } finally { h.close() }
}
{
  const h = openHost('desktop')
  try {
    const view = await h.rpc('policyStatus')
    assert.equal(view.mode, 'read-only')
    assert.equal(view.capabilities.scenarios.allow, false)
    assert.equal(view.capabilities.scenarios.code, 'manager')
    for (const [name, args] of [['scenarioSave', ['不能保存']], ['scenarioApply', ['missing', false]], ['undoOperation', ['missing']]]) {
      await assert.rejects(h.rpc(name, ...args), (error) => error.code === 'manager', name)
    }
  } finally { h.close() }
}
console.log('PASS 1.3.2-rc.3 · desktop scenario delegation')
