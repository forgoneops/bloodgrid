// This is the entire public model. Never resolve a path from a request.
export function fixture() {
  const header={}, buffers=[]
  let pos=0
  function tensor(name,dtype,shape,data) {
    const bytes=Buffer.from(data.buffer,data.byteOffset,data.byteLength)
    header['demo.'+name+'.weight']={dtype,shape,data_offsets:[pos,pos+bytes.length]}
    buffers.push(bytes)
    pos+=bytes.length
  }
  tensor('gate','F32',[4,2],new Float32Array([1,0,0,1,-1,0,0,-1]))
  for(let id=0;id<4;id++) {
    const prefix=`experts.${id}.`
    tensor(prefix+'gate_proj','F16',[3,2],new Uint16Array([0x3c00,0x3800,0xbc00,0x4000,0,0x3c00]))
    tensor(prefix+'up_proj','BF16',[3,2],new Uint16Array([0x4000,0,0x3f80,0xbf80,0xbf00,0x3f80]))
    tensor(prefix+'down_proj','F32',[2,3],new Float32Array([1+id,2,-1,-1,0.5-id,3]))
  }
  const json=JSON.stringify(header), meta=Buffer.from(json.padEnd(Math.ceil(json.length/8)*8))
  const len=Buffer.alloc(8)
  len.writeBigUInt64LE(BigInt(meta.length))
  return Buffer.concat([len,meta,...buffers])
}
