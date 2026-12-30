// Shared browser and station binding. This parser accepts only the fixed
// public layout, not arbitrary local files. One allocation per model instance.
export const vectors=[[2,-1],[1,2],[-2,1],[-1,-2]]
// One foreground page, one live allocation. Tickets authorize a round;
// they never identify weights. A missing revision forces a cold load.
export function residentShard(core,fetchBytes) {
  let current=null, identity=null, epoch=0
  function clear() {
    epoch++
    if(current) current.release()
    current=null
    identity=null
  }
  async function acquire({blocks,key,revision}) {
    const ids=[...new Set(blocks.map(b=>b[2]))].sort((a,b)=>a-b)
    const next=JSON.stringify([revision,ids])
    if(current && typeof revision==='string' && revision && identity===next)
      return {model:current,reused:true}
    clear()
    const request=epoch
    const bytes=await fetchBytes(key)
    if(request!==epoch) throw Error('Page paused. Join again.')
    current=layer(core,bytes,blocks)
    identity=next
    return {model:current,reused:false}
  }
  return {acquire,clear}
}

export function layer(core,bytes,blocks=null) {
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength)
  const n=view.getUint32(0,true)
  if(view.getUint32(4,true)!==0 || n>8192 || n%8) throw Error('Invalid demo header')
  const header=JSON.parse(new TextDecoder().decode(bytes.subarray(8,8+n)))
  const data=bytes.subarray(8+n)
  const ids=blocks?[...new Set(blocks.map(b=>b[2]))].sort((a,b)=>a-b):[0,1,2,3]
  const layout=[]
  if(!ids.length || ids.some(id=>!Number.isInteger(id)||id<0||id>63) ||
    Object.keys(header).length!==3*ids.length+(blocks?0:1))
    throw Error('Unexpected expert set')
  let cursor=0
  function check(name,dtype,rows,cols) {
    const t=header['demo.'+name+'.weight'], size=rows*cols*(dtype==='F32'?4:2)
    if(!t || t.dtype!==dtype || t.shape.length!==2 || t.shape[0]!==rows || t.shape[1]!==cols ||
       t.data_offsets[0]!==cursor || t.data_offsets[1]!==cursor+size) throw Error('Unexpected demo tensor')
    cursor+=size
  }
  if(!blocks) check('gate','F32',4,2)
  for(const i of ids) {
    const name=`experts.${i}`
    const gate=header[`demo.${name}.gate_proj.weight`]
    const width=gate && Array.isArray(gate.shape) && gate.shape[0]
    if(!Number.isInteger(width)||width<1||width>65536) throw Error('Invalid expert width')
    layout.push({offset:cursor,words:2*width})
    check(`${name}.gate_proj`,'F16',width,2)
    check(`${name}.up_proj`,'BF16',width,2)
    check(`${name}.down_proj`,'F32',2,width)
  }
  if(cursor!==data.length) throw Error('Unexpected tensor payload length')
  const size=data.length+48
  let ptr=core.blood_alloc(size,16)>>>0
  if(!ptr) throw Error('Cannot reserve layer workspace')
  new Uint8Array(core.memory.buffer,ptr,data.length).set(data)
  const x=ptr+data.length,scores=x+8,probs=scores+16,out=probs+16
  function input(token) {
    if(!ptr) throw Error('Expert memory released')
    if(!Number.isInteger(token)||!vectors[token]) throw Error('Invalid demo vector')
    new Float32Array(core.memory.buffer,x,2).set(vectors[token])
  }
  function routes() {
    if(blocks) throw Error('Routing belongs to the station')
    const jobs=[]
    for(let token=0;token<4;token++) {
      input(token)
      if(!core.expert_rows(ptr,16,0,x,2,scores,4) || !core.router_topk(scores,4,probs,4,2)) throw Error('Routing failed')
      new Float32Array(core.memory.buffer,probs,4).forEach((weight,id)=>{
        if(weight>0) jobs.push({token,id,weight})
      })
    }
    if(jobs.length!==8) throw Error('Unexpected routing count')
    return jobs
  }
  function project(token,id) {
    input(token)
    if(!Number.isInteger(id)||id<0||id>63) throw Error('Invalid demo expert')
    const slot=ids.indexOf(id)
    if(slot<0) throw Error('Expert not resident')
    const {offset,words}=layout[slot],g=ptr+offset
    if(!core.layer_expert(g,words,g+2*words,words,g+4*words,2*words,x,2,out,2)) throw Error('Expert failed')
    return Array.from(new Float32Array(core.memory.buffer,out,2))
  }
  function release() {
    if(ptr) core.blood_free(ptr,size)
    ptr=0
  }
  return {routes,project,release,ids:[...ids],weightBytes:data.length}
}
