// Safari host: draw the actual four-lane layout and invoke Blood locally.
import {banks} from './banks.mjs';
const el=id=>document.getElementById(id);
const secret=location.hash.slice(1);
const start=el('start');
let core, cache, model, shards;
function dropShard() {
  if(shards) {shards.clear();model=null}
}
const leave=el('leave');
let active=null, latest=null;
function phase(mode,label) {
  document.body.dataset.mode=mode;
  el('linkState').textContent=label;
}
function leaveRound(reason) {
  dropShard();
  if(!active || active.reason) return;
  active.reason=reason;
  if(active.request) active.request.abort();
  // The station still enforces deadlines if Safari suspends before delivery.
  if(active.key) {
    const round=active;
    fetch('/leave',{method:'POST',keepalive:true,headers:{Authorization:'Bearer '+secret},
      body:JSON.stringify({key:round.key})}).then(response=>{
      round.released=response.ok;
      if(response.ok && !active && latest===round)
        el('status').textContent='Station notified. You can join the next round.';
    }).catch(()=>{});
  }
}
leave.onclick=()=>leaveRound('left');
window.addEventListener('pagehide',()=>leaveRound('hidden'));
document.addEventListener('visibilitychange',()=>{if(document.hidden) leaveRound('hidden')});
function checkRound() {
  if(active && active.reason) throw Error('Participation stopped.');
}

