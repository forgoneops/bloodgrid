// Shared browser and station binding. This parser accepts only the fixed
// public layout, not arbitrary local files. One allocation per model instance.
export const vectors=[[2,-1],[1,2],[-2,1],[-1,-2]]
// One foreground page, one live allocation. Tickets authorize a round;
// they never identify weights. A missing revision forces a cold load.
// Reuse the oldest loaded buffer after a handoff. The station owns KV.
export async function decodeDense(core,post,progress) {
  const slots=[]
  let last=-1, calls=0, loads=0, capacity=0, workspace=0, scratch=0, size=0, width=0, hidden=0
  try {
    let job=await post('/join',{})
    while(!job.done) {
      if(job.waiting) {
        await new Promise(resolve=>setTimeout(resolve,last<0?60:12))
        job=await post('/status',{key:job.key})
        continue
      }
      const {key,serial,layer,width:h,input}=job,d=input.length
      if(![serial,layer,h,d].every(Number.isInteger) || serial<=last || layer<0 || layer>=32 ||
         d<1 || d>1024 || h<1 || h>8192 || 12*d*h>16777216) throw Error('Invalid layer assignment')
      last=serial
      progress(job)
      if(!capacity) {
        capacity=job.slots
        if(!Number.isInteger(capacity) || capacity<1 || capacity>32) throw Error('Invalid layer budget')
        width=d; hidden=h; size=12*d*h
        scratch=8*(d+h)+4*capacity
        workspace=core.blood_alloc(scratch,16)>>>0
        if(!workspace) throw Error('Insufficient memory for workspace')
        new Int32Array(core.memory.buffer,workspace,capacity).fill(0)
      }
      if(job.slots!==capacity || d!==width || h!==hidden) throw Error('Layer budget or shape changed')
      const decision=core.dense_slot(workspace,capacity,layer)
      if(!decision) throw Error('Invalid layer slot')
      const index=Math.abs(decision)-1
      if(decision<0) {
        const data=await post('/shard',{key,serial})
        if(data.length!==size) throw Error('Incomplete layer')
        if(!slots[index]) {
          const ptr=core.blood_alloc(size,16)>>>0
          if(!ptr) throw Error('Insufficient memory for this layer')
          slots[index]=ptr
        }
        new Uint8Array(core.memory.buffer,slots[index],size).set(data)
        loads++
      }
      const x=workspace+4*capacity,y=x+4*d,g=y+4*d,up=g+4*h
      new Float32Array(core.memory.buffer,x,d).set(input)
      if(!core.dense_project(slots[index],size/2,x,d,g,h,up,h,y,d)) throw Error('Layer calculation failed')
      const values=Array.from(new Float32Array(core.memory.buffer,y,d))
      calls++
      job=await post('/result',{key,serial,values})
    }
    if(job.commits!==1) throw Error('Incomplete generation')
    return {...job,localSlot:{weightBytes:size*slots.length,workspaceBytes:scratch,loads,hits:calls-loads,evictions:loads-slots.length}}
  } finally {
    for(const ptr of slots) core.blood_free(ptr,size)
    if(workspace) core.blood_free(workspace,scratch)
  }
}

