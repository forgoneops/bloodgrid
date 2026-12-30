import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {banks} from './banks.mjs'
import {nativeHTTP,openStation,submit} from './verify-station.mjs'
import {core,reference,Ledger,allocate,wasm} from './engine.mjs'

function cli(status,...args) {
  const r=spawnSync(process.execPath,['matrix.mjs',...args,'--json'],{encoding:'utf8',timeout:6000})
  assert.equal(r.status,status,r.stderr)
  const report=JSON.parse(r.stdout)
  if(process.env.MATRIX_NATIVE && ['demo','run'].includes(args[0])) {
    const native=spawnSync(process.env.MATRIX_NATIVE,[...args,'--json'],{encoding:'utf8',timeout:6000})
    assert.ifError(native.error)
    assert.equal(native.status,status,native.stderr)
    assert.deepEqual(JSON.parse(native.stdout),report)
  }
  return report
}
assert.deepEqual(reference(),[-830,136,733,-199])
assert.equal(cli(0,'demo').demo_passed,true)
assert.equal(cli(1,'run','--budget-ms','57').reason,'over_budget')
assert.equal(cli(1,'run','--donor','a:9000:0:1','--donor','b:1024:257:1').capacity_mib,512)
// Exercise a partial slot, named donors, a missing backup and a duration
// that would overflow a signed 32-bit accumulator.
const custom=['--donor','host:1025:1:99999999','--donor','p-1:1200:176:99999999',
  '--block-mib','32','--target-mib','1023','--lost','host']
