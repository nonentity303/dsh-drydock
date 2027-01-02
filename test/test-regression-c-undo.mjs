#!/usr/bin/env node
// 1.3.2 P1-C 回归：场景/启停撤销不得假成功（Web patch-state 宿主 + 桌面官方委托）。
//
// 真实根因（探针用 DSH 0.3.0-rc.5 的 cordis-plugin-loader 1.2.1 + cordis-plugin-include 1.2.1 实跑）：
// profile 的全部条目都挂在 id="include" 的 Include 子树里，root loader.store 只有 ['include']；
// loader.entries() 递归能枚举到 options.id="ui-settings-web-search" 的条目，但
// loader.resolve("ui-settings-web-search") 是 **throw**（EntryTree.resolve），不是返回 undefined。
// 旧 undoOperation 把 `resolve(...) || entries().some(...)` 整体包在同一个 try 里：
// resolve 一抛错，entries 回退也被一起吞掉 → exists=false → continue → 仍记录 undone=true。
// 所以本文件的 Web 夹具特意复刻「嵌套 Include 子树 + resolve 抛错」语义（不是宽松 mock）。
//
// 红/绿对比：DRYDOCK_LIB 可指向修复前的构建（例如隔离 profile 里安装的 r5 lib/index.js）；
// 缺省加载仓库当前 ../lib/index.js。
//   DRYDOCK_LIB=E:\...\node_modules\dsh-drydock\lib\index.js node test/test-regression-c-undo.mjs
import assert from 'node:assert/strict'
import {readFileSync, writeFileSync, rmSync} from 'node:fs'
import {dirname, join, resolve as resolvePath} from 'node:path'
import {pathToFileURL} from 'node:url'
import {parse as parseYaml} from 'yaml'
import {profile as ddProfile, inProfile} from './dd13-fixture.mjs'
import {hostedEntry, makeOfficialStub} from './dd13-delegation-stub.mjs'

const LIB_URL = process.env.DRYDOCK_LIB
	? pathToFileURL(resolvePath(process.env.DRYDOCK_LIB)).href
	: new URL('../lib/index.js', import.meta.url).href
const {PluginManagerPro} = await import(LIB_URL)

const PATCH_NAME = 'cordis.patch.yml'
const OWNER_MARKER = '#Managed by dsh-drydock. Remove this row to return control to higher-level configuration.'
const WS_ID = 'ui-settings-web-search'
const WS_NAME = '@deepseek-ai/dsh-client-ui-settings-web-search'
let passed = 0
const ok = (cond, label) => { assert.equal(Boolean(cond), true, label); passed += 1; console.log('OK:', label) }
const caseFailures = []
async function runCase(name, fn) {
	try { await fn(); console.log('CASE OK:', name) }
	catch (error) { caseFailures.push(name); console.error('CASE FAIL:', name, '\n   ', error instanceof Error ? error.message : String(error)) }
}

// ---------------------------------------------------------------------------
// Web 夹具：与真实 Cordis Loader 同形的「Include 子树」loader
//   root.store = { include }
//   include.subtree.store = { [options.id]: entry }（随后 entries 数组实时变化）
//   entries() 枚举 Include 子树里的业务条目（条目 id 是 "include:<configId>"）
//   resolve(id) 走 ":" 路径；找不到就 throw（EntryTree.resolve 1.2.1 同款报错）
// 条目 disabled 实时读 cordis.patch.yml —— 模拟文件热重载收敛，waitFor 能等到。
// ---------------------------------------------------------------------------
const patchRowsText = (rows) => rows.map((row) => `${row.owned ? OWNER_MARKER + '\n' : ''}- id: ${row.id}\n  name: "${row.name}"\n  disabled: ${row.disabled === true}\n`).join('')

