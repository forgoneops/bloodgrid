// This is the entire public model. Never resolve a path from a request.
export function fixture(widths=[3,3,3,3],router=[1,0,0,1,-1,0,0,-1],hidden=2) {
  const header={}, buffers=[]
  let pos=0
  function tensor(name,dtype,shape,data) {
    const bytes=Buffer.from(data.buffer,data.byteOffset,data.byteLength)
    header['demo.'+name+'.weight']={dtype,shape,data_offsets:[pos,pos+bytes.length]}
    buffers.push(bytes)
    pos+=bytes.length
  }
  if(router.length!==hidden*widths.length) throw Error('Invalid router shape')
  tensor('gate','F32',[widths.length,hidden],new Float32Array(router))
  for(let id=0;id<widths.length;id++) {
    const prefix=`experts.${id}.`
    const w=widths[id]
    const repeat=values=>Uint16Array.from({length:hidden*w},(_,i)=>values[i%values.length])
    const rows=[[1+id,2,-1],[-1,0.5-id,3]]
    tensor(prefix+'gate_proj','F16',[w,hidden],repeat([0x3c00,0x3800,0xbc00,0x4000,0,0x3c00]))
    tensor(prefix+'up_proj','BF16',[w,hidden],repeat([0x4000,0,0x3f80,0xbf80,0xbf00,0x3f80]))
    tensor(prefix+'down_proj','F32',[hidden,w],Float32Array.from({length:hidden*w},(_,i)=>rows[Math.floor(i/w)%2][i%w%3]))
  }
  const json=JSON.stringify(header), meta=Buffer.from(json.padEnd(Math.ceil(json.length/8)*8))
  const len=Buffer.alloc(8)
  len.writeBigUInt64LE(BigInt(meta.length))
  return Buffer.concat([len,meta,...buffers])
}
