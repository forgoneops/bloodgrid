// Local files only. Do not log model output, paths, or station invitations.
import {createHash} from 'node:crypto'
import {readFileSync,statSync} from 'node:fs'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import {openStation,submit,nativeHTTP} from './verify-station.mjs'
import {decodeDense} from './layer.mjs'

const hash=data=>createHash('sha256').update(data).digest('hex')
function check(ok,label){if(!ok) throw Error(label)}
const expected='beeb5cb46785efee81a8545300b31e396b595e5ce6f3b77db201545501981d14'
function input(name,size,digest){
  const path=join(process.argv[2],name)
  const stat=statSync(path)
  check(stat.isFile() && stat.size===size && hash(readFileSync(path))===digest,'Unexpected '+name)
  return path
}
async function verify(){
  const preset=process.argv[3]==='--stories260k'
  check(nativeHTTP && process.argv.length===(preset?4:3),'Set MATRIX_NATIVE and provide the input directory')
  const model=input('stories260K.bin',1056540,'b0a507e7ad0f626624f17112325e66691f9076d622e1d3274d103d00299f2696')
  const tokenizer=input('tok512.bin',6227,'037cb335abb25d1fa9e8ecae30ed2a3a8ace9302862ebcdc05d51a6bbb10c312')
  const local=JSON.parse(execFileSync(nativeHTTP,['llama',model,tokenizer,'','200'],{timeout:30000}))
  check(local.generated.length===200 && hash(local.completion)===expected,'Native reference mismatch')
  const streamed=JSON.parse(execFileSync(nativeHTTP,['llama',model,tokenizer,'','200','--stream-ffn'],{timeout:30000}))
  check(JSON.stringify(streamed)===JSON.stringify(local),'Streamed native result mismatch')
  const tiled=JSON.parse(execFileSync(nativeHTTP,['llama',model,tokenizer,'','200','--stream-all'],{timeout:30000}))
  check(JSON.stringify(tiled)===JSON.stringify(local),'Fully tiled native result mismatch')
  const station=await openStation(2,false,false,null,null,null,false,null,false,
    preset?['--stories260k',model,tokenizer]:['--dense',model,tokenizer,'--bos','--steps','200'],90000)
  try {
    const mode=await (await submit(station,'/mode',{})).json()
    check(mode.stories===preset && !mode.sampled && mode.steps===200,'Wrong generation mode')
    const wasm=await (await fetch(station.base+'/matrix.wasm')).arrayBuffer()
    const results=await Promise.all([0,1].map(async()=>{
      const core=(await WebAssembly.instantiate(wasm,{})).instance.exports
      core.__wasm_call_ctors()
      return decodeDense(core,async(route,body)=>{
        const res=await submit(station,route,body)
        check(res.ok,'Station rejected '+route)
        return route==='/shard'?new Uint8Array(await res.arrayBuffer()):res.json()
      },()=>{})
    }))
    for(const r of results){
      check(JSON.stringify(r.generated)===JSON.stringify(local.generated) && hash(r.completion)===expected,'Distributed output mismatch')
      check(r.done && r.commits===1 && r.checks===1000 && !r.unchecked && !r.recovered && !r.takeovers,'Incomplete or repaired round')
      check(r.localSlot.loads>0 && r.localSlot.hits>0,'Missing client contribution')
    }
    const {checks,commits,shard_bytes,resident_bytes}=results[0]
    console.log(JSON.stringify({preset,reference:true,streamed:true,tiled:true,tokens:local.generated.length,checks,commits,shard_bytes,resident_bytes,clients:results.map(r=>r.localSlot)}))
  } finally {await station.close()}
}
verify().catch(e=>{
  console.error('Stories260K failed:',e.constructor===Error && !e.message.includes('/') && e.message.length<90?e.message:'Check local inputs, executable and station availability.')
  process.exitCode=1
})