/** 模拟 Cordis 补丁叠加后的最终期望：name 不匹配的行被跳过；同 id 后行覆盖前行。 */
function effectiveEnabled(dir, configId, moduleName) {
	let value = null
	let rows
	try { rows = parseYaml(readFileSync(join(dir, PATCH_NAME), 'utf8')) } catch { rows = null }
	for (const row of Array.isArray(rows) ? rows : []) {
		if (!row || typeof row !== 'object' || row.id !== configId) continue
		if (typeof row.name === 'string' && row.name !== moduleName) continue
		value = row.disabled !== true
	}
	return value
}

function makeEntry(dir, def) {
	const entry = {
		id: `include:${def.id}`,
		options: {id: def.id, name: def.name},
		fiber: undefined,
		_initTask: undefined
	}
	Object.defineProperty(entry, 'disabled', {
		get() {
			const enabled = effectiveEnabled(dir, def.id, entry.options.name)
			return enabled === null ? false : !enabled
		},
		configurable: true
	})
	return entry
}

function makeNestedLoader(dir, entries) {
	const includeEntry = {
		id: 'include',
		options: {id: 'include', name: 'cordis:include'},
		fiber: undefined,
		_initTask: undefined,
		disabled: false
	}
	// 子树 store 是动态视图：entries 数组增删后 resolve("include:<id>") 立即反映。
	Object.defineProperty(includeEntry, 'subtree', {
		configurable: true,
		get() { return {store: Object.fromEntries(entries.map((e) => [e.options.id, e]))} }
	})
	const loader = {
		ctx: {baseUrl: pathToFileURL(dir + '/').href},
		store: {include: includeEntry},
		// 只枚举 Include 子树里的业务条目（与 drydock 关心的「可开关条目」一致；include 自身是引导条目）。
		* entries() { yield* entries },
		// 忠实复刻 @deepseek-ai/cordis-plugin-loader 1.2.1 EntryTree.resolve（src/config/tree.ts:141-153）
		resolve(id) {
			const parts = String(id).split(':')
			let tree = loader
			const final = parts.pop()
			for (const part of parts) {
				tree = tree.store[part]?.subtree
				if (!tree) throw new Error(`cannot resolve entry ${id}`)
			}
			const entry = tree.store[final]
			if (!entry) throw new Error(`cannot resolve entry ${id}`)
			return entry
		}
	}
	return loader
}

function openWebHost(defs = [{id: WS_ID, name: WS_NAME}]) {
	const dir = ddProfile('c-undo-web-')
	writeFileSync(join(dir, 'package.json'), JSON.stringify({
		name: 'c-undo-web-profile', private: true, dependencies: {}, dsh: {profile: {bundles: []}}
	}, null, 2), 'utf8')
	writeFileSync(join(dir, PATCH_NAME), patchRowsText(defs.map((def) => ({id: def.id, name: def.name, disabled: false, owned: true}))), 'utf8')
	const entries = defs.map((def) => makeEntry(dir, def))
	const loader = makeNestedLoader(dir, entries)
	const ctx = inProfile({
		loader,
		on: () => {},
		inject: (servs, okCb, failCb) => { if (typeof failCb === 'function') failCb() },
		reflect: {provide: () => {}},
		logger: {info: () => {}}
	})
	const host = new PluginManagerPro(ctx, {protectedEntries: [], settleTimeoutMs: 400})
	return {dir, ctx, host, entries, loader, cleanup: () => rmSync(dirname(dirname(dir)), {recursive: true, force: true})}
}

const sidecarOf = (dir) => JSON.parse(readFileSync(join(dir, 'plugin-manager.json'), 'utf8'))
const historyOf = async (host) => (await host.operationHistory()).operations

/** 走一条真实 Web 路径：保存场景（条目启用）→ 停用 → 应用场景（恢复启用）→ 得到可撤销记录。 */
async function prepareScenarioUndo(h) {
	const saved = await h.host.scenarioSave('验收基线-20270101')
	const sid = saved.scenarios[0].id
	for (const entry of h.entries) {
		const off = await h.host.setEnabled(entry.id, false)
		assert.equal(off.items[0].status, 'changed', `setEnabled(${entry.id}) 应写盘并收敛（实际 ${off.items[0].status}）`)
	}
	const applied = await h.host.scenarioApply(sid, false)
	for (const item of applied.items) assert.equal(item.status, 'changed', `scenarioApply ${item.configId} 应 changed（实际 ${item.status}：${item.reason}）`)
	const rec = (await historyOf(h.host)).find((o) => o.action === 'scenario-apply')
	assert.ok(rec, '应能查到 scenario-apply 历史记录')
	assert.equal(rec.undone, false)
	return rec
}

