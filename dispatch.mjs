// Single invocation, one frame per worker per wave. Blood owns the live
// assignment table and the barrier. No network, temp shards or model copies.
import {core} from './engine.mjs'
import {start,stop} from './pipes.mjs'

const words=99
export async function dispatch(jobs,vector,{fail,timeout}) {
  const victim=['A','B'].indexOf(fail)
  if(victim>=jobs.length) throw Error('Selected worker has no assigned expert')
  const descriptors=[...new Set(jobs.flatMap(job=>Object.values(job).map(t=>t.fd)))]
  const frames=jobs.map(job=>Object.fromEntries(Object.entries(job).map(([name,t])=>
    [name,{...t,fd:3+descriptors.indexOf(t.fd)}])))
  const ptr=core.blood_alloc(words*4,16)>>>0
  if(!ptr) throw Error('Cannot reserve dispatch state')
  const workers=[],results=[],started=performance.now()
  const stats={timeout_ms:timeout,attempts:[],commits:0,fail}
  let expired=false, timer, lost=-1
  const deadline=()=>{
    if(expired || performance.now()-started>=timeout) throw Error('Deadline exceeded')
  }
  try {
    if(!core.dispatch_open(ptr,words,jobs.length)) throw Error('Invalid route count')
    for(let i=0;i<2;i++) workers.push(start(descriptors))
    timer=setTimeout(()=>{
      expired=true
      for(const w of workers) w.child.kill('SIGKILL')
    },timeout)
    while(results.filter(Boolean).length<jobs.length) {
      deadline()
      const state=new Int32Array(core.memory.buffer,ptr,words)
      const wave=new Map()
      for(let index=0;index<jobs.length;index++) {
        const row=3+3*index, owner=state[row], epoch=state[row+1]
        if(state[row+2] || wave.has(owner)) continue
        const attempt={index,owner,epoch}
        stats.attempts.push(attempt)
        wave.set(owner,attempt)
      }
      if(!wave.size) throw Error('No live route')
      const requests=[...wave.values()]
      const replies=await Promise.allSettled(requests.map(({index,owner,epoch})=>
        workers[owner].send({kind:'expert',index,epoch,vector,tensors:frames[index],fail:owner===victim})))
      deadline()
      for(const [i,reply] of replies.entries()) {
        const {index,owner,epoch}=requests[i]
        if(reply.status==='rejected') {
          const exit=await workers[owner].closed
          deadline()
          if((owner===victim && exit.code!==73) || !core.dispatch_lost(ptr,words,owner)) throw Error('Worker recovery failed')
          lost=owner
          stats.retried=index
          continue
        }
        const data=reply.value
        if(data.error || data.index!==index || data.epoch!==epoch || !Array.isArray(data.vector) ||
           data.vector.length!==vector.length || !data.vector.every(Number.isFinite) ||
           !core.dispatch_accept(ptr,words,index,owner,epoch)) throw Error('Invalid expert result')
        results[index]=data.vector
      }
    }
    deadline()
    if(victim!==-1 && lost!==victim) throw Error('Requested exit not observed')
    if(!core.dispatch_commit(ptr,words)) throw Error('Incomplete dispatch')
    stats.commits=1
  } catch(e) {stats.reason=expired?'Deadline exceeded':e.message}
  finally {
    clearTimeout(timer)
    core.blood_free(ptr,words*4)
    stats.workers=await stop(workers)
    stats.elapsed_ms=performance.now()-started
    stats.reaped=stats.workers.length===2 && stats.workers.every(w=>!!w.pid)
    if(!stats.reason && (!stats.reaped || stats.workers.some((w,i)=>i!==lost && w.code!==0))) {
      stats.reason='Unexpected worker shutdown'
    }
  }
  return {stats,results:stats.reason?null:results}
}