export async function decodeText(core,post,progress) {
  const weights=24576, words=weights+1, stride=words*2+2
  let loads=0, hits=0, ptr=0, size=0, capacity=0
  try {
    async function ready(reply,delay) {
      while(reply.waiting) {
        await new Promise(resolve=>setTimeout(resolve,delay))
        reply=await post('/status',{key:reply.key})
      }
      return reply
    }
    let job=await ready(await post('/join',{}),180)
    let last=-1, transfers=0
    const {pages,owner}=job
    const residents=[]
    while(!job.done) {
      const {position}=job
      if(!Number.isInteger(position) || position<last || (position===last && job.takeovers<=transfers) || position>=128 || job.input.length!==64 ||
         !Number.isInteger(pages) || pages<1 || pages>4 || !Number.isInteger(owner) || owner<0 || owner>=pages ||
         job.pages!==pages || job.owner!==owner || ![1,2].includes(job.ids.length))
        throw Error('Unexpected decoder assignment')
      last=position
      transfers=job.takeovers
      if(!ptr) {
        capacity=pages===1?1:Math.ceil((4-owner)/pages)
        size=512+stride*capacity
        ptr=core.blood_alloc(size,16)>>>0
        if(!ptr) throw Error('Cannot reserve decoder memory')
        for(let i=0;i<capacity;i++) new Uint16Array(core.memory.buffer,ptr+512+i*stride,words)[weights]=0
      }
      const input=ptr, output=input+256
      progress(job)
      new Float32Array(core.memory.buffer,input,64).set(job.input)
      const values=[]
      for(const id of job.ids) {
        if(!Number.isInteger(id) || id<0 || id>=4) throw Error('Invalid expert')
        if(id%pages!==owner && !transfers) throw Error('Wrong expert owner')
        const index=Math.floor(id/pages)%capacity
        const slot=ptr+512+index*stride
        const cold=job.file && id!==residents[index]
        if(cold) {
          const bytes=await post('/shard',{key:job.key,position,id})
          if(!(bytes instanceof Uint8Array) || bytes.length!==weights*2) throw Error('Invalid expert payload')
          new Uint8Array(core.memory.buffer,slot,bytes.length).set(bytes)
          new Uint16Array(core.memory.buffer,slot,words)[weights]=id+1
          residents[index]=id
        }
        const status=core.text_slot(slot,words,id,input,64,output,64)
        if(job.file && status!==2) throw Error('Missing checkpoint weights')
        if(cold || status===1) loads++
        else if(status===2) hits++
        else throw Error('Projection failed')
        values.push(Array.from(new Float32Array(core.memory.buffer,output,64)))
      }
      job=await ready(await post('/result',{key:job.key,position,ids:job.ids,values}),20)
    }
    if(job.commits!==1) throw Error('Incomplete generation')
    return {...job,localSlot:{weightBytes:capacity*weights*2,loads,hits}}
  } finally {if(ptr) core.blood_free(ptr,size)}
}

export function residentShard(core,fetchBytes) {
  let current=null, identity=null, epoch=0
  function clear() {
    epoch++
    if(current) current.release()
    current=null
    identity=null
  }
  async function acquire({blocks,key,revision,inputs=vectors}) {
    const ids=[...new Set(blocks.map(b=>b[2]))].sort((a,b)=>a-b)
    const next=JSON.stringify([revision,ids,inputs])
    if(current && typeof revision==='string' && revision && identity===next)
      return {model:current,reused:true}
    clear()
    const request=epoch
    const bytes=await fetchBytes(key)
    if(request!==epoch) throw Error('Page paused. Join again.')
    current=layer(core,bytes,blocks,inputs)
    identity=next
    return {model:current,reused:false}
  }
  return {acquire,clear}
}

export function layer(core,bytes,blocks=null,inputs=vectors) {
  const h=Array.isArray(inputs)&&Array.isArray(inputs[0])?inputs[0].length:0
  if(h<2||h>128||inputs.length!==4||(!blocks&&h!==2)||inputs.some(row=>
    !Array.isArray(row)||row.length!==h||row.some(v=>!Number.isFinite(v)||!Number.isFinite(Math.fround(v)))))
    throw Error('Invalid layer inputs')
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength)
  const n=view.getUint32(0,true)
  if(view.getUint32(4,true)!==0 || n>16384 || n%8) throw Error('Invalid demo header')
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
    if(!Number.isInteger(width)||width<1||width>65536||width*h>262144) throw Error('Invalid expert width')
    layout.push({offset:cursor,words:h*width})
    check(`${name}.gate_proj`,'F16',width,h)
    check(`${name}.up_proj`,'BF16',width,h)
    check(`${name}.down_proj`,'F32',h,width)
  }
  if(cursor!==data.length) throw Error('Unexpected tensor payload length')
  const size=data.length+32+8*h
  let ptr=core.blood_alloc(size,16)>>>0
  if(!ptr) throw Error('Cannot reserve layer workspace')
  new Uint8Array(core.memory.buffer,ptr,data.length).set(data)
  const x=ptr+data.length,scores=x+4*h,probs=scores+16,out=probs+16
  function input(token) {
    if(!ptr) throw Error('Expert memory released')
    if(!Number.isInteger(token)||!inputs[token]) throw Error('Invalid demo vector')
    new Float32Array(core.memory.buffer,x,h).set(inputs[token])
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
    if(!core.layer_expert(g,words,g+2*words,words,g+4*words,2*words,x,h,out,h)) throw Error('Expert failed')
    return Array.from(new Float32Array(core.memory.buffer,out,h))
  }
  function release() {
    if(ptr) core.blood_free(ptr,size)
    ptr=0
  }
  return {routes,project,release,ids:[...ids],weightBytes:data.length}
}