// ---------------------------------------------------------------------------
// 1. 正常条目：scenarioApply → undo 后磁盘 desired 真的回退、undone:true、二次撤销拒绝
// ---------------------------------------------------------------------------
await runCase('1 正常条目回退 + 二次撤销拒绝', async () => {
	const h = openWebHost()
	try {
		// 夹具忠实性：真实 Cordis 语义 → root loader.resolve(configId) 抛错，entries() 能枚举到子树条目。
		assert.throws(() => h.loader.resolve(WS_ID), /cannot resolve entry/, '夹具须复刻真实 resolve 抛错语义')
		const nested = [...h.loader.entries()].find((e) => e.options.id === WS_ID)
		ok(nested !== undefined && nested.options.name === WS_NAME && nested.id === `include:${WS_ID}`, '1 夹具：entries() 枚举到 Include 子树条目（id=include:ui-settings-web-search）')
		ok(h.loader.store[WS_ID] === undefined && h.loader.store.include !== undefined, '1 夹具：root store 只有 include，不含子树 configId')

		const rec = await prepareScenarioUndo(h)
		assert.deepEqual(rec.undo.changes, [{configId: WS_ID, moduleName: WS_NAME, enabled: false}], 'undo 快照为应用前的 enabled:false')
		ok(effectiveEnabled(h.dir, WS_ID, WS_NAME) === true, '1 scenarioApply 后 desired = enabled（disabled:false）')

		const undo = await h.host.undoOperation(rec.id)
		assert.equal(undo.ok, true, `正常条目撤销应成功（实际 ok=${undo.ok} message=${undo.message}）`)
		ok(effectiveEnabled(h.dir, WS_ID, WS_NAME) === false, '1 undo 后磁盘 desired 回退为 enabled:false（disabled:true）')
		ok(h.entries[0].disabled === true, '1 undo 后运行期条目投影 disabled=true')
		ok((await historyOf(h.host)).find((o) => o.id === rec.id).undone === true, '1 undo 后 operationHistory 记录 undone:true')
		ok(sidecarOf(h.dir).history.find((o) => o.id === rec.id).undone === true, '1 undo 后侧车落盘记录 undone:true')

		const twice = await h.host.undoOperation(rec.id)
		ok(twice.ok === false && /已撤销过/.test(twice.message), '1 第二次撤销拒绝（已撤销过）且不改盘')
		ok(effectiveEnabled(h.dir, WS_ID, WS_NAME) === false, '1 第二次撤销后 desired 仍为 enabled:false')
	} finally { h.cleanup() }
})

