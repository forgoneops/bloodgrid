import {core,inputs} from './engine.mjs'
import {createInterface} from 'node:readline'
for await (const line of createInterface({input:process.stdin})) {
  const frame=JSON.parse(line)
  if(frame.kind==='expert') {
    const {index,epoch}=frame
    try {
      const {workerProjection}=await import('./expert.mjs')
      console.log(JSON.stringify({index,epoch,vector:workerProjection(frame)}))
    } catch {console.log(JSON.stringify({index,epoch,error:'Projection failed'}))}
    continue
  }
  const [block,epoch,fail]=frame
  const x=inputs[block], half=core.project(block,x,0,128)
  if (fail) process.exit(73)
  console.log(JSON.stringify([block,epoch,half+core.project(block,x,128,256)]))
}
