// End-to-end parity: local file reader versus two independent browser-style
// Wasm instances. Only the in-repository public fixture is ever used.
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,rmSync,existsSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {station} from './station.mjs'
import {layer,vectors} from './layer.mjs'
import {expert} from './expert.mjs'

const records=[], server=station('local',r=>records.push(r),false,true)
const dir=mkdtempSync(join(tmpdir(),'mx-layer-'))
try {
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  const base='http://127.0.0.1:'+server.address().port
  const post=(path,data)=>fetch(base+path,{method:'POST',headers:{Authorization:'Bearer local'},body:JSON.stringify(data)})
  assert.deepEqual(await (await post('/mode')).json(),{moe:true})
  assert.equal((await fetch(base+'/private.safetensors')).status,403)
  const bytes=new Uint8Array(await (await fetch(base+'/demo.safetensors')).arrayBuffer())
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
      assert.deepEqual((await other.json()).output,reference)
    }
    const result=await (await pending).json()
    assert.deepEqual(result.output,reference)
    assert.equal(result.commits,1)
    assert.equal(result.recovered,fault?5:0)
    assert.equal(result.missing,fault?4:0)
    assert.equal(result.mismatches,fault?1:0)
    assert.equal((await post('/result',replies[1])).status,409)
    console.log('PASS: exact serial parity, remote',result.remote,'recovered',result.recovered,'commits',result.commits)
  }
  assert.equal(records.length,2)
} finally {
  server.close();server.closeAllConnections()
  rmSync(dir,{recursive:true,force:true})
  assert(!existsSync(dir))
}