// ---------------------------------------------------------------------------
// 2. 目标缺失 / name 不匹配：不得谎报整条成功，undone:false 并说明原因；恢复后可重试
// ---------------------------------------------------------------------------
await runCase('2a 目标缺失：ok:false / undone:false / 恢复后可重试', async () => {
	const h = openWebHost()
	try {
		const rec = await prepareScenarioUndo(h)
		const removed = h.entries.splice(0, 1)[0]
		const undo = await h.host.undoOperation(rec.id)
		assert.equal(undo.ok, false, '目标条目缺失时撤销必须 ok:false')
		ok(/未完成/.test(undo.message) && undo.message.includes(WS_ID) && /未撤销/.test(undo.message), '2a 缺失：message 点名目标并说明未完成/未撤销')
		ok(/找不到同 id 且同包名/.test(undo.message), `2a 缺失：message 说明找不到条目（${undo.message}）`)
		ok(effectiveEnabled(h.dir, WS_ID, WS_NAME) === true, '2a 缺失：未写入 desired（仍为应用后 enabled:true）')
		ok((await historyOf(h.host)).find((o) => o.id === rec.id).undone === false, '2a 缺失：历史仍 undone:false（可重试）')
		ok(sidecarOf(h.dir).history.find((o) => o.id === rec.id).undone === false, '2a 缺失：侧车未标 undone')

		// 目标重新出现后重试成功
		h.entries.push(makeEntry(h.dir, {id: removed.options.id, name: removed.options.name}))
		const retry = await h.host.undoOperation(rec.id)
		ok(retry.ok === true, `2a 缺失：目标恢复后重试成功（${retry.message}）`)
		ok(effectiveEnabled(h.dir, WS_ID, WS_NAME) === false, '2a 缺失重试：desired 回退为 enabled:false')
		ok((await historyOf(h.host)).find((o) => o.id === rec.id).undone === true, '2a 缺失重试：undone:true')
	} finally { h.cleanup() }
})
await runCase('2b name 不匹配：ok:false / undone:false', async () => {
	const h = openWebHost()
	try {
		const rec = await prepareScenarioUndo(h)
		h.entries[0].options.name = '@deepseek-ai/dsh-client-ui-settings-web-search-renamed'
		const undo = await h.host.undoOperation(rec.id)
		assert.equal(undo.ok, false, 'name 不匹配时撤销必须 ok:false')
		ok(/未完成/.test(undo.message) && undo.message.includes(WS_ID) && /未撤销/.test(undo.message), '2b name 不匹配：message 点名目标并说明未完成/未撤销')
		ok(effectiveEnabled(h.dir, WS_ID, WS_NAME) === true, '2b name 不匹配：未误写 desired')
		ok((await historyOf(h.host)).find((o) => o.id === rec.id).undone === false, '2b name 不匹配：历史仍 undone:false')
	} finally { h.cleanup() }
})

// ---------------------------------------------------------------------------
// 3. 写入后「回读未生效」：写的是托管行，但后面还有一条用户自有补丁行覆盖它
//    （Cordis 补丁后行覆盖前行；最终生效 enabled 仍为 true，不等于目标 false）
// ---------------------------------------------------------------------------
await runCase('3 写入后回读被后行覆盖：ok:false / undone:false / 移除覆盖行后重试', async () => {
	const h = openWebHost()
	try {
		const rec = await prepareScenarioUndo(h)
		const text = readFileSync(join(h.dir, PATCH_NAME), 'utf8')
		writeFileSync(join(h.dir, PATCH_NAME), text + `- id: ${WS_ID}\n  name: "${WS_NAME}"\n  disabled: false\n`, 'utf8')
		assert.equal(effectiveEnabled(h.dir, WS_ID, WS_NAME), true, '3 夹具：追加用户行后最终生效仍为 enabled:true')

		const undo = await h.host.undoOperation(rec.id)
		assert.equal(undo.ok, false, '回读未生效时不得 ok:true')
		ok(/未完成/.test(undo.message) && /回读/.test(undo.message) && /未撤销/.test(undo.message), `3 回读未生效：message 含未完成/回读/未撤销（${undo.message}）`)
		ok(effectiveEnabled(h.dir, WS_ID, WS_NAME) === true, '3 回读未生效：最终生效 desired 仍未达到目标')
		const rows = parseYaml(readFileSync(join(h.dir, PATCH_NAME), 'utf8'))
		ok(rows.some((r) => r && r.id === WS_ID && r.disabled === true), '3 回读未生效：托管行确已写成 disabled:true（失败判定来自回读，不是没写）')
		ok((await historyOf(h.host)).find((o) => o.id === rec.id).undone === false, '3 回读未生效：历史仍 undone:false')
		ok(sidecarOf(h.dir).history.find((o) => o.id === rec.id).undone === false, '3 回读未生效：侧车未标 undone')

		// 移除覆盖行后重试成功（回到单条托管行）
		writeFileSync(join(h.dir, PATCH_NAME), patchRowsText([{id: WS_ID, name: WS_NAME, disabled: false, owned: true}]), 'utf8')
		const retry = await h.host.undoOperation(rec.id)
		ok(retry.ok === true, `3 回读未生效：覆盖行移除后重试成功（${retry.message}）`)
		ok(effectiveEnabled(h.dir, WS_ID, WS_NAME) === false, '3 重试：desired 回退为 enabled:false')
		ok((await historyOf(h.host)).find((o) => o.id === rec.id).undone === true, '3 重试：undone:true')
	} finally { h.cleanup() }
})

