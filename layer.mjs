// Shared browser and station binding. This parser accepts only the fixed
// public layout, not arbitrary local files. One allocation per model instance.
export const vectors=[[2,-1],[1,2],[-2,1],[-1,-2]]
export function layer(core,bytes) {
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength)
  const n=view.getUint32(0,true)
  if(view.getUint32(4,true)!==0 || n>8192 || n%8) throw Error('Invalid demo header')
  const header=JSON.parse(new TextDecoder().decode(bytes.subarray(8,8+n)))
  const data=bytes.subarray(8+n)
  if(data.length!==224) throw Error('Unexpected demo size')
  let cursor=0
  function check(name,dtype,rows,cols) {
    const t=header['demo.'+name+'.weight'], size=rows*cols*(dtype==='F32'?4:2)
    if(!t || t.dtype!==dtype || t.shape.length!==2 || t.shape[0]!==rows || t.shape[1]!==cols ||
       t.data_offsets[0]!==cursor || t.data_offsets[1]!==cursor+size) throw Error('Unexpected demo tensor')
    cursor+=size
  }
  check('gate','F32',4,2)
  for(let i=0;i<4;i++) {
    check(`experts.${i}.gate_proj`,'F16',3,2)
    check(`experts.${i}.up_proj`,'BF16',3,2)
    check(`experts.${i}.down_proj`,'F32',2,3)
  }
  const ptr=core.blood_alloc(272,16)>>>0
  if(!ptr) throw Error('Cannot reserve layer workspace')
  new Uint8Array(core.memory.buffer,ptr,224).set(data)
  const x=ptr+224,scores=x+8,probs=scores+16,out=probs+16
  function input(token) {
    if(!Number.isInteger(token)||!vectors[token]) throw Error('Invalid demo vector')
    new Float32Array(core.memory.buffer,x,2).set(vectors[token])
  }
  function routes() {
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
    if(!Number.isInteger(id)||id<0||id>3) throw Error('Invalid demo expert')
    const g=ptr+32+48*id
    if(!core.layer_expert(g,6,g+12,6,g+24,12,x,2,out,2)) throw Error('Expert failed')
    return Array.from(new Float32Array(core.memory.buffer,out,2))
  }
  return {routes,project}
}