function routing(routes) {
  const palette=[...new Set(routes.map(r=>r.id))].sort((a,b)=>a-b);
  const chart=el('routes');
  chart.textContent='';
  for(let i=0;i<4;i++) {
    const pair=routes.filter(r=>r.token===i);
    const row=document.createElement('div');
    const label=document.createElement('span');
    label.textContent='Input '+(i+1);
    row.appendChild(label);
    const bar=document.createElementNS('http://www.w3.org/2000/svg','svg');
    bar.setAttribute('viewBox','0 0 200 30');
    bar.setAttribute('aria-hidden','true');
    let x=0;
    pair.forEach(({id,weight})=>{
      const rect=document.createElementNS(bar.namespaceURI,'rect');
      const w=(200-2*(pair.length-1))*weight;
      for(const [key,value] of Object.entries({x,width:w,height:30,rx:6,fill:['#ff967b','#91dec7','#cdb7fb','#facf82'][palette.indexOf(id)%4]})) rect.setAttribute(key,value);
      bar.appendChild(rect);
      const text=document.createElementNS(bar.namespaceURI,'text');
      text.setAttribute('x',x+w/2);text.setAttribute('y',19);text.setAttribute('text-anchor','middle');
      text.textContent=w>=32?'E'+id:'';
      bar.appendChild(text);
      x+=w+2;
      const desc=document.createElement('span');
      desc.className='sr';
      desc.textContent=`Expert ${id}: ${Math.round(100*weight)} percent. `;
      row.appendChild(desc);
    });
    row.appendChild(bar);
    chart.appendChild(row);
  }
  chart.hidden=false;
}
for(let lane=0;lane<4;lane++) for(let i=0;i<18;i++) {
  const path=document.createElementNS('http://www.w3.org/2000/svg','path');
  const y=43+lane*56+i*1.14, end=43+(3-lane)*56+i*1.14;
  path.setAttribute('class','thread');
  path.setAttribute('d',`M18 ${y} C116 ${y-68+i*4} 204 ${end+68-i*4} 302 ${end}`);
  path.setAttribute('opacity',String(.32+.66*i/17));
  el('loom').appendChild(path);
}
async function post(path,data) {
  checkRound();
  const ctrl=new AbortController();
  if(active) active.request=ctrl;
  const timer=setTimeout(()=>ctrl.abort(),7000);
  try {
    const r=await fetch(path,{method:'POST',headers:{Authorization:'Bearer '+secret},
      body:JSON.stringify(data),signal:ctrl.signal});
    if(!r.ok) throw Error(r.status===429?'Another group is running. Try again shortly.':
      r.status===403?'Open the latest private link from the station.':'Session expired. Start another round.');
    const payload=path==='/shard'?new Uint8Array(await r.arrayBuffer()):await r.json();
    checkRound();
    if(active && textRun && path==='/join') active.key=payload.key;
    if(active && path==='/join' && payload.waiting) phase('busy','Waiting');
    return payload;
  } finally {
    clearTimeout(timer);
    if(active && active.request===ctrl) active.request=null;
  }
}
let textRun, prefix, textPages, denseMode;
async function generateText() {
  const t=performance.now();
  el('title').textContent='Writing together.';
  el('tag').textContent=denseMode?(denseMode.stories?'STORIES260K · VERIFIED MODEL':'DENSE · LOCAL'):'CHARACTER MODEL · TOP 2';
  el('devices').textContent=textPages>1?'Joining':'1';
  el('status').textContent=textPages>1?`Start all ${textPages} pages within 30 seconds.`:'Keep this page visible while it computes.';
  const result=await textRun(core,post,job=>{
    checkRound();
    if(el('linkState').textContent!=='Computing') phase('busy','Computing');
    el('devices').textContent=textPages;
    el('status').textContent=denseMode?`Computing layer ${job.layer+1} of ${denseMode.layers}`:`Page ${job.owner+1} of ${textPages} · Computing expert ${job.ids.join(' + ')}`;
    el('hint').textContent=prefix+job.completion+'▏';
    el('blocks').textContent=denseMode?job.serial:2*job.position;
  });
  el('devices').textContent=textPages;
  el('title').textContent=result.stop==='limit'?'Character limit reached.':'Text ready.';
  el('hint').textContent=prefix+result.completion;
  el('time').textContent=Math.round(performance.now()-t)+' ms';
  if(denseMode) {
    const total=result.checks+result.unchecked;
    el('devices').textContent=textPages-result.takeovers;
    el('tag').textContent=result.unchecked?'DENSE · SAMPLED':'DENSE · FULL VERIFICATION';
    el('title').textContent=result.stop==='limit'?'Token limit reached.':'Text ready.';
    el('blocks').textContent=`${total-result.recovered} / ${total}`;
    el('values').textContent=`This page: ${result.localSlot.loads} loads, ${result.localSlot.evictions} evictions, ${result.localSlot.weightBytes} weight bytes, ${result.localSlot.hits} reuses. Station: ${result.resident_bytes} resident weight bytes, ${result.verification_bytes} verification bytes read, ${result.shard_bytes} layer bytes served.`;
    el('details').hidden=false;
    el('status').textContent=`Station checked ${result.checks} of ${total} layer results and replaced ${result.recovered}.${result.takeovers?` Page handoffs: ${result.takeovers}.`: ''}`;
    document.body.dataset.mode='done';
    return;
  }
  el('blocks').textContent=result.remote+' / '+(result.remote+result.recovered);
  el('values').textContent=`${result.cache_positions} positions. Expert calls: ${result.expert_calls.join(', ')}. This page: ${result.localSlot.weightBytes/1024} KiB of weights, ${result.localSlot.loads} loads, ${result.localSlot.hits} reuses.`;
  el('details').hidden=false;
  el('devices').textContent=textPages-result.takeovers;
  const total=result.checks+result.unchecked;
  el('tag').textContent=result.sampled?'TRUSTED · SAMPLED':'FULL VERIFICATION';
  el('status').textContent=`Station checked ${result.checks} of ${total} projections and replaced ${result.recovered}.`+
    (result.takeovers?` Page handoffs: ${result.takeovers}.`:'')+
    (result.escalated?' Switched to full checks.':'')+
    (result.unchecked?` ${result.unchecked} remain unchecked.`:'');
  document.body.dataset.mode='done';
}
start.onclick=async()=>{
  if(active || document.hidden) return;
  active={reason:null,request:null,key:null};
  latest=active;
  start.disabled=true;
  start.hidden=true;
  leave.hidden=false;
  leave.focus({preventScroll:true});
  phase('busy','Joining');
  start.textContent='Working…';
  el('title').textContent='Joining the group';
  el('tag').textContent='LOCAL SESSION';
  el('hint').textContent='Other devices can join now. Keep this screen visible.';
  el('routes').hidden=true;
  el('status').textContent='Waiting for the station to assign work.';
  el('details').hidden=true;
  for(const key of ['devices','blocks','time']) el(key).textContent='—';
  try {
    if(textRun) {await generateText();return}
    const job=await post('/join',{});
    phase('busy','Computing');
    if(document.hidden) throw Error('Paused. Keep this screen visible and try again.');
    const t=performance.now();
    let reused=false;
    if(shards) {
      el('status').textContent='Preparing your assigned experts…';
      ({model,reused}=await shards.acquire(job));
      if(document.hidden) throw Error('Paused. Join again.');
    }
    if(job.mode==='strict') cache.prepare(job.page);
    const values=job.blocks.map(([,a,b])=>model?model.project(a,b):cache.evaluate(a,b));
    let result=await post('/result',{key:job.key,values});
    const deadline=performance.now()+6000;
    while(result.pending) {
      if(document.hidden || performance.now()>=deadline) throw Error('Round expired. Keep this page visible and try again.');
      el('status').textContent='Your work arrived. Waiting for the other pages.';
      await new Promise(resolve=>setTimeout(resolve,150));
      result=await post('/status',{key:job.key});
    }
    const paired=result.mode==='paired';
    if((!paired && !result.correct) || result.commits!==1) throw Error('Result did not match the station.');
    el('time').textContent=Math.round(performance.now()-t)+' ms';
    el('devices').textContent=result.participants;
    el('blocks').textContent=result.remote+' / '+(result.remote+result.recovered);
    el('title').textContent=paired?'Round complete.':'Results match.';
    el('tag').textContent=paired?'PAIRED':'VERIFIED';
    el('hint').textContent=result.recovered?`The station recovered ${result.recovered} blocks. The group finished together.`:'The station checked every block and accepted one result for this round.';
    if(paired) el('hint').textContent=`${result.remote} pairs agreed. The station recalculated ${result.recovered} blocks. Matching pairs were not independently checked.`;
    el('values').textContent='4 MiB of local coefficients. This page: '+values.join(', ')+'. Mixed output: '+result.output.join(', ')+'.';
    if(shards && !model) throw Error('Page paused. Join again.');
    if(model) {
      const top=result.top_k||2;
      el('tag').textContent=`SWIGLU · TOP ${top}`;
      el('title').textContent=result.recovered?'Round recovered.':'Layer verified.';
      el('hint').textContent=`This page ran ${values.length} of ${result.routes.length} projections. The station replaced ${result.recovered}.`;
      const resident=shards?`${reused?'Reused':'Loaded'} experts: ${model.ids.map(id=>'E'+id).join(', ')} (${model.weightBytes} B). `:'';
      el('values').textContent=resident+'Weighted output: '+result.output.map(n=>n.toFixed(5)).join(', ')+'.';
      routing(result.routes);
    }
    el('details').hidden=false;
    el('status').textContent=shards?(reused?'Reused local weights. No download needed.':'Experts ready for another round.'):'Finished. You can close this page.';
    document.body.dataset.mode='done';
  } catch(e) {
    dropShard();
    if(active.reason) {
      phase('left','Inactive');
      el('tag').textContent='FOREGROUND ONLY';
      el('title').textContent=active.reason==='hidden'?'Page hidden.':'You left the round.';
      el('hint').textContent='This page stopped sending work. Other pages may finish without it.';
      el('status').textContent=active.released?'Station notified. You can join the next round.':textRun?'Allow 7 seconds for an active job to expire, or 30 seconds if still joining.':'Join a new round when the station is ready.';
    } else {
      phase('error','Interrupted');
      el('title').textContent='Round interrupted.';
      el('hint').textContent='Check your connection to the station.';
      el('status').textContent=e.message;
    }
  } finally {
    if(document.body.dataset.mode==='done') phase('done','Complete');
    active=null;
    const restore=document.activeElement===leave;
    leave.hidden=true;
    start.hidden=false;
    start.disabled=false;
    start.textContent=document.body.dataset.mode==='done'?'Run again':'Try again';
    if(restore) start.focus({preventScroll:true});
  }
};
(async()=>{
  try {
    if(!/^[a-f0-9]{32}$/.test(secret)) throw Error('Open the full private link printed by the station.');
    if(!window.WebAssembly || !window.fetch || !window.AbortController)
      throw Error('This page needs WebAssembly, Fetch and AbortController. Try an updated browser.');
    phase('busy','Checking');
    el('status').textContent='Checking this browser before joining…';
    const ctrl=new AbortController();
    const timer=setTimeout(()=>ctrl.abort(),7000);
    let bytes;
    try {
      const response=await fetch('/matrix.wasm',{signal:ctrl.signal});
      if(!response.ok) throw Error();
      bytes=await response.arrayBuffer();
    } catch {
      throw Error('Could not load the module. Check Wi-Fi and reopen the station link.');
    } finally {clearTimeout(timer)}
    try {
      core=(await WebAssembly.instantiate(bytes,{})).instance.exports;
      core.__wasm_call_ctors();
      if(core.project(0,7,0,256)!==-830) throw Error();
    } catch {
      throw Error('The Blood module failed its calculation check. Reload or try a newer browser.');
    }
    const mode=await post('/mode',{});
    if(mode.dense) {
      denseMode=mode;
      textRun=(await import('./layer.mjs')).decodeDense;
      prefix=mode.prompt;
      textPages=mode.pages;
      el('tag').textContent=mode.stories?'STORIES260K · VERIFIED MODEL':mode.sampled?'DENSE · TRUSTED PAGES ONLY':'DENSE · LOCAL';
      el('title').textContent='Complete the prompt.';
      el('hint').style.overflowWrap='anywhere';
      el('hint').textContent=prefix || 'Start from the beginning-of-sequence token.';
      const budget=mode.budget
      const memory=budget?` Up to ${Math.ceil(Math.max(...budget.page_bytes)/1024)} KiB per page for weights and workspace.${budget.transfer_upper_bytes>budget.cold_bytes?' Some layers will reload.':''}`:''
      el('status').textContent=`${mode.layers} layers on ${mode.pages} foreground pages.${memory} Start all pages within 30 seconds.${mode.sampled?' Some results are unchecked and may change the output.':''}`;
      start.textContent=`Generate up to ${mode.steps} tokens`;
      start.disabled=false;
      return;
    }
    if(mode.text) {
      textRun=(await import('./layer.mjs')).decodeText;
      prefix=mode.prompt;
      el('hint').style.overflowWrap='anywhere';
      el('hint').style.whiteSpace='pre-wrap';
      textPages=mode.pages;
      el('tag').textContent='CHARACTER MODEL · TOP 2';
      el('title').textContent='Finish the line.';
      el('hint').textContent=textPages>1?`“${prefix}…” Open this link on ${textPages} screens. Each keeps its own experts.`:`“${prefix}…” This page computes two experts per character. The station chooses the next character.`;
      el('status').textContent=mode.file?'Local checkpoint. Only assigned expert weights are sent.':'A tiny model fitted on six example lines. Keep this page visible.';
      if(mode.sampled) {
        el('tag').textContent='TRUSTED · SAMPLED';
        el('status').textContent='Only some results are checked. Use trusted pages only. Errors may change the text.';
      }
      start.textContent=`Generate up to ${mode.steps} ${mode.steps===1?'character':'characters'}`;
      start.disabled=false;
      return;
    }
    if(mode.moe) {
      const {layer,residentShard}=await import('./layer.mjs');
      if(mode.sharded) shards=residentShard(core,key=>post('/shard',{key}));
      else {
        const response=await fetch('/demo.safetensors');
        if(!response.ok) throw Error('Could not load the public example.');
        model=layer(core,new Uint8Array(await response.arrayBuffer()));
      }
      el('tag').textContent=mode.fileBacked?'SAFETENSORS · LOCAL FILE':'SAFETENSORS · DEMO';
      el('title').textContent='Run one layer.';
      el('hint').textContent=`Four inputs. ${mode.experts||4} experts. ${mode.top_k||2} selected per input.`;
    } else cache=banks(core);
    start.disabled=false;start.textContent='Join this round';
    el('status').textContent=mode.fileBacked?'This station shares selected weights from a local file.':mode.moe?'Public test weights only. No local files are shared.':'Uses 4 MiB for experts. Tap together to join.';
  } catch(e) {
    phase('error','Not ready');
    el('title').textContent='Could not start.';
    el('hint').textContent='This page has not joined a round.';
    el('status').textContent=e.name==='AbortError'||e.name==='TypeError'?'Check the station and Wi-Fi, then retry.':e.message;
    start.textContent='Retry connection';
    start.onclick=()=>location.reload();
    start.disabled=false;
    return;
  }
  finally {if(!start.disabled && document.body.dataset.mode!=='error') phase('ready','Ready')}
})();

