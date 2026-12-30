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
export function allocate(spec=local,target=1024,size=256) {
  const count = Math.ceil(target/size)
  if (!spec.length || spec.length>9 || count>4096) throw Error('Use 1..9 donors and at most 4096 blocks')
  const donors = spec.map(text => {
    if (!/^[a-zA-Z0-9_-]{1,32}(:[0-9]{1,8}){3}$/.test(text)) throw Error('Expected ID:TOTAL:RESERVE:MS')
    const [id,...nums] = text.split(':'), [total,reserve,ms] = nums.map(Number)
    if (reserve>total) throw Error('Reserve exceeds total')
    return {id,total,reserve,ms,slots:core.slots(total,reserve,size),used:0}
  })
  if (new Set(donors.map(d=>d.id)).size!==donors.length) throw Error('Duplicate donor')
  const free = donors.map(d=>d.slots)
  const capacity = core.capacity(free.reduce((a,b)=>a+b), Math.max(...free))
  const pairs=[]
  if (capacity>=count) for (let i=0;i<count;i++) {
    const pair = core.pair(...free)
    if (pair<0) throw Error('Placement invariant failed')
    const ids = [Math.floor(pair/9),pair%9]
    for (const j of ids) { free[j]--; donors[j].used+=size }
    pairs.push(ids)
  }
  return {donors,pairs,target_mib:target,capacity_mib:capacity*size,block_mib:size}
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
