import {core,inputs} from './engine.mjs'
import {createInterface} from 'node:readline'
for await (const line of createInterface({input:process.stdin})) {
  const [block,epoch,fail]=JSON.parse(line)
  const x=inputs[block], half=core.project(block,x,0,128)
  if (fail) process.exit(73)
  console.log(JSON.stringify([block,epoch,half+core.project(block,x,128,256)]))
}