// ---------------------------------------------------------------------------
// 4. 多 change 部分成功：如实报告部分结果，不标整条成功；补齐缺失目标后可重试
// ---------------------------------------------------------------------------
await runCase('4 多 change 部分成功：1/2 报告、未撤销、补齐后重试', async () => {
	const defs = [
		{id: 'demo-a', name: '@deepseek-ai-synthetic/dsh-demo-a'},
		{id: 'demo-b', name: '@deepseek-ai-synthetic/dsh-demo-b'}
	]
	const h = openWebHost(defs)
	try {
		const rec = await prepareScenarioUndo(h)
		assert.equal(rec.undo.changes.length, 2, '应有两条 change')
		const removedIndex = h.entries.findIndex((e) => e.options.id === 'demo-b')
		const removed = h.entries.splice(removedIndex, 1)[0]

		const undo = await h.host.undoOperation(rec.id)
		assert.equal(undo.ok, false, '部分成功时整条必须 ok:false')
		ok(/已恢复 1\/2 项/.test(undo.message), `4 部分成功：message 如实报已恢复 1/2 项（${undo.message}）`)
		ok(undo.message.includes('demo-b') && /未撤销/.test(undo.message), '4 部分成功：message 点名失败项并说明未撤销')
		ok(effectiveEnabled(h.dir, 'demo-a', defs[0].name) === false, '4 部分成功：demo-a 确已回退（desired enabled:false）')
		ok(effectiveEnabled(h.dir, 'demo-b', defs[1].name) === true, '4 部分成功：demo-b 未写入（仍 enabled:true）')
		ok((await historyOf(h.host)).find((o) => o.id === rec.id).undone === false, '4 部分成功：记录仍 undone:false（可重试）')

		h.entries.push(makeEntry(h.dir, {id: removed.options.id, name: removed.options.name}))
		const retry = await h.host.undoOperation(rec.id)
		ok(retry.ok === true, `4 部分成功重试：补齐目标后成功（${retry.message}）`)
		ok(effectiveEnabled(h.dir, 'demo-a', defs[0].name) === false && effectiveEnabled(h.dir, 'demo-b', defs[1].name) === false, '4 重试：两项目标均回退')
		ok((await historyOf(h.host)).find((o) => o.id === rec.id).undone === true, '4 重试：undone:true')
	} finally { h.cleanup() }
})

// ---------------------------------------------------------------------------
// 5. 桌面委托：官方 manager 对撤销返回 ok:true 但 changed:false → 不得算撤销成功
// ---------------------------------------------------------------------------
function openDesktopHost(options) {
	const dir = ddProfile('c-undo-desktop-', 'desktop')
	const home = dirname(dirname(dir))
	writeFileSync(join(dir, 'package.json'), JSON.stringify({name: 'c-undo-desktop', private: true, dependencies: {}, dsh: {profile: {bundles: []}}}))
	writeFileSync(join(dir, PATCH_NAME), '[]\n')
	let manager
	const entries = options.entries
	const ctx = inProfile({
		loader: {
			ctx: {baseUrl: pathToFileURL(dir + '/').href},
			entries: () => entries,
			resolve: (id) => id === 'plugin-manager' ? {options: {name: '@deepseek-ai/dsh-plugin-manager'}} : entries.find((e) => e.id === id)
		},
		reflect: {provide: () => {}},
		logger: {info: () => {}},
		on: () => {},
		inject: (names, okCb, failCb) => (names.includes('pluginManager') && manager ? okCb(ctx) : failCb?.()),
		get: (key) => key === 'profileContext' ? ctx.profileContext : key === 'pluginManager' ? manager : undefined,
		get pluginManager() { return manager }
	})
	manager = makeOfficialStub(ctx.profileContext, options)
	const host = new PluginManagerPro(ctx, {preheat: false})
	return {dir, home, ctx, host, manager, entries, cleanup: () => rmSync(home, {recursive: true, force: true})}
}

