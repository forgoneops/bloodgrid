// End-to-end parity: local file reader versus two independent browser-style
// Wasm instances. Only the in-repository public fixture is ever used.
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,rmSync,existsSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {nativeHTTP,openStation,submit} from './verify-station.mjs'
import {layer,vectors} from './layer.mjs'
import {expert} from './expert.mjs'

import {fixture} from './fixture.mjs'
const server=await openStation(2,false,true)
const dir=mkdtempSync(join(tmpdir(),'mx-layer-'))
try {
  const {base}=server
  const post=(path,data)=>submit(server,path,data)
  const info=await (await post('/mode')).json()
  assert(info.moe && Boolean(info.sharded)===Boolean(nativeHTTP))
  assert.equal((await fetch(base+'/private.safetensors')).status,nativeHTTP?404:403)
  const bytes=fixture(), full=await fetch(base+'/demo.safetensors')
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
  const shard=join(dir,'demo.safetensors'),input=join(dir,'x.json'),reference=[]
  writeFileSync(shard,bytes)
  for(const vector of vectors) {
    writeFileSync(input,JSON.stringify(vector))
    const result=await expert([shard],'demo',input,2)
    reference.push(...result.output)
  }
  for(const fault of [false,true]) {
    const jobs=await Promise.all(peers.map(async()=> (await post('/join')).json()))
    const replies=[]
    const assigned=[]
    for(const {key,blocks,page,mode} of jobs) {
      assert.equal(mode,'moe')
      assert.equal(blocks.length,4)
      const response=nativeHTTP?await post('/shard',{key}):null
      const payload=response?Buffer.from(await response.arrayBuffer()):bytes
      const worker=layer(peers[page],payload,nativeHTTP?blocks:null)
      if(nativeHTTP) {
        assert.deepEqual(worker.ids,[page,page+2])
        assert.equal(worker.weightBytes,96)
        assigned.push(...worker.ids)
        const raw=payload.subarray(8+payload.readUInt32LE(0))
        const experts=bytes.subarray(8+bytes.readUInt32LE(0)+32)
        assert.deepEqual(raw,Buffer.concat(worker.ids.map(id=>experts.subarray(48*id,48*id+48))))
        assert.throws(()=>worker.project(0,1-page),/not resident/)
      }
      replies.push({key,values:blocks.map(([,token,id])=>worker.project(token,id))})
      worker.release()
      assert.throws(()=>worker.project(0,0),/released/)
    }
    if(nativeHTTP) {
      assert.deepEqual(assigned.sort(),[0,1,2,3])
      console.log('PASS: disjoint SafeTensors payloads, 96 B each, no router')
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
  if(!nativeHTTP) assert.equal(server.records.length,2)
} finally {
  await server.close()
  rmSync(dir,{recursive:true,force:true})
  assert(!existsSync(dir))
}
