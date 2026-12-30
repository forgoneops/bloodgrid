// No downloads or pretrained data. Create a pair of disposable SafeTensors
// shards with hand-encoded half values and compare to an independent oracle.
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,rmSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {spawnSync} from 'node:child_process'
const dir=mkdtempSync(join(tmpdir(),'matrix-expert-'))
const file=n=>join(dir,n)
const prefix='model.layers.0.mlp.experts.2'
function shard(name,entries) {
  let pos=0
  const header={}, buffers=[]
  for(const [key,dtype,shape,data] of entries) {
    const bytes=Buffer.from(data.buffer,data.byteOffset,data.byteLength)
    header[key.endsWith(".weight")?key:`${prefix}.${key}_proj.weight`]={dtype,shape,data_offsets:[pos,pos+bytes.length]}
    buffers.push(bytes)
    pos+=bytes.length
  }
  const json=JSON.stringify(header), meta=Buffer.from(json.padEnd(Math.ceil(json.length/8)*8))
  const len=Buffer.alloc(8)
  len.writeBigUInt64LE(BigInt(meta.length))
  writeFileSync(file(name),Buffer.concat([len,meta,...buffers]))
}
const binary=process.env.MATRIX_NATIVE
let compared=0, refused=0
function batch(vectors,expected,extra=[]) {
  const path=file('batch.json')
  writeFileSync(path,JSON.stringify(vectors))
  const r=spawnSync(binary,['expert','--batch','--weights',file('a.safetensors'),
    '--weights',file('b.safetensors'),'--prefix',prefix,'--input',path,...extra],{encoding:'utf8',timeout:8000})
  assert.ifError(r.error)
  assert.equal(r.signal,null)
  if(!expected) {
    assert.notEqual(r.status,0)
    assert.equal(r.stdout,'')
    return
  }
  assert.equal(r.status,0,r.stderr)
  const {output,reads}=JSON.parse(r.stdout)
  assert.deepEqual(output.map(row=>row.map(Math.fround)),expected.map(row=>row.map(Math.fround)))
  assert(reads.largest_tile<=1048576)
  console.log('Batch FP32 parity:',JSON.stringify(reads))
  return reads
}
function run(status,extra=[]) {
  const args=['expert','--weights',file('a.safetensors'),
    '--weights',file('b.safetensors'),'--prefix',prefix,'--input',file('x.json'),'--json',...extra]
  const options={encoding:'utf8',timeout:8000}
  const p=spawnSync(process.execPath,['matrix.mjs',...args],options)
  if(binary && !extra.includes('--pipes')) {
    const native=spawnSync(binary,args,options)
    assert.ifError(native.error)
    assert.equal(native.signal,null)
    if(status===0) {
      assert.equal(native.status,0,native.stderr)
      const report=JSON.parse(native.stdout)
      assert.equal(report.verdict,'GO')
      // Blood prints the shortest round-tripping F32 decimal, not a JS double.
      assert.deepEqual(report.output.map(Math.fround),JSON.parse(p.stdout).output.map(Math.fround))
      compared++
    } else {
      assert.notEqual(native.status,0)
      assert.equal(native.stdout,'')
      refused++
    }
  }
  assert.equal(p.status,status,p.stderr)
  if(status===2) {assert.equal(p.stdout,''); return p.stderr}
  return JSON.parse(p.stdout)
}
try {
  const gate=['gate','F16',[3,2],new Uint16Array([0x3c00,0x3800,0xbc00,0x4000,0,0x3c00])]
  const up=['up','BF16',[3,2],new Uint16Array([0x4000,0,0x3f80,0xbf80,0xbf00,0x3f80])]
  const down=['down','F32',[2,3],new Float32Array([1,2,-1,-1,0.5,3])]
  shard('a.safetensors',[gate,up]); shard('b.safetensors',[down])
  writeFileSync(file('x.json'),'[2,-1]')
  const silu=x=>x/(1+Math.exp(-x))
  const a=4*silu(1.5),b=3*silu(-4),c=-2*silu(-1)
  const want=[a+2*b-c,-a+0.5*b+3*c]
  const first=run(0)
  assert.equal(first.output.length,2)
  assert(first.output.every((x,i)=>Math.abs(x-want[i])<0.000002))
  console.log('Mixed F16/BF16/F32',first.output,'reference',want)
  assert.match(run(2,['--weights',file('a.safetensors')]),/Duplicate/)
  writeFileSync(file('x.json'),'[1]')
  assert.match(run(2),/finite vector/)
  writeFileSync(file('x.json'),'[2,-1]')
  // Routing scores [0, -1, 2]. Omit expert 1 entirely. Expert 0 has
  // the opposite output of expert 2, making normalization observable.
  const router=[prefix+'.gate.weight','F32',[3,2],new Float32Array([0,0,0,1,1,0])]
  const projections=(id,sign)=>[gate,up,down].map(([key,type,shape,data])=>[
    `${prefix}.experts.${id}.${key}_proj.weight`,type,shape,key==='down'?data.map(x=>x*sign):data])
  shard('a.safetensors',[router,...projections(0,-1)])
  shard('b.safetensors',projections(2,1))
  const routed=run(0,['--top-k','2'])
  assert.deepEqual(routed.selected.map(x=>x.id),[0,2])
  const scale=(Math.exp(2)-1)/(Math.exp(2)+1)
  assert(routed.output.every((x,i)=>Math.abs(x-want[i]*scale)<0.000002))
  console.log('Top 2 of 3',routed.selected.map(x=>x.weight),routed.output,'reference',want.map(x=>x*scale))
  const flags=['--top-k','2','--pipes']
  for(const mode of ['none','A','B']) {
    const parallel=run(0,[...flags,'--fail',mode])
    assert.deepEqual(parallel.output,routed.output)
    const {workers,attempts,commits,reaped}=parallel.pipes
    assert(reaped && commits===1 && workers[0].pid!==workers[1].pid)
    assert.deepEqual(workers.map(w=>w.code),['A','B'].map(w=>mode===w?73:0))
    assert.equal(attempts.length,mode==='none'?2:3)
    if(mode!=='none') {
      const lost=mode==='A'?0:1
      assert.deepEqual(attempts[2],{index:lost,owner:1-lost,epoch:2})
    }
    console.log('SafeTensors pipes',mode,workers,parallel.pipes.elapsed_ms,'ms')
  }
  const timeout=run(1,[...flags,'--timeout-ms','1'])
  assert(timeout.pipes.reaped && !timeout.pipes.commits && !('output' in timeout))
  assert.equal(timeout.pipes.reason,'Deadline exceeded')
  assert.match(run(2,['--top-k','3']),/Missing/)
  assert.match(run(2,['--top-k','4']),/Invalid expert count/)
  // Pending routes must also transfer, without replaying the healthy peer.
  shard('a.safetensors',[router,...projections(0,-1),...projections(1,1)])
  if(binary) {
    const inputs=[[2,-1],[-1,2],[2,-1]]
    const flags=['--top-k','2']
    writeFileSync(file('x.json'),'[-1,2]')
    const other=run(0,flags)
    writeFileSync(file('x.json'),'[2,-1]')
    const reads=batch(inputs,[routed.output,other.output,routed.output],flags)
    assert.equal(reads.experts,3)
    assert.equal(reads.tensor_bytes,24+3*48)
    assert.equal(reads.separate_bytes,3*(24+2*48))
    batch([[2,-1],[0]],null,flags)
    batch(Array(17).fill([2,-1]),null,flags)
  }
  const three=run(0,['--top-k','3'])
  const resumed=run(0,['--top-k','3','--pipes','--fail','A'])
  assert.deepEqual(resumed.output,three.output)
  assert.deepEqual(resumed.pipes.attempts.map(t=>[t.index,t.owner,t.epoch]),
    [[0,0,1],[1,1,1],[0,1,2],[2,1,2]])
  assert(resumed.pipes.reaped && resumed.pipes.commits===1)
  shard('a.safetensors',[gate,up])
  down[3][0]=NaN
  shard('b.safetensors',[down]); assert.match(run(2),/non-finite/)
  const rejected=run(1,['--pipes'])
  assert(rejected.pipes.reaped && !rejected.pipes.commits && !('output' in rejected))
  writeFileSync(file('b.safetensors'),Buffer.alloc(8,255))
  assert.match(run(2),/header size/)
  // Matrix larger than one tile, with nonzero values on both sides of the cut.
  const width=513, weights=new Float32Array(width*width)
  weights[0]=1; weights[weights.length-1]=-1
  shard('a.safetensors',[['gate','F32',[width,width],weights],['up','F32',[width,width],weights]])
  shard('b.safetensors',[['down','F32',[width,width],weights]])
  writeFileSync(file('x.json'),JSON.stringify(Array(width).fill(1)))
  const tiled=run(0)
  if(binary) {
    const reads=batch(Array(2).fill(Array(width).fill(1)),[tiled.output,tiled.output])
    assert.equal(reads.tiles,6)
    assert.equal(reads.tensor_bytes,3*width*width*4)
    assert.equal(reads.separate_bytes,2*reads.tensor_bytes)
  }
  assert.deepEqual(run(0,['--pipes']).output,tiled.output)
  assert(Math.abs(tiled.output[0]-silu(1))<1e-6 && Math.abs(tiled.output.at(-1)-silu(-1))<1e-6)
  assert(tiled.output.slice(1,-1).every(v=>v===0))
  console.log('PASS: tile boundary, invalid header, nonfinite, input length, duplicate projection')
  if(binary) console.log('Native Blood vs Wasm:',{compared,refused})
} finally {
  rmSync(dir,{recursive:true,force:true})
  assert(!existsSync(dir))
}