const long=cli(1,'run',...custom)
assert.equal(long.remote_ms,32*100000001)
assert.equal(long.rerouted.length,32)
assert.equal(cli(1,'run',...custom,'--unready','p-1').missing.length,32)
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
function nativePipes(mode,status) {
  const args=['ipc','--json','--fail',mode,'--timeout-ms',mode==='stall'?'100':'3000']
  const native=spawnSync(process.env.MATRIX_NATIVE,args,{encoding:'utf8',timeout:6000})
  assert.ifError(native.error)
  assert.equal(native.status,status,native.stderr+' '+native.stdout)
  const report=JSON.parse(native.stdout)
  assert(report.reaped && report.pids.length===2 && report.pids[0]!==report.pids[1])
  for(const pid of report.pids) {
    assert(Number.isInteger(pid) && pid>0)
    assert.throws(()=>process.kill(pid,0),err=>err.code==='ESRCH')
  }
  console.log('native',mode,report.pids,report.verdict,report.total_ipc_ns??report.reason)
  return report
}
for(const mode of ['none','A','B']) {
  const r=cli(0,'ipc','--fail',mode)
  assert(r.reaped && r.correct && r.commits===1 && r.workers[0].pid!==r.workers[1].pid)
  assert.deepEqual(r.result,reference())
  assert.equal(r.events.filter(e=>e.status==='accepted').length,4)
  assert.equal(r.events.filter(e=>e.status==='duplicate').length,4)
  assert.equal(r.events.filter(e=>e.status==='stale').length,mode==='none'?0:1)
  if(process.env.MATRIX_NATIVE && process.platform==='linux') {
    const n=nativePipes(mode,0)
    assert(n.correct && n.commits===1 && n.total_ipc_ns>0 && n.verdict==='GO')
    assert.deepEqual(n.workers.map(w=>w.pid),n.pids)
    assert.deepEqual(n.workers.map(w=>w.code),r.workers.map(w=>w.code))
    assert.deepEqual(n.result,r.result)
    assert.deepEqual(n.reference,r.reference)
    // Separate pipes may become readable in either order. Compare all
    // fields and the entire order within each block, not unrelated races.
    const byBlock=(events)=>events.slice().sort((a,b)=>a.block-b.block)
    assert.deepEqual(byBlock(n.events),byBlock(r.events))
  }
  console.log(mode,r.workers,r.total_ipc_ns,'ns')
}
if(process.env.MATRIX_NATIVE && process.platform==='linux') {
  function generate(...flags) {
    const r=spawnSync(process.env.MATRIX_NATIVE,['generate','--corpus','examples/lines.txt',
      '--prompt','The station',...flags],{timeout:10000,encoding:'utf8'})
    assert.ifError(r.error)
    assert.equal(r.status,0,r.stderr)
    return JSON.parse(r.stdout)
  }
  const serial=generate()
  assert.equal(serial.stop,'eos')
  assert.equal(serial.completion,' shares the work.')
  for(const mode of ['none','A','B']) {
    const report=generate('--pipes',...(mode==='none'?[]:['--fail',mode]))
    for(const field of ['completion','stop','cache_positions','expert_calls','samples','fit_errors'])
      assert.deepEqual(report[field],serial[field])
    assert.equal(report.retries,mode==='none'?0:1)
    assert.deepEqual(report.workers.map(w=>w.code),[mode==='A'?73:0,mode==='B'?73:0])
    for(const {pid} of report.workers) {
      assert(pid>0)
      assert.throws(()=>process.kill(pid,0),err=>err.code==='ESRCH')
    }
    console.log('Decode',mode,report.completion,report.cache_positions,report.expert_calls,report.retries)
  }
  const station=await openStation(1,false,false,null,null,null,true)
  try {
    const asset=await fetch(station.base+'/layer.mjs')
    assert.equal(await asset.text(),await (await import('node:fs/promises')).readFile('layer.mjs','utf8'))
    const {decodeText}=await import('./layer.mjs')
    const page=(await WebAssembly.instantiate(await (await fetch(station.base+'/matrix.wasm')).arrayBuffer(),{})).instance.exports
    page.__wasm_call_ctors()
    for(const fault of [false,true]) {
      let last
      const result=await decodeText(page,async(path,data)=>{
        if(fault && data.position===11) data.values[0][63]+=1
        const res=await submit(station,path,data)
        assert.equal(res.status,200)
        if(data.position===0) assert.equal((await submit(station,path,data)).status,409)
        last=data
        return res.json()
      },job=>assert.equal(job.input.length,64))
      assert.equal((await submit(station,'/result',last)).status,409)
      for(const field of ['completion','stop','cache_positions','expert_calls']) assert.deepEqual(result[field],serial[field])
      assert.equal(result.sampled,false)
      assert.equal(result.unchecked,0)
      assert.equal(result.checks,2*serial.cache_positions)
      assert.equal(result.recovered,+fault)
      assert.equal(result.remote,serial.cache_positions*2-result.recovered)
      console.log('HTTP decoder',result.completion,result.remote,result.recovered)
    }
  } finally {await station.close()}
  const exported=spawnSync(nativeHTTP,['generate','--corpus','examples/lines.txt','--export-checkpoint'])
  assert.equal(exported.status,0,exported.stderr.toString())
  const file=exported.stdout, start=8+Number(file.readBigUInt64LE())
  const header=JSON.parse(file.subarray(8,start).toString())
  assert.equal(Object.keys(header).length,20)
  assert.equal(file.length-start,344832)
  const fs=await import('node:fs/promises')
  const dir=await fs.mkdtemp((await import('node:os')).tmpdir()+'/matrix-text-')
  const checkpoint=dir+'/example.safetensors'
  try {
  await fs.writeFile(checkpoint,file)
  const prompt='A small bird', steps=6
  const options=['--prompt',prompt,'--steps',String(steps)]
  const local=spawnSync(nativeHTTP,['generate','--checkpoint',checkpoint,...options],{encoding:'utf8',timeout:5000})
  assert.equal(local.status,0,local.stderr)
  const saved=JSON.parse(local.stdout)
  assert.equal(saved.scope,'checkpoint-character-moe')
  assert.equal(saved.samples,0)
  assert.equal(saved.stop,'limit')
  assert.equal(saved.completion,' cross')
  const trio=await openStation(3,false,false,null,null,null,true,checkpoint,false,
    ['--public-prompt',prompt,'--steps',String(steps)])
  try {
    const mode=await (await submit(trio,'/mode',{})).json()
    assert.equal(mode.prompt,prompt)
    assert.equal(mode.steps,steps)
    const {decodeText}=await import('./layer.mjs')
    const bytes=await (await fetch(trio.base+'/matrix.wasm')).arrayBuffer()
    const reports=await Promise.all([0,1,2].map(async()=>{
      const page=(await WebAssembly.instantiate(bytes,{})).instance.exports
      page.__wasm_call_ctors()
      return decodeText(page,async(path,data)=>{
        const response=await submit(trio,path,data)
        assert.equal(response.status,200)
        return path==='/shard'?new Uint8Array(await response.arrayBuffer()):response.json()
      },()=>{})
    }))
    for(const result of reports) {
      for(const field of ['completion','stop','cache_positions','expert_calls']) assert.deepEqual(result[field],saved[field])
      assert.equal(result.recovered,0)
      assert.equal(result.unchecked,0)
      assert.equal(result.takeovers,0)
    }
    console.log('Checkpoint local vs three pages:',prompt+saved.completion,saved.stop,saved.cache_positions)
  } finally {await trio.close()}
  for(const [count,drop] of [[2,false],[4,false],[2,true],[2,'leave']]) {
  const slots=Array.from({length:count},(_,i)=>i)
  const downloads=slots.map(()=>0)
  const duo=await openStation(count,false,false,null,null,null,true,checkpoint,true)
  try {
    const {decodeText}=await import('./layer.mjs')
    const bytes=await (await fetch(duo.base+'/matrix.wasm')).arrayBuffer()
    const ids=slots.map(()=>[])
    let shared=0, injected=false, missing, replayed=false
    const stopped=Error('Page closed')
    const results=await Promise.all(slots.map(async slot=>{
      const page=(await WebAssembly.instantiate(bytes,{})).instance.exports
      page.__wasm_call_ctors()
      return decodeText(page,async(path,data)=>{
        if(drop && path==='/result' && data.position>=11 && data.ids.length===1 && !missing) {
          missing=data
          if(drop==='leave') {
            const ticket={key:data.key}
            assert.equal((await submit(duo,'/leave',ticket)).status,200)
            assert.equal((await submit(duo,'/leave',ticket)).status,409)
          }
          throw stopped
        }
        if(missing && path==='/result' && data.ids.some(id=>id%count===missing.ids[0]%count) && !replayed) {
          assert.equal((await submit(duo,'/result',missing)).status,409)
          assert.equal((await submit(duo,'/shard',{key:missing.key,position:missing.position,id:missing.ids[0]})).status,409)
          replayed=true
        }
        if(path==='/shard') {
          if(!downloads[slot]) assert.equal((await submit(duo,path,{...data,id:(data.id+1)%4})).status,409)
          const response=await submit(duo,path,data)
          assert.equal(response.status,200)
          const payload=Buffer.from(await response.arrayBuffer())
          const at=start+header[`matrix.v1.experts.${data.id}.gate.weight`].data_offsets[0]
          assert.deepEqual(payload,file.subarray(at,at+49152))
          downloads[slot]++
          return payload
        }
        if(!drop && count===2 && data.position===0 && !injected) {data.values[0][63]+=1;injected=true}
        const response=await submit(duo,path,data)
        assert.equal(response.status,200)
        if(data.position===0) assert.equal((await submit(duo,path,data)).status,409)
        return response.json()
      },job=>{
        if(job.ids.length===2) shared++
        ids[slot].push(...job.ids)
      }).catch(error=>{if(error!==stopped) throw error;return null})
    }))
    if(drop) {
      assert(missing && replayed)
      const survivors=results.filter(Boolean)
      assert.equal(survivors.length,1)
      const result=survivors[0]
      for(const field of ['completion','stop','cache_positions','expert_calls']) assert.deepEqual(result[field],serial[field])
      assert.equal(result.takeovers,1)
      assert.equal(result.escalated,true)
      assert.equal(result.checks+result.unchecked,2*serial.cache_positions)
      assert.equal(result.recovered,0)
      assert.equal(result.remote,2*serial.cache_positions)
      assert.equal(result.commits,1)
      if(drop==='leave') assert.equal((await submit(duo,'/status',{key:missing.key})).status,409)
      console.log(drop==='leave'?'Leave':'Rescue',missing.position,result.completion,result.remote,result.takeovers,'late replay rejected')
      continue
    }
    assert.equal(results[0].takeovers,0)
    const reports=results.map(({localSlot,...report},slot)=>{
      const owned=new Set(ids[slot])
      assert.equal(owned.size,4/count)
      assert.equal(downloads[slot],owned.size)
      assert.deepEqual(localSlot,{weightBytes:49152*owned.size,loads:owned.size,hits:ids[slot].length-owned.size})
      return report
    })
    assert.equal(new Set(ids.flat()).size,4)
    assert.equal(ids.flat().length,2*serial.cache_positions)
    if(count===2) assert(shared>0)
    for(const report of reports) assert.deepEqual(report,reports[0])
    console.log('Owners',count,'downloads',downloads,'same owner steps',shared)
    for(const field of ['completion','stop','cache_positions','expert_calls']) assert.deepEqual(results[0][field],serial[field])
    const {checks,unchecked,escalated,sampled}=reports[0]
    const total=2*serial.cache_positions
    assert.equal(sampled,true)
    assert.equal(escalated,injected)
    assert.equal(checks+unchecked,total)
    if(injected) assert.equal(checks,total)
    else assert([14,16].includes(checks))
    assert.equal(results[0].recovered,+injected)
    assert.equal(results[0].remote,total-Number(injected))
    console.log('Station', {checks,unchecked,escalated})
    console.log('Decode',ids.map(x=>x.length),results[0].completion,results[0].recovered)
  } finally {await duo.close()}
  }
  } finally {await fs.rm(dir,{recursive:true,force:true})}
  const stalled=nativePipes('stall',1)
  assert.equal(stalled.verdict,'NO-GO')
  assert.equal(stalled.reason,'Deadline exceeded')
  assert(stalled.commits===0 && !('result' in stalled))
}
const timeout=cli(1,'ipc','--timeout-ms','1')
assert(timeout.reaped && !timeout.commits)
const server=await openStation(8)
const base=server.base
const post=(path,data)=>submit(server,path,data)
try {
  assert.equal((await fetch(base+'/join',{method:'POST'})).status,403)
  if(nativeHTTP) {
    assert.equal((await fetch(base+'/README.md')).status,404)
    for(const asset of ['/','/screen.js','/banks.mjs','/screen.css']) assert.equal((await fetch(base+asset)).status,200)
    assert.equal((await (await post('/mode',{})).json()).moe,false)
  }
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
  const [r]=replies
  if(!nativeHTTP) assert.deepEqual(server.records,[r])
  for(const other of replies) assert.deepEqual(other,r)
  assert.equal(r.mode,'strict')
  assert.equal(r.local_evaluations,32)
  assert.equal(r.mismatches,1)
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
} finally {await server.close()}

