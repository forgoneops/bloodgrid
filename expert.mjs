// Local-only transport for bias-free SwiGLU experts. No HTTP imports.
import {openSync, fstatSync, readSync, closeSync, constants} from 'node:fs'
import {core} from './engine.mjs'

const tileBytes=1024*1024
const formats=new Map([['F32',0],['F16',1],['BF16',2]])
function requireThat(ok,message) { if (!ok) throw Error(message) }
function openFile(path,handles) {
  requireThat(typeof path==='string' && path.length,'Expected an explicit local file path')
  const fd=openSync(path,constants.O_RDONLY|constants.O_NONBLOCK)
  handles.push(fd)
  const stat=fstatSync(fd)
  requireThat(stat.isFile() && Number.isSafeInteger(stat.size),'Expected a regular file')
  return {fd,size:stat.size}
}
function read(fd,pos,buf) {
  let done=0
  while(done<buf.length) {
    const n=readSync(fd,buf,done,buf.length-done,pos+done)
    requireThat(n,'Truncated input')
    done+=n
  }
  return buf
}
function json(buf) { return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(buf)) }
function header({fd,size}) {
  const length=Number(read(fd,0,Buffer.alloc(8)).readBigUInt64LE())
  requireThat(length>=2 && length<=16*tileBytes && length+8<=size,'Invalid header size')
  const raw=read(fd,8,Buffer.alloc(length))
  requireThat(raw[0]===123,'Expected SafeTensors JSON header')
  const parsed=json(raw), intervals=[]
  for(const [name,t] of Object.entries(parsed)) {
    if(name==='__metadata__') continue
    const bounds=t?.data_offsets
    requireThat(Array.isArray(bounds) && bounds.length===2 && bounds.every(Number.isSafeInteger)
      && bounds[0]>=0 && bounds[1]>=bounds[0] && bounds[1]<=size-8-length,'Invalid tensor range')
    intervals.push(bounds)
  }
  let end=0
  for(const [lo,hi] of intervals.sort((a,b)=>a[0]-b[0] || a[1]-b[1])) {
    requireThat(lo===end,'Overlapping tensors or gaps')
    end=hi
  }
  requireThat(end===size-length-8,'Unindexed tensor data')
  return {parsed,offset:length+8}
}
function matrix(desc,offset,fd) {
  const {dtype,shape,data_offsets:[lo,hi]}=desc
  requireThat(formats.has(dtype),'Expected F32, F16 or BF16 weights')
  requireThat(Array.isArray(shape) && shape.length===2 && shape.every(n=>Number.isInteger(n) && n>0 && n<=65536),'Expected a nonempty 2D matrix, dimensions <= 65536')
  const [rows,cols]=shape, rowBytes=cols*(dtype==='F32'?4:2)
  requireThat(hi-lo===rows*rowBytes,'Tensor size does not match shape')
  return {fd,rows,cols,rowBytes,dtype,offset:offset+lo}
}
function project(t,buf,input,output) {
  const step=Math.floor(tileBytes/t.rowBytes)
  for(let row=0; row<t.rows; row+=step) {
    const n=Math.min(step,t.rows-row), bytes=n*t.rowBytes
    read(t.fd,t.offset+row*t.rowBytes,new Uint8Array(core.memory.buffer,buf,bytes))
    requireThat(core.expert_rows(buf,bytes/2,formats.get(t.dtype),input,t.cols,output+4*row,n)===1,'Invalid or non-finite projection')
  }
}

function evaluate({g,u,d},ptr,x,gate,up,out,fail=false) {
  project(g,ptr,x,gate)
  if(fail) process.exit(73)
  project(u,ptr,x,up)
  requireThat(core.expert_activate(gate,g.rows,up,u.rows)===1,'Non-finite activation')
  project(d,ptr,gate,out)
}

// The parent supplies inherited read-only descriptors, never file paths.
export function workerProjection({tensors,vector,fail}) {
  const hidden=vector.length, width=tensors.g.rows
  const bytes=tileBytes+4*(hidden+2*width)
  const ptr=core.blood_alloc(bytes,16)>>>0
  requireThat(ptr,'Cannot allocate worker workspace')
  try {
    const x=ptr+tileBytes,gate=x+4*hidden,up=gate+4*width
    new Float32Array(core.memory.buffer,x,hidden).set(vector)
    evaluate(tensors,ptr,x,gate,up,x,fail)
    return Array.from(new Float32Array(core.memory.buffer,x,hidden))
  } finally {core.blood_free(ptr,bytes)}
}

