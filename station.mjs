// Single-use batch invitations. Browsers never receive executable job payloads.
import {banks} from './banks.mjs'
import {createServer} from 'node:http'
import {isIPv4} from 'node:net'
import {randomBytes} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {allocate,Ledger,core,wasm} from './engine.mjs'

const id=()=>randomBytes(16).toString('hex')
const assets=new Map([['/matrix.wasm',['application/wasm',wasm]]])
for(const [path,type] of [['index.html','text/html'],['screen.js','text/javascript'],['banks.mjs','text/javascript'],['screen.css','text/css']]) {
  assets.set(path==='index.html'?'/':'/'+path,[type+'; charset=utf-8',readFileSync(new URL(path,import.meta.url))])
}
function reply(res,data,status=200) {
  res.writeHead(status,{'Content-Type':'application/json'})
  res.end(JSON.stringify(data))
}

// Collect up to eight foreground volunteers. Each has a distinct ticket.
// The station can regenerate every block from its public bank index.
const scratch=banks(core,true)
function batch(seats,active,log) {
  const n=seats.length, count=n*4
  const plan=allocate(['station:'+ (count+1)+':1:0',...seats.map((_,i)=>`p${i}:5:1:0`)],count,1)
  const seed=randomBytes(2).readUInt16LE()
  const jobs=plan.pairs.map((pair,i)=>{
    const page=pair.find(x=>x!==0)-1
    const x=core.block_input(seed,i)
    return [i,core.bank_id(page,x,i),x]
  })
  const before=performance.now()
  const expected=jobs.map(([,expert,x])=>scratch.evaluate(expert,x))
  const reference_ms=performance.now()-before
  const ledger=new Ledger(plan,expected)
  const started=performance.now(), run=id(), tickets=[]
  let finished=false
  function finish() {
    if(finished) return
    finished=true
    clearTimeout(deadline)
    let recovered=0
    for(let i=0;i<count;i++) if(!ledger.values.has(i)) {
      ledger.move(i,ledger.routes[i].owner)
      ledger.receive(i,2,0,expected[i])
      recovered++
    }
    const result=ledger.commit()
    const output=[]
    for(let i=0;i<count;i+=2) output.push(core.mix(result[i],result[i+1]))
    const record={run,seed,reference_ms,participants:n,remote:count-recovered,recovered,commits:ledger.commits,
      result,output,elapsed_ms:performance.now()-started,correct:result.every((x,i)=>x===expected[i])}
    log(record)
    for (const ticket of tickets) {
      active.delete(ticket.key)
      if(ticket.response) reply(ticket.response,record)
    }
  }
  const deadline=setTimeout(finish,3500)
  for(const [index,res] of seats.entries()) {
    const key=id(), blocks=[]
    for (const [i,pair] of plan.pairs.entries()) {
      const owner=pair.find(x=>x!==0)
      if(owner===index+1) {
        ledger.routes[i]={owner,backup:0,epoch:1}
        blocks.push(jobs[i])
      }
    }
    const ticket={key}
    tickets.push(ticket)
    active.set(key,(values,response)=>{
      if(ticket.response || !Array.isArray(values) || values.length!==blocks.length ||
         !values.every(v=>Number.isInteger(v)&&Math.abs(v)<=43253760)) return reply(response,{},409)
      ticket.response=response
      for (const [j,[block]] of blocks.entries()) ledger.receive(block,1,index+1,values[j])
      if(tickets.every(t=>t.response)) finish()
    })
    reply(res,{key,page:index,blocks})
  }
}

export function station(secret,log=console.log) {
  const active=new Map()
  let queue=[]
  const server=createServer(async (req,res)=>{
    res.setHeader('Cache-Control','no-store')
    res.setHeader('Referrer-Policy','no-referrer')
    res.setHeader('X-Content-Type-Options','nosniff')
    res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self' 'wasm-unsafe-eval' 'unsafe-eval'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'")
    if(req.method==='GET' && assets.has(req.url)) {
      const [type,data]=assets.get(req.url)
      res.writeHead(200,{'Content-Type':type});res.end(data);return
    }
    if(req.method!=='POST' || req.headers.authorization!=='Bearer '+secret) return reply(res,{},403)
    if(req.url==='/join') {
      if(queue.length>=8 || active.size) return reply(res,{},429)
      if(!queue.length) setTimeout(()=>{
        const seats=queue.filter(r=>!r.destroyed); queue=[]
        if(seats.length) batch(seats,active,log)
      },1500)
      queue.push(res);return
    }
    try {
      let body=''
      for await (const chunk of req) {
        if(body.length+chunk.length>1024) return reply(res,{},413)
        body+=chunk
      }
      const {key,values}=JSON.parse(body)
      if(req.url!=='/result' || !active.has(key)) return reply(res,{},409)
      active.get(key)(values,res)
    } catch { reply(res,{},400) }
  })
  server.requestTimeout=8000
  server.maxConnections=32
  return server
}

export function serve(host,port) {
  if(!isIPv4(host) || !/^(127\.0\.0\.1$|10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(host)) throw Error('Use loopback or a specific private IPv4 address')
  const secret=id(), server=station(secret,r=>console.log(JSON.stringify(r)))
  server.on('error',err=>{console.error(err.message);process.exitCode=1})
  server.listen(port,host,()=>console.log(`Trusted network only. Keep this link private. Stop: Ctrl+C.\nhttp://${host}:${port}/#${secret}`))
}
