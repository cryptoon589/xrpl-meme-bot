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
    await b.tick();assert.equal(calls,3);
    budget.extra=[];await b.tick();assert.equal(calls,4);
    assert.equal(s.rows().at(-1).action,'mark');
  }
}
async function run(){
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