export async function expert(files,prefix,inputPath,k,pipes) {
  requireThat(files?.length && files.length<=16 && prefix,'Supply --weights FILE [--weights FILE ...] --prefix NAME --input VECTOR.json')
  const handles=[],index=new Map()
  let ptr=0,bytes=0
  try {
    for(const path of files) {
      const file=openFile(path,handles)
      const {parsed,offset}=header(file)
      for(const [name,desc] of Object.entries(parsed)) if(name.startsWith(prefix+'.')) {
        requireThat(!index.has(name),'Duplicate projection across shards')
        index.set(name,{desc,offset,fd:file.fd})
      }
    }
    function lookup(base) {
      requireThat(!index.has(base+'.bias'),'Bias tensors are not supported')
      const entry=index.get(base+'.weight')
      requireThat(entry,'Missing '+base+'.weight')
      return matrix(entry.desc,entry.offset,entry.fd)
    }
    function projections(base) {
      const g=lookup(base+'.gate_proj'),u=lookup(base+'.up_proj'),d=lookup(base+'.down_proj')
      requireThat(g.cols===u.cols && g.rows===u.rows && d.cols===g.rows && d.rows===g.cols,'Incompatible projection shapes')
      return {g,u,d}
    }
    const router=k?lookup(prefix+'.gate'):null
    const single=k?null:projections(prefix)
    const hidden=router?router.cols:single.g.cols
    const count=router?router.rows:0
    if(router) requireThat(count<=1024 && k<=count,'Invalid expert count or top-k')
    const input=openFile(inputPath,handles)
    requireThat(input.size<=4*tileBytes,'Input JSON exceeds 4 MiB')
    const vector=json(read(input.fd,0,Buffer.alloc(input.size)))
    requireThat(Array.isArray(vector) && vector.length===hidden && vector.every(x=>Number.isFinite(x) && Number.isFinite(Math.fround(x))),'Expected a finite vector with '+hidden+' elements')
    // Reserve room for one active expert. Never materialize inactive matrices.
    const width=router?65536:single.g.rows
    bytes=tileBytes+4*(3*hidden+2*width+2*count)
    ptr=core.blood_alloc(bytes,16)>>>0
    requireThat(ptr,'Cannot allocate expert workspace')
    const x=ptr+tileBytes,out=x+4*hidden,acc=out+4*hidden
    const gate=acc+4*hidden,up=gate+4*width,scores=up+4*width,probs=scores+4*count
    new Float32Array(core.memory.buffer,x,hidden).set(vector)
    new Float32Array(core.memory.buffer,acc,hidden).fill(0)
    const start=performance.now(),selected=[]
    if(router) {
      project(router,ptr,x,scores)
      requireThat(core.router_topk(scores,count,probs,count,k)===1,'Invalid router result')
      new Float32Array(core.memory.buffer,probs,count).forEach((weight,id)=>{
        if(weight>0) selected.push({id,weight})
      })
      requireThat(selected.length,'No active experts')
    } else selected.push({weight:1})
    const jobs=selected.map(route=>{
      const {g,u,d}=single??projections(`${prefix}.experts.${route.id}`)
      requireThat(g.cols===hidden,'Expert input width differs from router')
      route.formats=[g.dtype,u.dtype,d.dtype]
      route.intermediate=g.rows
      return {g,u,d}
    })
    const report={scope:router?'local-moe':'local-swiglu',hidden,selected,workspace_bytes:bytes}
    if(pipes) {
      const {dispatch}=await import('./dispatch.mjs')
      const execution=await dispatch(jobs,vector,pipes)
      report.pipes=execution.stats
      if(!execution.results) return {...report,verdict:'NO-GO',elapsed_ms:performance.now()-start}
      // Do not change FP32 summation order when workers race or retry.
      for(const [i,result] of execution.results.entries()) {
        new Float32Array(core.memory.buffer,out,hidden).set(result)
        requireThat(core.expert_add(acc,hidden,out,hidden,selected[i].weight)===1,'Non-finite weighted output')
      }
    } else for(const [i,job] of jobs.entries()) {
      evaluate(job,ptr,x,gate,up,out)
      requireThat(core.expert_add(acc,hidden,out,hidden,selected[i].weight)===1,'Non-finite weighted output')
    }
    return {...report,verdict:'GO',elapsed_ms:performance.now()-start,
      output:Array.from(new Float32Array(core.memory.buffer,acc,hidden))}
  } finally {
    if(ptr) core.blood_free(ptr,bytes)
    for(const fd of handles) closeSync(fd)
  }
}