// Verify the coordinator boundary directly, including duplicate admission,
// stale replies after commit and strict fallback with only one page.
const table=core.blood_alloc(99*4,16)>>>0
assert(table)
try {
  assert.equal(core.dispatch_open(table,99,2),1)
  assert.equal(core.dispatch_accept(table,99,1,1,1),1)
  assert.equal(core.dispatch_accept(table,99,1,1,1),0)
  assert.equal(core.dispatch_lost(table,99,0),1)
  assert.equal(core.dispatch_accept(table,99,0,0,1),0)
  assert.equal(core.dispatch_accept(table,99,0,1,1),0)
  assert.equal(core.dispatch_commit(table,99),0)
  assert.equal(core.dispatch_accept(table,99,0,1,2),1)
  assert.equal(core.dispatch_commit(table,99),1)
  assert.equal(core.dispatch_commit(table,99),0)
} finally {core.blood_free(table,99*4)}
const state=core.blood_alloc(262*4,16)>>>0
const scratch=core.blood_alloc(1048576,16)>>>0
assert(state && scratch)
try {
  assert.equal(core.round_open(state,262,1,7,1),4)
  assert.equal(core.round_submit(state,262,1,0,1),0)
  assert.equal(core.round_submit(state,262,0,0,1),1)
  assert.equal(core.round_submit(state,262,0,0,1),0)
  assert.equal(core.round_finish(state,262,scratch,262144),1)
  assert.equal(core.round_submit(state,262,0,1,1),0)
  assert.equal(core.round_finish(state,262,scratch,262144),0)
  assert.deepEqual([...new Int32Array(core.memory.buffer,state,6)],[4,0,1,4,1,4])
} finally {core.blood_free(state,262*4);core.blood_free(scratch,1048576)}