// Scythed WebGL2 Ambient Shader: 35mm obsidian film-grain + pointer-reactive crimson halo (pauses when hidden / reduced-motion safe)
(function initScythedShader() {
  const cv = document.getElementById('neo-bg');
  if (!cv) return;
  const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const gl = cv.getContext('webgl2', { alpha: true, antialias: false, depth: false, powerPreference: 'low-power' });
  if (!gl) return;
  const vsSrc = '#version 300 es\nin vec2 a_pos;void main(){gl_Position=vec4(a_pos,0.0,1.0);}';
  const fsSrc = '#version 300 es\nprecision mediump float;uniform vec2 u_res;uniform vec2 u_mouse;uniform float u_time;out vec4 o;float h(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453123);}float n(vec2 p){vec2 i=floor(p),f=fract(p),u=f*f*(3.0-2.0*f);return mix(mix(h(i),h(i+vec2(1.0,0.0)),u.x),mix(h(i+vec2(0.0,1.0)),h(i+vec2(1.0,1.0)),u.x),u.y);}void main(){vec2 uv=gl_FragCoord.xy/u_res;float asp=u_res.x/max(u_res.y,1.0);vec2 d=(uv-u_mouse)*vec2(asp,1.0);float halo=exp(-dot(d,d)*6.5)*0.11;float sm=n(uv*vec2(3.2,2.4)+vec2(u_time*0.04,-u_time*0.025))*0.045;float gr=(h(gl_FragCoord.xy+fract(u_time)*19.0)-0.5)*0.036;float sc=sin(gl_FragCoord.y*1.5708)*0.012;vec3 base=vec3(0.035,0.035,0.037)+vec3(sm*0.9,sm*0.2,sm*0.28);vec3 cr=vec3(0.863,0.122,0.227)*(halo+sm*0.55);o=vec4(clamp(base+cr+gr-sc,0.0,1.0),1.0);}';
  function sh(t, s) { const x = gl.createShader(t); gl.shaderSource(x, s); gl.compileShader(x); return gl.getShaderParameter(x, gl.COMPILE_STATUS) ? x : null; }
  const vs = sh(gl.VERTEX_SHADER, vsSrc), fs = sh(gl.FRAGMENT_SHADER, fsSrc);
  if (!vs || !fs) return;
  const pr = gl.createProgram(); gl.attachShader(pr, vs); gl.attachShader(pr, fs); gl.linkProgram(pr);
  if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) return;
  const bf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, bf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 1,-1, -1,1, 1,1]), gl.STATIC_DRAW);
  const lc = gl.getAttribLocation(pr, 'a_pos'); gl.enableVertexAttribArray(lc); gl.vertexAttribPointer(lc, 2, gl.FLOAT, false, 0, 0);
  gl.useProgram(pr);
  const uR = gl.getUniformLocation(pr, 'u_res'), uM = gl.getUniformLocation(pr, 'u_mouse'), uT = gl.getUniformLocation(pr, 'u_time');
  let tx = 0.84, ty = 0.9, mx = tx, my = ty, raf = 0;
  function rz() {
    const d = Math.min(window.devicePixelRatio || 1, 1.5);
    cv.width = Math.max(1, Math.floor(window.innerWidth * d));
    cv.height = Math.max(1, Math.floor(window.innerHeight * d));
    gl.viewport(0, 0, cv.width, cv.height);
  }
  window.addEventListener('resize', rz, { passive: true });
  window.addEventListener('pointermove', e => { tx = e.clientX / Math.max(window.innerWidth, 1); ty = 1 - e.clientY / Math.max(window.innerHeight, 1); }, { passive: true });
  rz();
  function fr(ts) {
    if (document.hidden) { raf = 0; return; }
    mx += (tx - mx) * 0.06; my += (ty - my) * 0.06;
    gl.uniform2f(uR, cv.width, cv.height); gl.uniform2f(uM, mx, my); gl.uniform1f(uT, ts * 0.001);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    if (!reduced) raf = requestAnimationFrame(fr);
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden && !reduced && !raf) raf = requestAnimationFrame(fr); });
  raf = requestAnimationFrame(fr);
})();
