import {spawn} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {createInterface} from 'node:readline'
import {allocate,Ledger,reference} from './engine.mjs'
const now=()=>process.hrtime.bigint(), elapsed=t=>Number(now()-t)

export function start(fds=[]) {
  const child=spawn(process.execPath,[fileURLToPath(new URL('./worker.mjs',import.meta.url))],{stdio:['pipe','pipe','inherit',...fds]})
  let pending
  const reject=e=>{ pending?.reject(e); pending=null }
  let ended=false
  child.on('error',reject)
  child.stdin.on('error',reject)
  const closed=new Promise(resolve=>child.once('close',code=>{
    ended=true
    reject(Error('Worker exited'))
    resolve({pid:child.pid,code})
  }))
  createInterface({input:child.stdout}).on('line',line=>{
    try { pending?.resolve(JSON.parse(line)); pending=null } catch(e) { reject(e) }
  })
  function send(frame) {
    return new Promise((resolve,reject)=>{
      if (pending || ended || child.exitCode!==null || child.signalCode!==null) return reject(Error('Worker not ready'))
      pending={resolve,reject}
      child.stdin.write(JSON.stringify(frame)+'\n')
    })
  }
  return {child,send,closed}
}

export async function stop(workers) {
  for (const w of workers) w.child.stdin.end()
  const kill=setTimeout(()=>workers.forEach(w=>w.child.kill('SIGKILL')),400)
  try {return await Promise.all(workers.map(w=>w.closed))}
  finally {clearTimeout(kill)}
}

export async function ipc(fail,timeout) {
  const plan=allocate(), baseline=now(), expected=reference(), single_ns=elapsed(baseline)
  const ledger=new Ledger(plan,expected), startTime=now(), workers=[]
  const out={scope:'local-pipes',single_ns,reference:expected,fail,timeout_ms:timeout,verdict:'NO-GO',correct:false,events:ledger.events}
  let timer,expired=false
  try {
    for (const d of plan.donors) workers.push(start())
    timer=setTimeout(()=>{ expired=true; for (const w of workers) w.child.kill('SIGKILL') },timeout)
    const request=async (i,crash=false)=>{
      const {owner,epoch}=ledger.routes[i]
      const [id,gen,value]=await workers[owner].send([i,epoch,crash])
      if (id!==i || !ledger.receive(id,gen,owner,value)) throw Error('Invalid reply')
      if (ledger.receive(id,gen,owner,value)) throw Error('Replay accepted')
    }
    await Promise.all([request(0),request(1)])
    const victim=['A','B'].indexOf(fail)
    if (victim<0) await Promise.all([request(2),request(3)])
    else {
      const i=victim+2
      const results=await Promise.allSettled([request(i,true),request(5-i)])
      const detected=now()
      if (results[0].status!=='rejected' || results[1].status!=='fulfilled' || (await workers[victim].closed).code!==73) throw Error('Unexpected exit')
      ledger.move(i,victim,workers[1-victim].child.exitCode===null)
      if (ledger.receive(i,1,victim,expected[i])) throw Error('Stale reply accepted')
      await request(i)
      out.retry={block:i,from:victim,to:1-victim}
      out.recovery_ns=elapsed(detected)
    }
    out.job_ns=elapsed(startTime)
    if (expired || out.job_ns>timeout*1e6) throw Error('Deadline exceeded')
    out.result=ledger.commit()
    out.correct=out.result.every((x,i)=>x===expected[i])
  } catch(e) {out.reason=expired?'Deadline exceeded':e.message}
  finally {
    clearTimeout(timer)
    out.workers=await stop(workers)
    out.total_ipc_ns=elapsed(startTime)
    out.commits=ledger.commits
    out.reaped=out.workers.length===2 && out.workers.every(w=>!!w.pid)
    if (out.correct && out.reaped && out.workers.every((w,i)=>w.code===('AB'[i]===fail?73:0))) out.verdict='GO'
  }
  return out
}
