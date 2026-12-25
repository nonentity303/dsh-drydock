import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {listenTest} from './dd13-loopback.mjs'
import {randomInt} from 'node:crypto'

test('port 6679, a low port and a duplicate are avoided before the real fetch',async t=>{
  const make=()=>{
    const s=createServer((req,res)=>res.end('loopback'))
    t.after(()=>{s.closeAllConnections();s.close()})
    return s
  }
  const first=await listenTest(make())
  const server=make()
  const avoid=[6679,0,first,10080]
  const selected=await listenTest(server,()=>avoid.length?avoid.shift():randomInt(16384,65536))
  assert.equal(avoid.length,0)
  assert.notEqual(first,selected)
  assert.equal(server.address().address,'127.0.0.1')
  const res=await fetch('http://127.0.0.1:'+selected+'/',{signal:AbortSignal.timeout(5000)})
  assert.equal(await res.text(),'loopback')
})
test('a broken allocator fails with a diagnostic, without touching blocked ports',async()=>{
  const server=createServer()
  await assert.rejects(listenTest(server,()=>6679),/No available high test port/)
  assert.equal(server.listening,false)
})
