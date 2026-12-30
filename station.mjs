// Single-use batch invitations. Browsers never receive executable job payloads.
import {createServer} from 'node:http'
import {isIPv4} from 'node:net'
import {randomBytes} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {core,wasm} from './engine.mjs'

const id=()=>randomBytes(16).toString('hex')
const assets=new Map([['/matrix.wasm',['application/wasm',wasm]]])
for(const [path,type] of [['index.html','text/html'],['screen.js','text/javascript'],['banks.mjs','text/javascript'],['screen.css','text/css']]) {
  assets.set(path==='index.html'?'/':'/'+path,[type+'; charset=utf-8',readFileSync(new URL(path,import.meta.url))])
}
function reply(res,data,status=200) {
  res.writeHead(status,{'Content-Type':'application/json'})
  res.end(JSON.stringify(data))
}

// No awaits during finalization: concurrent stations can reuse the scratch
// buffer, but not the private per-round state. Recreate views after growth.
const words=262, scratch=core.blood_alloc(1048576,16)>>>0
if (!scratch) throw Error('Cannot reserve verification scratch')
function batch(seats,active,log,peers) {
  const n=seats.length, seed=randomBytes(2).readUInt16LE()
  const ptr=core.blood_alloc(words*4,16)>>>0
  const count=ptr && core.round_open(ptr,words,n,seed,+peers)
  if (!count) {
    if(ptr) core.blood_free(ptr,words*4)
    for (const seat of seats) reply(seat,{},503)
    return
  }
  const state=()=>new Int32Array(core.memory.buffer,ptr,words)
  const rows=Array.from({length:count},(_,i)=>6+8*i)
  const initial=state()
  const mode=initial[1]?'paired':'strict'
  const started=performance.now(), run=id(), tickets=[]
  let finished=false
  function finish() {
    if(finished) return
    finished=true
    clearTimeout(deadline)
    const before=performance.now()
    const commits=core.round_finish(ptr,words,scratch,262144)
    const reference_ms=performance.now()-before
    const data=state().slice()
    core.blood_free(ptr,words*4)
    const recovered=data[3]
    const record={run,seed,mode,reference_ms,participants:n,remote:count-recovered,
      recovered,commits,mismatches:data[4],local_evaluations:data[5],
      result:rows.map(k=>data[k+6]),output:rows.filter((_,i)=>i%2).map(k=>data[k+7]),
      elapsed_ms:performance.now()-started,correct:mode==='strict'?commits===1:null}
    log(record)
    for (const ticket of tickets) {
      active.delete(ticket.key)
      if(ticket.response) reply(ticket.response,record)
    }
  }
  const deadline=setTimeout(finish,3500)
  for(const [index,res] of seats.entries()) {
    const key=id(), blocks=[]
    rows.forEach((k,i)=>{
      if(initial[k]===index || initial[k+1]===index) blocks.push([i,initial[k+2],initial[k+3]])
    })
    const ticket={key}
    tickets.push(ticket)
    active.set(key,(values,response)=>{
      if(ticket.response || !Array.isArray(values) || values.length!==blocks.length ||
         !values.every(v=>Number.isInteger(v)&&Math.abs(v)<=43253760)) return reply(response,{},409)
      ticket.response=response
      for (const [j,[block]] of blocks.entries()) core.round_submit(ptr,words,index,block,values[j])
      if(tickets.every(t=>t.response)) finish()
    })
    reply(res,{key,page:index,blocks,mode})
  }
}

export function station(secret,log=console.log,peers=false) {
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
        if(seats.length) batch(seats,active,log,peers)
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

export function serve(host,port,peers=false) {
  if(!isIPv4(host) || !/^(127\.0\.0\.1$|10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(host)) throw Error('Use loopback or a specific private IPv4 address')
  const secret=id(), server=station(secret,r=>console.log(JSON.stringify(r)),peers)
  server.on('error',err=>{console.error(err.message);process.exitCode=1})
  server.listen(port,host,()=>console.log(`Trusted network only. Keep this link private. Stop: Ctrl+C.\nhttp://${host}:${port}/#${secret}`))
}
