import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {banks} from './banks.mjs'
import {station} from './station.mjs'
import {core,reference,Ledger,allocate} from './engine.mjs'

function cli(status,...args) {
  const r=spawnSync(process.execPath,['matrix.mjs',...args,'--json'],{encoding:'utf8',timeout:6000})
  assert.equal(r.status,status,r.stderr)
  return JSON.parse(r.stdout)
}
assert.deepEqual(reference(),[-830,136,733,-199])
assert.equal(cli(0,'demo').demo_passed,true)
assert.equal(cli(1,'run','--budget-ms','57').reason,'over_budget')
assert.equal(cli(1,'run','--donor','a:9000:0:1','--donor','b:1024:257:1').capacity_mib,512)
const times=[58,58,64,58,52,58,58,58]
for(const [i,t] of times.entries()) {
  const r=cli(0,'run','--lost',String(i))
  assert.equal(r.remote_ms,t)
  assert(r.donors.every(d=>d.used+d.reserve<=d.total))
  assert(r.pairs.every(([a,b])=>a!==b))
}
const l=new Ledger(allocate(),reference())
assert(!l.receive(0,1,1,-830))
assert(!l.receive(0,1,0,9))
assert.throws(()=>l.commit())
for(const mode of ['none','A','B']) {
  const r=cli(0,'ipc','--fail',mode)
  assert(r.reaped && r.correct && r.commits===1 && r.workers[0].pid!==r.workers[1].pid)
  assert.deepEqual(r.result,reference())
  assert.equal(r.events.filter(e=>e.status==='accepted').length,4)
  assert.equal(r.events.filter(e=>e.status==='duplicate').length,4)
  assert.equal(r.events.filter(e=>e.status==='stale').length,mode==='none'?0:1)
  console.log(mode,r.workers,r.total_ipc_ns,'ns')
}
const timeout=cli(1,'ipc','--timeout-ms','1')
assert(timeout.reaped && !timeout.commits)
const records=[]
const server=station('test',r=>records.push(r))
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
const base='http://127.0.0.1:'+server.address().port
const post=(path,data)=>fetch(base+path,{method:'POST',headers:{Authorization:'Bearer test'},body:JSON.stringify(data)})
try {
  assert.equal((await fetch(base+'/join',{method:'POST'})).status,403)
  const module=await WebAssembly.compile(await (await fetch(base+'/matrix.wasm')).arrayBuffer())
  const pages=Array.from({length:8},(_,page)=>{
    const mod=new WebAssembly.Instance(module).exports
    mod.__wasm_call_ctors()
    const cache=banks(mod)
    cache.prepare(page)
    return cache
  })
  // Mutate an isolated bank, not an output: ensure the kernel reads RAM.
  const addr=core.blood_alloc(1048576,16)>>>0
  assert(addr && core.prepare_bank(addr,262144,0)===1)
  assert.equal(core.resident(addr,262144,7),-11088)
  new Int32Array(core.memory.buffer,addr,262144).fill(0)
  assert.equal(core.resident(addr,262144,7),0)
  core.blood_free(addr,1048576)
  assert.equal(pages[0].evaluate(0,7),-11088)
  const jobs=await Promise.all(Array.from({length:8},async()=> (await post('/join')).json()))
  assert.equal(new Set(jobs.map(j=>j.page)).size,8)
  const replies=await Promise.all(jobs.slice(0,7).map(async({key,page,blocks},i)=>{
    assert.equal(blocks.length,4)
    assert(blocks.every(([id,e,x])=>e===core.bank_id(page,x,id) && Math.floor(e/4)===page))
    const values=blocks.map(([,e,x])=>pages[page].evaluate(e,x))
    if(!i) values[0]++
    return (await post('/result',{key,values})).json()
  }))
  assert.equal(records.length,1)
  const [r]=records
  assert.equal(r.recovered,5)
  assert.equal(r.remote,27)
  assert(r.correct && r.commits===1 && replies.every(a=>a.run===r.run))
  assert.equal((await post('/result',{key:jobs[7].key,values:[]})).status,409)
  for(const [i,y] of r.output.entries()) {
    const projection=id=>{
      const page=id%8, x=(r.seed+11*i)%65536
      return pages[page].evaluate(4*page+core.gate(x,id%2),x)
    }
    assert.equal(y,2*projection(2*i)+projection(2*i+1))
  }
  console.log('PASS: isolated resident banks and memory mutation, allocation, pipes, timeout, 8 loopback clients, one dropout and one incorrect projection')
} finally {server.close();server.closeAllConnections()}
