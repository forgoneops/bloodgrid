// End-to-end parity: local file reader versus two independent browser-style
// Wasm instances. Only the in-repository public fixture is ever used.
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,rmSync,existsSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {nativeHTTP,openStation,submit} from './verify-station.mjs'
import {layer,vectors,residentShard} from './layer.mjs'
import {expert} from './expert.mjs'

import {fixture} from './fixture.mjs'
const dir=mkdtempSync(join(tmpdir(),'mx-layer-'))
let server
try {
  const shard=join(dir,'demo.safetensors'),input=join(dir,'x.json'),reference=[]
  const bytes=fixture()
  const fromDisk=nativeHTTP && process.argv.includes('--file')
  if(fromDisk) {
    // Change the router scores and every down projection, preserving shape.
    const offset=8+bytes.readUInt32LE(0)
    bytes.writeFloatLE(1.25,offset)
    for(let id=0;id<4;id++) bytes.writeFloatLE(7+id,offset+32+48*id+24)
  }
  writeFileSync(shard,bytes)
  server=await openStation(2,false,true,fromDisk?shard:null)
  const {base}=server
  const post=(path,data)=>submit(server,path,data)
  const info=await (await post('/mode')).json()
  assert.equal(Boolean(info.fileBacked),Boolean(fromDisk))
  assert(info.moe && Boolean(info.sharded)===Boolean(nativeHTTP))
  assert.equal((await fetch(base+'/private.safetensors')).status,nativeHTTP?404:403)
  const full=await fetch(base+'/demo.safetensors')
  if(nativeHTTP) {
    assert.equal(full.status,404)
    assert.equal((await post('/shard',{key:'unknown'})).status,409)
    assert.equal((await fetch(base+'/shard',{method:'POST',body:'{}'})).status,403)
  } else assert.deepEqual(Buffer.from(await full.arrayBuffer()),bytes)
  assert.equal((await fetch(base+'/layer.mjs')).status,200)
  const module=await WebAssembly.compile(await (await fetch(base+'/matrix.wasm')).arrayBuffer())
  const peers=Array.from({length:2},()=>{
    const c=new WebAssembly.Instance(module).exports
    c.__wasm_call_ctors()
    return c
  })
  for(const vector of vectors) {
    writeFileSync(input,JSON.stringify(vector))
    const result=await expert([shard],'demo',input,2)
    reference.push(...result.output)
  }
  const experts=bytes.subarray(8+bytes.readUInt32LE(0)+32)
  let downloads=0
  const resident=peers.map(core=>residentShard(core,async key=>{
    const response=await post('/shard',{key})
    assert.equal(response.status,200)
    downloads++
    const payload=Buffer.from(await response.arrayBuffer())
    const raw=payload.subarray(8+payload.readUInt32LE(0))
    const header=JSON.parse(payload.subarray(8,8+payload.readUInt32LE(0)).toString())
    const ids=[...new Set(Object.keys(header).map(k=>Number(k.split('.')[2])))]
    assert.deepEqual(raw,Buffer.concat(ids.map(id=>experts.subarray(48*id,48*id+48))))
    return payload
  }))
  const previous=[]
  for(const round of (nativeHTTP?['cold','warm','swap']:['cold','warm'])) {
    const fault=round==='warm'
    const before=downloads
    const jobs=await Promise.all(peers.map(async()=> (await post('/join')).json()))
    if(fromDisk) assert(jobs.every(job=>/^[0-9a-f]{32}$/.test(job.revision)))
    const replies=[]
    const assigned=[]
    for(const job of jobs) {
      const {key,blocks,page,mode}=job
      assert.equal(mode,'moe')
      assert.equal(blocks.length,4)
      const client=round==='swap'?1-page:page
      const {model:worker,reused}=nativeHTTP?await resident[client].acquire(job):{model:layer(peers[client],bytes)}
      if(nativeHTTP) {
        assert.equal(reused,round==='warm')
        if(reused) assert.equal(previous[client],worker)
        if(round==='swap') assert.throws(()=>previous[client].project(0,0),/released/)
        previous[client]=worker
        assert.deepEqual(worker.ids,[page,page+2])
        assert.equal(worker.weightBytes,96)
        assigned.push(...worker.ids)
        assert.throws(()=>worker.project(0,1-page),/not resident/)
      }
      replies.push({key,values:blocks.map(([,token,id])=>worker.project(token,id))})
      if(!nativeHTTP) worker.release()
    }
    if(nativeHTTP) {
      assert.deepEqual(assigned.sort(),[0,1,2,3])
      assert.equal(downloads-before,round==='warm'?0:2)
      console.log('PASS:',round,'shard downloads',downloads-before)
    }
    if(fault) replies[0].values[1][0]+=1
    const pending=post('/result',replies[0])
    if(!fault) {
      const other=await post('/result',replies[1])
      assert.deepEqual((await other.json()).output.map(Math.fround),reference.map(Math.fround))
    }
    const result=await (await pending).json()
    assert.deepEqual(result.output.map(Math.fround),reference.map(Math.fround))
    assert.equal(result.commits,1)
    assert.equal(result.recovered,fault?5:0)
    assert.equal(result.missing,fault?4:0)
    assert.equal(result.mismatches,fault?1:0)
    assert.equal((await post('/result',replies[1])).status,409)
    if(nativeHTTP) assert.equal((await post('/shard',{key:replies[0].key})).status,409)
    console.log('PASS: exact serial parity, remote',result.remote,'recovered',result.recovered,'commits',result.commits)
  }
  resident.forEach(cache=>cache.clear())
  for(const worker of previous) assert.throws(()=>worker.project(0,0),/released/)
  if(!nativeHTTP) assert.equal(server.records.length,2)
} finally {
  if(server) await server.close()
  rmSync(dir,{recursive:true,force:true})
  assert(!existsSync(dir))
}
