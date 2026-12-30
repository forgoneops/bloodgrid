// Safari host: draw the actual four-lane layout and invoke Blood locally.
import {banks} from './banks.mjs';
const el=id=>document.getElementById(id);
const secret=location.hash.slice(1);
const start=el('start');
let core, cache;
for(let lane=0;lane<4;lane++) for(let i=0;i<18;i++) {
  const path=document.createElementNS('http://www.w3.org/2000/svg','path');
  const y=43+lane*56+i*1.14, end=43+(3-lane)*56+i*1.14;
  path.setAttribute('class','thread');
  path.setAttribute('d',`M18 ${y} C116 ${y-68+i*4} 204 ${end+68-i*4} 302 ${end}`);
  path.setAttribute('opacity',String(.32+.66*i/17));
  el('loom').appendChild(path);
}
async function post(path,data) {
  const ctrl=new AbortController();
  const timer=setTimeout(()=>ctrl.abort(),7000);
  try {
    const r=await fetch(path,{method:'POST',headers:{Authorization:'Bearer '+secret},
      body:JSON.stringify(data),signal:ctrl.signal});
    if(!r.ok) throw Error(r.status===429?'Another group is running. Try again shortly.':
      r.status===403?'Open the latest private link from the station.':'Session expired. Start another round.');
    return await r.json();
  } finally {clearTimeout(timer)}
}
start.onclick=async()=>{
  start.disabled=true;
  document.body.dataset.mode='busy';
  start.textContent='Working…';
  el('title').textContent='Joining the group';
  el('tag').textContent='LOCAL SESSION';
  el('hint').textContent='Other devices can join now. Keep this screen visible.';
  el('status').textContent='Waiting for the station to assign four blocks.';
  el('details').hidden=true;
  for(const key of ['devices','blocks','time']) el(key).textContent='—';
  try {
    const job=await post('/join',{});
    if(document.hidden) throw Error('Paused. Keep this screen visible and try again.');
    const t=performance.now();
    if(job.mode==='strict') cache.prepare(job.page);
    const values=job.blocks.map(row=>cache.evaluate(row[1],row[2]));
    const result=await post('/result',{key:job.key,values});
    const paired=result.mode==='paired';
    if((!paired && !result.correct) || result.commits!==1) throw Error('Result did not match the station.');
    el('time').textContent=Math.round(performance.now()-t)+' ms';
    el('devices').textContent=result.participants;
    el('blocks').textContent=result.remote+' / '+result.result.length;
    el('title').textContent=paired?'Round complete.':'Results match.';
    el('tag').textContent=paired?'PAIRED':'VERIFIED';
    el('hint').textContent=result.recovered?`The station recovered ${result.recovered} blocks. The group finished together.`:'The station checked every block and accepted one result for this round.';
    if(paired) el('hint').textContent=`${result.remote} pairs agreed. The station recalculated ${result.recovered} blocks. Matching pairs were not independently checked.`;
    el('values').textContent='4 MiB of local coefficients. This page: '+values.join(', ')+'. Mixed output: '+result.output.join(', ')+'.';
    el('details').hidden=false;
    el('status').textContent='Finished. You can close this page.';
    document.body.dataset.mode='done';
  } catch(e) {
    document.body.dataset.mode='error';
    el('title').textContent='Round interrupted.';
    el('hint').textContent='Check your connection to the station.';
    el('status').textContent=e.message;
  } finally {start.disabled=false;start.textContent='Run again'}
};
(async()=>{
  try {
    if(!/^[a-f0-9]{32}$/.test(secret)) throw Error('Open the full private link printed by the station.');
    const bytes=await (await fetch('/matrix.wasm')).arrayBuffer();
    core=(await WebAssembly.instantiate(bytes,{})).instance.exports;
    core.__wasm_call_ctors();
    cache=banks(core);
    if(core.project(0,7,0,256)!==-830) throw Error('This browser failed its calculation check.');
    start.disabled=false;start.textContent='Join this round';
    el('status').textContent='Uses 4 MiB for experts. Tap together to join.';
  } catch(e) {start.textContent='Not connected';el('status').textContent=e.message}
})();