await runCase('5 桌面 set-plugin-enabled applied+changed:false 不得成功；重试 restart-required 成功', async () => {
	const entries = [hostedEntry('p1', 'demo-a', true)]
	const options = {entries}
	options.setPluginEnabled = () => ({changed: false, application: 'applied'})
	const h = openDesktopHost(options)
	try {
		assert.equal(h.host.dd.current().form, 'desktop', '桌面形态夹具')
		await h.host.recordHistory('scenario-apply', '应用场景「桌面」', '1 项切换',
			{type: 'official-steps', steps: [{op: 'set-plugin-enabled', entryId: 'p1', enabled: true}]}, 'ok')
		const id = h.host.sidecar.history.at(-1).id
		const undo = await h.host.undoOperation(id)
		assert.equal(undo.ok, false, '桌面撤销：官方 applied+changed:false 不得算成功')
		ok(h.manager.plugins.get('p1').enabled === false, '5 桌面 applied+changed:false：状态未变、仍未撤销')
		ok((await historyOf(h.host)).find((o) => o.id === id).undone === false, '5 桌面 applied+changed:false：历史 undone:false')
		ok(/未完成/.test(undo.message) && /未撤销/.test(undo.message), `5 桌面 changed:false：message 说明未完成可重试（${undo.message}）`)
		ok(/p1|demo-a/.test(undo.message), '5 桌面 changed:false：message 点名未生效的条目')
		ok(sidecarOf(h.dir).history.find((o) => o.id === id).undone === false, '5 桌面 changed:false：侧车未标 undone')

		// 去掉桩的强制返回后重试：默认 setPluginEnabled 返回 restart-required+changed:true → 成功且保留重启提示
		delete options.setPluginEnabled
		const retry = await h.host.undoOperation(id)
		ok(retry.ok === true, `5 桌面 changed:false 后重试成功（${retry.message}）`)
		ok(h.manager.plugins.get('p1').enabled === true, '5 桌面重试：p1 已恢复启用')
		ok(/重启/.test(retry.message), '5 桌面 restart-required+changed:true：message 保留重启提示')
		ok((await historyOf(h.host)).find((o) => o.id === id).undone === true, '5 桌面重试：undone:true')
	} finally { h.cleanup() }
})

// ---------------------------------------------------------------------------
// 6. 桌面委托：set-bundle-enabled 的 overridden+changed:false 不得算成功；重试恢复成功
// ---------------------------------------------------------------------------
await runCase('6 桌面 set-bundle-enabled overridden+changed:false 不得成功；重试成功', async () => {
	const entries = [hostedEntry('p1', 'demo-a', false)]
	const bundles = [{name: '@deepseek-ai-synthetic/dsh-demo', enabled: false}]
	const options = {entries, bundles}
	options.setBundleEnabled = () => ({changed: false, application: 'overridden'})
	const h = openDesktopHost(options)
	try {
		await h.host.recordHistory('officialSetBundleEnabled', '@deepseek-ai-synthetic/dsh-demo → 启用', null,
			{type: 'official-steps', steps: [{op: 'set-bundle-enabled', name: '@deepseek-ai-synthetic/dsh-demo', enabled: true}]}, 'ok')
		const id = h.host.sidecar.history.at(-1).id
		const undo = await h.host.undoOperation(id)
		assert.equal(undo.ok, false, '桌面撤销：官方 overridden+changed:false 不得算成功')
		ok(h.manager.bundles.get('@deepseek-ai-synthetic/dsh-demo').enabled === false, '6 桌面 overridden：bundle 状态未变、仍未撤销')
		ok((await historyOf(h.host)).find((o) => o.id === id).undone === false, '6 桌面 overridden：历史 undone:false')
		ok(/覆盖/.test(undo.message) && /未撤销/.test(undo.message), `6 桌面 overridden：message 说明被更高优先级覆盖且未撤销（${undo.message}）`)

		delete options.setBundleEnabled
		const retry = await h.host.undoOperation(id)
		ok(retry.ok === true && /重启/.test(retry.message), `6 桌面 overridden 后重试成功且保留重启提示（${retry.message}）`)
		ok(h.manager.bundles.get('@deepseek-ai-synthetic/dsh-demo').enabled === true, '6 桌面重试：bundle 已恢复启用')
		ok((await historyOf(h.host)).find((o) => o.id === id).undone === true, '6 桌面重试：undone:true')
	} finally { h.cleanup() }
})

