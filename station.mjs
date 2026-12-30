// Single-use batch invitations. Browsers never receive executable job payloads.
import {createServer} from 'node:http'
import {isIPv4} from 'node:net'
import {randomBytes} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {core,wasm} from './engine.mjs'
import {fixture} from './fixture.mjs'
import {layer} from './layer.mjs'

const id=()=>randomBytes(16).toString('hex')
const assets=new Map([['/matrix.wasm',['application/wasm',wasm]]])
for(const [path,type] of [['index.html','text/html'],['screen.js','text/javascript'],['layer.mjs','text/javascript'],['banks.mjs','text/javascript'],['screen.css','text/css']]) {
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
function projectionRound(n,peers) {
  const seed=randomBytes(2).readUInt16LE()
  const ptr=core.blood_alloc(words*4,16)>>>0
  const count=ptr && core.round_open(ptr,words,n,seed,+peers)
  if(!count) {
    if(ptr) core.blood_free(ptr,words*4)
    return null
  }
  const state=()=>new Int32Array(core.memory.buffer,ptr,words)
  const rows=Array.from({length:count},(_,i)=>6+8*i)
  const initial=state()
  const mode=initial[1]?'paired':'strict'
  return {
    mode,
    tasks(page) {
      const blocks=[]
      rows.forEach((k,i)=>{
        if(initial[k]===page || initial[k+1]===page) blocks.push([i,initial[k+2],initial[k+3]])
      })
      return blocks
    },
    valid:v=>Number.isInteger(v)&&Math.abs(v)<=43253760,
    submit:(page,i,v)=>core.round_submit(ptr,words,page,i,v),
    finish() {
      const commits=core.round_finish(ptr,words,scratch,262144)
      const data=state().slice()
      core.blood_free(ptr,words*4)
      const recovered=data[3]
      return {seed,remote:count-recovered,recovered,commits,mismatches:data[4],local_evaluations:data[5],
        result:rows.map(k=>data[k+6]),output:rows.filter((_,i)=>i%2).map(k=>data[k+7]),
        correct:mode==='strict'?commits===1:null}
    }
  }
}

const sample=fixture()
const model=layer(core,sample)
function expertRound(n) {
  const routes=model.routes()
  const bytes=4*(99+48+8), ptr=core.blood_alloc(bytes,16)>>>0
  if(!ptr) return null
  if(!core.layer_open(ptr,99,n)) {core.blood_free(ptr,bytes);return null}
  const jobs=new Int32Array(core.memory.buffer,ptr,99).slice()
  const frames=ptr+99*4,output=frames+48*4
  const frame=i=>new Float32Array(core.memory.buffer,frames+24*i,6)
  routes.forEach(({weight},i)=>frame(i).set([weight,0,0,0,0,0]))
  return {
    mode:'moe',
    tasks(page) {
      const blocks=[]
      routes.forEach(({token,id},i)=>{
        if(jobs[3+i*3]===page) blocks.push([i,token,id])
      })
      return blocks
    },
    valid:v=>Array.isArray(v)&&v.length===2&&v.every(x=>Number.isFinite(x)&&Number.isFinite(Math.fround(x))),
    submit(page,i,v) {
      if(core.dispatch_accept(ptr,99,i,page,1)) frame(i).set([1,...v],1)
    },
    finish() {
      try {
        routes.forEach(({token,id},i)=>frame(i).set(model.project(token,id),4))
        const recovered=core.layer_finish(ptr,99,frames,48,output,8)
        if(recovered<0) throw Error('Layer commit failed')
        const missing=routes.filter((_,i)=>!frame(i)[1]).length
        return {remote:8-recovered,recovered,missing,mismatches:recovered-missing,
          commits:1,correct:true,local_evaluations:8,routes,
          output:Array.from(new Float32Array(core.memory.buffer,output,8))}
      } finally {core.blood_free(ptr,bytes)}
    }
  }
}

function batch(seats,active,log,peers,moe) {
  const participants=seats.length
  const round=moe?expertRound(participants):projectionRound(participants,peers)
  if(!round) {for(const res of seats) reply(res,{},503);return}
  const started=performance.now(), run=id(), tickets=[]
  let finished=false
  function finish() {
    if(finished) return
    finished=true
    clearTimeout(deadline)
    const before=performance.now()
    let record
    try {
      const data=round.finish()
      record={run,participants,mode:round.mode,...data,reference_ms:performance.now()-before,elapsed_ms:performance.now()-started}
    } catch {record={run,participants,mode:round.mode,correct:false,commits:0}}
    for (const ticket of tickets) {
      active.delete(ticket.key)
      if(ticket.response) reply(ticket.response,record)
    }
    log(record)
  }
  const deadline=setTimeout(finish,3500)
  for(const [page,res] of seats.entries()) {
    const key=id(), blocks=round.tasks(page), ticket={key}
    tickets.push(ticket)
    active.set(key,(values,response)=>{
      if(ticket.response || !Array.isArray(values) || values.length!==blocks.length ||
         !values.every(round.valid)) return reply(response,{},409)
      ticket.response=response
      for (const [j,[block]] of blocks.entries()) round.submit(page,block,values[j])
      if(tickets.every(t=>t.response)) finish()
    })
    reply(res,{key,page,blocks,mode:round.mode})
  }
}

export function station(secret,log=console.log,peers=false,moe=false) {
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
    if(moe && req.method==='GET' && req.url==='/demo.safetensors') {
      res.writeHead(200,{'Content-Type':'application/octet-stream'});res.end(sample);return
    }
    if(req.method!=='POST' || req.headers.authorization!=='Bearer '+secret) return reply(res,{},403)
    if(req.url==='/mode') return reply(res,{moe})
    if(req.url==='/join') {
      if(queue.length>=8 || active.size) return reply(res,{},429)
      if(!queue.length) setTimeout(()=>{
        const seats=queue.filter(r=>!r.destroyed); queue=[]
        if(seats.length) batch(seats,active,log,peers,moe)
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

export function serve(host,port,peers=false,moe=false) {
  if(peers && moe) throw Error('Choose --moe or --paired, not both')
  if(!isIPv4(host) || !/^(127\.0\.0\.1$|10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(host)) throw Error('Use loopback or a specific private IPv4 address')
  const secret=id(), server=station(secret,r=>console.log(JSON.stringify(r)),peers,moe)
  server.on('error',err=>{console.error(err.message);process.exitCode=1})
  server.listen(port,host,()=>console.log(`Trusted network only. Keep this link private. Stop: Ctrl+C.\nhttp://${host}:${port}/#${secret}`))
}
