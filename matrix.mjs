import {parseArgs} from 'node:util'
import {allocate,core,defaults,Ledger} from './engine.mjs'
import {ipc} from './pipes.mjs'

function number(v,max=1e8) {
  if (!/^[1-9][0-9]*$/.test(v) || +v>max) throw Error(`Expected integer in 1..${max}`)
  return +v
}
function simulate(spec,lost,unready=[],target=2048,size=256,budget=100) {
  const plan=allocate(spec,target,size), {donors,pairs}=plan
  const index=name=>{
    const i=donors.findIndex(d=>d.id===name)
    if (i<0) throw Error('Unknown donor')
    return i
  }
  const failed=index(lost??donors[0].id), cold=unready.map(index)
  const out={...plan,scope:'synthetic',lost:donors[failed].id,verdict:'NO-GO',rerouted:[],missing:[],commits:0,budget_ms:budget}
  const reason=over=>['complete','insufficient_capacity','no_ready_replica','over_budget'][core.verdict(target,plan.capacity_mib,out.missing.length,+over)]
  if (!pairs.length) return {...out,reason:reason(false)}
  const ledger=new Ledger(plan,pairs.map(()=>0))
  let ms=0
  for (const [i,[a,b]] of pairs.entries()) {
    const owner=core.route(a,b,failed,+!cold.includes(b))
    ledger.routes[i]={owner,epoch:2}
    ledger.receive(i,1,a,0)
    if (owner<0) {out.missing.push(i); continue}
    if (owner!==a) out.rerouted.push({block:i,destination:donors[owner].id})
    ms+=core.cost(donors[owner].ms)
    ledger.receive(i,2,owner,0)
    ledger.receive(i,2,owner,0)
  }
  out.events=ledger.events
  if (out.missing.length) return {...out,reason:reason(false)}
  ledger.commit()
  return {...out,commits:ledger.commits,remote_ms:ms,verdict:ms<=budget?'GO':'NO-GO',reason:reason(ms>budget)}
}

async function main() {
  const [cmd,...args]=process.argv.slice(2)
  const text={type:'string'},list={...text,multiple:true}
  const options={json:{type:'boolean'},...({
    expert:{weights:list,prefix:text,input:text,'top-k':text,pipes:{type:'boolean'},fail:text,'timeout-ms':text},
    run:{donor:list,lost:text,unready:list,'target-mib':text,'block-mib':text,'budget-ms':text},
    ipc:{fail:text,'timeout-ms':text},serve:{host:text,port:text,moe:{type:'boolean'},paired:{type:'boolean'}}
  }[cmd]||{})}
  const {values:v}=parseArgs({args,options})
  let report
  if (cmd==='expert') {
    if (!v.pipes && (v.fail!==undefined || v['timeout-ms']!==undefined)) throw Error('Expert fault and timeout options require --pipes')
    const k=v['top-k']===undefined?undefined:number(v['top-k'],32)
    const fail=v.fail??'none'
    if (!['A','B','none'].includes(fail)) throw Error('Use A, B or none')
    const pipes=v.pipes?{fail,timeout:number(v['timeout-ms']??10000,120000)}:null
    report=await (await import('./expert.mjs')).expert(v.weights,v.prefix,v.input,k,pipes)
  } else if (cmd==='demo') {
    const cases=[simulate(defaults,'0'),simulate(defaults,'0',['1']),simulate(defaults.slice(0,6),'0')]
    const demo_passed=cases.map(c=>c.reason).join()==='complete,no_ready_replica,insufficient_capacity'
    report={demo_passed,cases}
  } else if (cmd==='ipc') {
    if (!['A','B','none'].includes(v.fail??'A')) throw Error('Use A, B or none')
    report=await ipc(v.fail??'A',number(v['timeout-ms']??3000,30000))
  } else if (cmd==='run') {
    report=simulate(v.donor??defaults,v.lost,v.unready,number(v['target-mib']??2048),number(v['block-mib']??256),number(v['budget-ms']??100))
  } else if (cmd==='serve') {
    return (await import('./station.mjs')).serve(v.host??'127.0.0.1',number(v.port??8844,65535),v.paired,v.moe)
  } else {
    console.log(`CAESAR MATRIX / Blood + WebAssembly
node matrix.mjs demo
node matrix.mjs expert --weights SHARD.safetensors [--weights ...] --prefix NAME --input VECTOR.json [--top-k K] [--pipes [--fail A|B|none] [--timeout-ms N]]
node matrix.mjs run [--donor ID:TOTAL:RESERVE:MS ...] [--lost ID] [--unready ID] [--target-mib N] [--block-mib N] [--budget-ms N]
node matrix.mjs ipc [--fail A|B|none] [--timeout-ms N]
node matrix.mjs serve [--host PRIVATE_IPV4] [--port N] [--paired | --moe]
Add --json for compact results.`)
    if (cmd && cmd!=='--help') process.exitCode=2
    return
  }
  console.log(JSON.stringify(report,null,v.json?0:2))
  process.exitCode=(report.demo_passed??(report.verdict==='GO'))?0:1
}
main().catch(e=>{console.error(e.message);process.exitCode=2})
