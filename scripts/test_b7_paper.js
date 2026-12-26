'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {B53Coverage}=require('../dist/research/b53Coverage');
const {ObservationBudget}=require('../dist/research/b5Observer');
const {B7Paper}=require('../dist/research/b7Paper');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'b7-'));
const issuer='rpYYe5GQWX7hEPkyMGuDnaCvYM74BxtBLL';
const rawCurrency='ABC',start=Date.UTC(2026,11,24);
const id='ABC:'+issuer+':2026-12-24:B:'+start;
function setup(){
  const dir=fs.mkdtempSync(path.join(root,'test-'));
  const file=path.join(dir,'data','b7-shadow','portfolio.jsonl');
  const cfg={now:()=>s.time,allowed:()=>s.ok,tagged:c=>c==='ABC'};
  const s={time:start,ok:true,dir,file,cfg,load:()=>new B7Paper(dir,cfg),
    rows:()=>fs.readFileSync(file,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse),
    q:(x=2000,t=100000)=>({source:'amm',observedAtMs:s.time,poolXRP:x,poolTokens:t,tradingFeeUnits:500})};
  return s;
}
async function retry(limit){
  const s=setup(),budget=new ObservationBudget(),b7=s.load();
  let calls=0,n=0;
  function flow(){
    b.flow({rawCurrency,issuer,side:'xrp_inflow',volumeXRP:20,txHash:String(++n).repeat(64)},s.time);
  }
  const b=new B53Coverage(s.dir,{...s.cfg,budget,b7,permit:()=>true,fetch:async()=>{
    if(++calls<=limit)flow();
    return {amount:'2000000000',amount2:{currency:rawCurrency,issuer,value:'100000'},trading_fee:500};
  }});
  b.candidate({rawCurrency,issuer,source:'burst_seen',signalAtMs:start,signalQuote:s.q()},true);
  s.time+=1000;flow();s.time+=1000;flow();s.time=start+30000;
  for(let i=0;i<4;i++){await Promise.all([b.tick(),b.tick()]);s.time+=2000;}
  assert.equal(calls,3);
  assert.equal(s.rows().length,limit===2?1:0);
  if(limit===2){
    assert.equal(s.rows()[0].position.cost,2);
    s.time+=180000;
    budget.extra=Array(24).fill(s.time);
    await b.tick();assert.equal(calls,4);
    assert.equal(budget.extra.length,24);
    assert.equal(budget.monitors.length,1);
    assert.equal(s.rows().at(-1).action,'mark');
  }
}
async function priority(){
  const s=setup();
  const budget=new ObservationBudget(),b7=s.load();
  let calls=0;
  const opts={...s.cfg,budget,b7,permit:()=>true,fetch:async()=>{
    calls++;
    return {amount:'2000000000',amount2:{currency:rawCurrency,issuer,value:'100000'},trading_fee:500};
  }};
  b7.enter(id,s.q());
  s.time+=180000;b7.sample(id,s.q(2300));
  s.time+=180000;b7.sample(id,s.q(2000));
  assert.equal(s.rows().at(-1).action,'trigger_trailing_exit');
  s.time+=2000;
  const b=new B53Coverage(s.dir,opts);
  budget.extra=Array(24).fill(s.time);
  budget.starts=Array(29).fill(s.time);
  await Promise.all([b.monitorFirst(),b.tick()]);
  assert.equal(calls,1);
  assert.equal(s.rows().at(-1).action,'trailing_exit');
  assert.equal(budget.starts.length,30);
  assert.equal(budget.extra.length,24);
  const recovered=new ObservationBudget();
  new B53Coverage(s.dir,{...opts,budget:recovered,b7:s.load()});
  assert.equal(recovered.starts.length,1);
  assert.equal(recovered.monitors.length,1);
  assert.equal(recovered.extra.length,0);
  assert.equal(recovered.ready(s.time,false,true),false);
  const next=id+'2';
  b7.enter(next,s.q());
  s.time+=211000;
  budget.starts=Array(37).fill(s.time);
  assert.equal(budget.ready(s.time,false),false);
  assert.equal(budget.ready(s.time,false,true),true);
  budget.starts=Array(60).fill(s.time);
  await b.tick();await b.tick();
  assert.equal(calls,1);
  const journal=fs.readFileSync(path.join(s.dir,'data/b53-observations/2026-12-24.jsonl'),'utf8');
  assert.equal(journal.split('monitor_overdue').length,2);
  assert(journal.includes('global_cap'));
  budget.starts.shift();
  budget.next=s.time+120000;
  await b.tick();assert.equal(calls,1);
  s.time+=120000;await b.tick();assert.equal(calls,2);
  assert.equal(budget.starts.length,60);
  s.time+=3600000;
  assert(budget.ready(s.time,true));
  assert.equal(budget.monitors.length,0);
  assert.equal(budget.starts.length,0);
  console.log('PASS B7.1 saturated experiments, trailing exit, restart, watchdog, spacing, backoff and global cap');
}
async function run(){
  await priority();
  await retry(2);await retry(3);
  const s=setup();
  let b=s.load();
  b.enter(id.replace(':B:',':D:'),s.q());b.enter(id.replace('ABC','DEF'),s.q());
  b.enter(id,s.q(899));assert.equal(s.rows().length,0);
  b.enter(id,s.q());b.enter(id,s.q());
  b.enter(id+'1',s.q());assert.equal(s.rows().at(-1).action,'occupied');
  const step=(delay,x,t)=>{s.time+=delay;b.sample(id,x?s.q(x,t):null);return s.rows().at(-1);};
  assert.equal(step(180000,2500).action,'trigger_half');
  assert.equal(step(2000,0).action,'missing');
  assert.equal(step(180000,2600).position.left,.5);
  b=s.load();
  assert.equal(step(180000,2300).action,'trigger_trailing_exit');
  const done=step(2000,2250);
  assert.equal(done.position,null);
  assert(Math.abs(done.cashXRP-92.35854-done.profitXRP)<1e-10);
  b=s.load();b.enter(id,s.q());assert.equal(s.rows().length,7);
  fs.appendFileSync(s.file,'{');assert.throws(s.load);
  for(const [x,action] of [[1600,'reserve_drop'],[1780,'loss_limit']]){
    const r=setup(),p=r.load();p.enter(id,r.q());r.time+=180000;p.sample(id,r.q(x));
    assert.equal(r.rows().at(-1).action,'trigger_'+action);
    r.time+=2000;p.sample(id,r.q(x));assert.equal(r.rows().at(-1).action,action);
  }
  const a=setup(),p=a.load();p.enter(id,a.q(10000));a.time+=14400000;
  p.sample(id,null);assert.equal(a.rows().at(-1).position.cost,5);
  a.time+=180000;p.sample(id,a.q());assert.equal(a.rows().at(-1).action,'scheduled_240');
  a.ok=false;p.enter(id+'2',a.q());assert.equal(a.rows().length,3);
  assert.throws(a.load);
  console.log('PASS B7 bounded retries, budget, isolated single position, stress, delayed exits, restart, gaps and freeze');
}
run().finally(()=>fs.rmSync(root,{recursive:true,force:true})).catch(e=>{console.error(e);process.exitCode=1;});
