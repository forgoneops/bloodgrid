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
  assert.deepEqual(await (await post('/mode')).json(),{moe:true})
  assert.equal((await fetch(base+'/private.safetensors')).status,nativeHTTP?404:403)
  const bytes=new Uint8Array(await (await fetch(base+'/demo.safetensors')).arrayBuffer())
  assert.deepEqual(Buffer.from(bytes),fixture())
  assert.equal((await fetch(base+'/layer.mjs')).status,200)
  const module=await WebAssembly.compile(await (await fetch(base+'/matrix.wasm')).arrayBuffer())
  const peers=Array.from({length:2},()=>{
    const c=new WebAssembly.Instance(module).exports
    c.__wasm_call_ctors()
    return layer(c,bytes)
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
    const replies=jobs.map(({key,blocks,page,mode})=>{
      assert.equal(mode,'moe')
      assert.equal(blocks.length,4)
      return {key,values:blocks.map(([,token,id])=>peers[page].project(token,id))}
    })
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
    console.log('PASS: exact serial parity, remote',result.remote,'recovered',result.recovered,'commits',result.commits)
  }
  if(!nativeHTTP) assert.equal(server.records.length,2)
} finally {
  await server.close()
  rmSync(dir,{recursive:true,force:true})
  assert(!existsSync(dir))
}
