// Host bindings for the Blood module. All memory sizes are synthetic MiB.
import {readFileSync} from 'node:fs'
export const wasm = readFileSync(new URL('./matrix.wasm', import.meta.url))
export const core = new WebAssembly.Instance(new WebAssembly.Module(wasm)).exports
core.__wasm_call_ctors()
export const inputs = [7,11,13,17]
export const reference = () => inputs.map((x,i) => core.project(i,x,0,256))
export const defaults = ['0:1536:512:3','1:1024:256:3','2:1280:512:3','3:768:256:9',
  '4:1024:512:9','5:512:256:9','6:768:512:9','7:512:400:9']
export const local = ['A:1280:256:0','B:1536:512:0']
// Blood owns the complete allocation, failure, and admission pass. The host
// validates wire types, maps names to indexes and formats the result only.
function place(spec,target,size,budget,lost,unready) {
  if (![target,size,budget].every(n=>Number.isSafeInteger(n)&&n>=1&&n<=1e8)) throw Error('Invalid simulation limits')
  const count = Math.ceil(target/size)
  if (!spec.length || spec.length>9 || count>4096) throw Error('Use 1..9 donors and at most 4096 blocks')
  const donors = spec.map(text => {
    if (!/^[a-zA-Z0-9_-]{1,32}(:[0-9]{1,8}){3}$/.test(text)) throw Error('Expected ID:TOTAL:RESERVE:MS')
    const [id,...nums] = text.split(':'), [total,reserve,ms] = nums.map(Number)
    if (reserve>total) throw Error('Reserve exceeds total')
    return {id,total,reserve,ms}
  })
  if (new Set(donors.map(d=>d.id)).size!==donors.length) throw Error('Duplicate donor')
  const names=donors.map(d=>d.id)
  const failed=names.indexOf(lost??names[0])
  if (failed<0 || unready.some(id=>!names.includes(id))) throw Error('Unknown donor')
  const pool=donors.flatMap(d=>[d.total,d.reserve,d.ms,+!unready.includes(d.id)])
  const words=22+3*count, bytes=4*(pool.length+words)
  const ptr=core.blood_alloc(bytes,16)>>>0
  if(!ptr) throw Error('Cannot reserve placement state')
  try {
    new Int32Array(core.memory.buffer,ptr,pool.length).set(pool)
    const output=ptr+4*pool.length
    const code=core.placement(ptr,pool.length,target,size,budget,failed,output,words)
    if(code<0) throw Error('Invalid placement')
    const data=new Int32Array(core.memory.buffer,output,words)
    donors.forEach((d,i)=>{ d.slots=data[4+2*i]; d.used=data[5+2*i] })
    const pairs=[], owners=[]
    for(let i=0;i<data[1];i++) {
      const k=22+3*i
      pairs.push([data[k],data[k+1]])
      owners.push(data[k+2])
    }
    const plan={donors,pairs,target_mib:target,capacity_mib:data[0],block_mib:size}
    return {plan,code,owners,lost:names[failed],ms:data[2]*1e6+data[3]}
  } finally {core.blood_free(ptr,bytes)}
}

export function allocate(spec=local,target=1024,size=256) {
  return place(spec,target,size,100,undefined,[]).plan
}

export function simulate(spec,lost,unready=[],target=2048,size=256,budget=100) {
  const r=place(spec,target,size,budget,lost,unready)
  const reason=['complete','insufficient_capacity','no_ready_replica','over_budget'][r.code]
  const report={...r.plan,scope:'synthetic',lost:r.lost,verdict:r.code?'NO-GO':'GO',
    rerouted:[],missing:[],commits:0,budget_ms:budget,reason}
  if(r.code===1) return report
  report.events=[]
  r.owners.forEach((owner,block)=>{
    const [primary]=r.plan.pairs[block]
    report.events.push({block,epoch:1,sender:primary,status:'stale'})
    if(owner<0) {report.missing.push(block);return}
    if(owner!==primary) report.rerouted.push({block,destination:r.plan.donors[owner].id})
    for(const status of ['accepted','duplicate']) report.events.push({block,epoch:2,sender:owner,status})
  })
  if(r.code!==2) {report.commits=1;report.remote_ms=r.ms}
  return report
}

export class Ledger {
  constructor(plan,expected) {
    this.expected=expected
    this.routes=plan.pairs.map(([a,b],i)=>({owner:i%2?b:a, backup:i%2?a:b, epoch:1}))
    this.values=new Map()
    this.events=[]
    this.commits=0
  }
  move(i,lost,ready=true) {
    const r=this.routes[i]
    if (this.values.has(i) || r.owner!==lost) throw Error('Not outstanding')
    r.owner=core.route(r.owner,r.backup,lost,+ready)
    r.epoch++
    if (r.owner<0) throw Error('No ready replica')
  }
  receive(i,epoch,sender,value) {
    const r=this.routes[i]
    if (!r || !Number.isInteger(value) || Math.abs(value)>2147483647 || !Number.isSafeInteger(epoch) || epoch<1 || epoch>2) throw Error('Invalid frame')
    const code=core.admit(epoch,sender,r.epoch,r.owner,+this.values.has(i),value,this.expected[i])
    this.events.push({block:i,epoch,sender,status:['stale','accepted','duplicate','incorrect'][code]})
    if (code===1) this.values.set(i,value)
    return code===1
  }
  commit() {
    if (this.commits || this.values.size!==this.expected.length) throw Error('Incomplete or repeated commit')
    this.commits++
    return this.expected.map((_,i)=>this.values.get(i))
  }
}