// ---------------------------------------------------------------------------
// 7. 桌面两步部分成功：第一步成功、第二步 changed:false → 如实部分报告；重试时
//    「已在目标态」的第一步由官方清单确认已达成（不能仅凭 changed:false 认成功），第二步补上。
// ---------------------------------------------------------------------------
await runCase('7 桌面两步部分成功 → 1/2 报告 → 重试（已达标步骤凭清单确认）', async () => {
	const entries = [hostedEntry('p1', 'demo-a', true), hostedEntry('p2', 'demo-b', false)]
	const options = {entries}
	options.setPluginEnabled = (id) => id === 'p2' ? {changed: false, application: 'applied'} : undefined
	const h = openDesktopHost(options)
	try {
		assert.equal(h.host.dd.current().form, 'desktop', '桌面形态夹具')
		await h.host.recordHistory('scenario-apply', '应用场景「桌面两步」', '2 项切换', {
			type: 'official-steps',
			steps: [
				{op: 'set-plugin-enabled', entryId: 'p1', enabled: true},
				{op: 'set-plugin-enabled', entryId: 'p2', enabled: false}
			]
		}, 'ok')
		const id = h.host.sidecar.history.at(-1).id
		const undo = await h.host.undoOperation(id)
		assert.equal(undo.ok, false, '桌面多步部分成功必须 ok:false')
		ok(/已执行 1\/2 步/.test(undo.message), `7 桌面部分成功：message 如实报已执行 1/2 步（${undo.message}）`)
		ok(/未撤销/.test(undo.message), '7 桌面部分成功：message 说明未撤销可重试')
		ok(h.manager.plugins.get('p1').enabled === true && h.manager.plugins.get('p2').enabled === true, '7 第一步达成、第二步（p2）未达目标')
		ok((await historyOf(h.host)).find((o) => o.id === id).undone === false, '7 桌面部分成功：undone:false')

		// 重试：p1 已在目标态（官方会返回 changed:false），必须靠 listPlugins 读回目标态才算达成；p2 正常补上。
		delete options.setPluginEnabled
		const retry = await h.host.undoOperation(id)
		ok(retry.ok === true, `7 桌面部分成功重试成功（${retry.message}）`)
		ok(h.manager.plugins.get('p1').enabled === true && h.manager.plugins.get('p2').enabled === false, '7 桌面重试：两步均达目标')
		ok(/重启/.test(retry.message), '7 桌面重试：restart-required+changed:true 保留重启提示')
		ok((await historyOf(h.host)).find((o) => o.id === id).undone === true, '7 桌面重试：undone:true')
	} finally { h.cleanup() }
})

if (caseFailures.length > 0) {
	console.error(`FAIL test-regression-c-undo: ${caseFailures.length} case(s) failed → ${caseFailures.join(' | ')} @ ${LIB_URL}`)
	process.exit(1)
}
console.log(`PASS test-regression-c-undo (${passed} assertions) @ ${LIB_URL}`)
