import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {station} from './station.mjs'

// Run the same HTTP scenarios against either station. Never log the link.
export const nativeHTTP=process.env.MATRIX_NATIVE
export async function openStation(pages,paired=false,moe=false,publicLayer=null,top=null,input=null,text=false,checkpoint=null,sampled=false,extra=[],timeout=20000) {
  if(!nativeHTTP) {
    const records=[]
    const s=station('test',r=>records.push(r),paired,moe)
    await new Promise(resolve=>s.listen(0,'127.0.0.1',resolve))
    return {base:'http://127.0.0.1:'+s.address().port,secret:'test',records,close(){s.close();s.closeAllConnections()}}
  }
  const child=spawn(nativeHTTP,['serve','--port','0','--pages',String(pages),...(paired?['--paired']:[]),...(moe?['--moe']:[]),...(publicLayer?['--public-layer',publicLayer]:[]),...(top?['--top-k',String(top)]:[]),...(input?['--public-input',input]:[]),...(text?['--text']:[]),...(checkpoint?['--public-checkpoint',checkpoint]:[]),...(sampled?['--trusted-sample']:[]),...extra],
    {stdio:['ignore','pipe','inherit'],timeout})
  const done=once(child,'exit')
  async function close(){child.kill();await done}
  try {
    const [line]=await once(child.stdout,'data',{signal:AbortSignal.timeout(3000)})
    const link=new URL(line.toString().trim())
    assert(/^[a-f0-9]{32}$/.test(link.hash.slice(1)))
    return {base:link.origin,secret:link.hash.slice(1),close}
  } catch(e) {await close();throw e}
}
export async function submit(s,path,data) {
  const send=(route,payload)=>fetch(s.base+route,{method:'POST',headers:{Authorization:'Bearer '+s.secret},
    body:JSON.stringify(payload),signal:AbortSignal.timeout(6000)})
  let response=await send(path,data)
  for(let i=0;response.ok && path==='/result' && (await response.clone().json()).pending;i++) {
    assert(i<40)
    await new Promise(resolve=>setTimeout(resolve,150))
    response=await send('/status',{key:data.key})
  }
  return response
}