const paired=await openStation(3,true)
const request=async(path,data)=>{
  const res=await submit(paired,path,data)
  assert.equal(res.status,200)
  return res.json()
}
try {
  const compiled=new WebAssembly.Module(wasm)
  const probes=Array.from({length:3},()=>{
    const mod=new WebAssembly.Instance(compiled).exports
    mod.__wasm_call_ctors()
    return banks(mod)
  })
  for(const drop of [false,true]) {
    const jobs=await Promise.all(Array.from({length:3},()=>request('/join')))
    const truth=new Map(), answers=[]
    for(const {page,blocks,key,mode} of jobs) {
      assert.equal(mode,'paired')
      assert.equal(blocks.length,4)
      const values=blocks.map(([id,e,x])=>{
        const cacheValue=probes[page].evaluate(e,x)
        if(truth.has(id)) assert.equal(truth.get(id),cacheValue)
        truth.set(id,cacheValue)
        return cacheValue
      })
      if(drop && page===2) continue
      if(drop && page===0) values[blocks.findIndex(([i])=>i===0)]++
      answers.push(request('/result',{key,values}))
    }
    const [r]=await Promise.all(answers)
    assert.equal(r.correct,null)
    assert.equal(r.commits,1)
    assert.equal(r.local_evaluations,drop?5:0)
    assert.equal(r.mismatches,drop?1:0)
    assert.equal(r.remote,drop?1:6)
    assert.deepEqual(r.result,Array.from({length:6},(_,i)=>truth.get(i)))
    console.log('PASS: paired', {remote:r.remote,local:r.local_evaluations,disagreements:r.mismatches})
  }
} finally {await paired.close()}
