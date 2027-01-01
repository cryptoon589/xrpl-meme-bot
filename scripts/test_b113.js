'use strict';
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const {B111Shadow}=require('../dist/research/b111Shadow');
const {B113Exits}=require('../dist/research/b113Exits');
const {B8Momentum}=require('../dist/research/b8Momentum');
const {B5Observer,ObservationBudget}=require('../dist/research/b5Observer');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'b113-'));
const issuer='rpYYe5GQWX7hEPkyMGuDnaCvYM74BxtBLL',amm='rPeUGJhb6DrrTSRA8WPnae8fv4x3P6G7HS';
const M=60000,key='ABC:'+issuer;
let t=1000*M;
const quote=(price=1)=>({source:'amm',ammAccount:amm,observedAtMs:t,poolXRP:300,poolTokens:300/price,tradingFeeUnits:500});
async function run(){
  const entry={price:1,tokens:.3,size:.3,due:t+30*M};
  const e=new B113Exits(entry);
  e.sample(1.11,t);assert.equal(e.orders(t+4999).length,0);
  const jobs=e.orders(t+5000);
  assert.deepEqual(jobs.map(j=>j.name),['tp10','hybrid']);
  e.settle(jobs,t+5000,t+5001,quote(1.03));
  assert.equal(e.orders(t+10001).length,2);
  assert.throws(()=>e.settle(jobs,t+6000,t+6001,quote()));
  const result=e.result(t+10*M);
  assert.equal(result.variants.runner.net,-.303);
  assert.ok(result.variants.hybrid.net>-.303&&result.variants.hybrid.net<0);
  const stale=new B113Exits(entry);stale.sample(1.2,t);
  assert.equal(stale.orders(t+M,true).length,3);
  stale.settle(stale.orders(t+M,true),t+M,t+M);
  assert.equal(stale.result(entry.due,quote(2)).variants.tp10.missing,'deadline');
  fs.mkdirSync(path.join(root,'data'));
  const calls=[];
  const opts={allowed:()=>true,now:()=>t,permit:()=>true,adaptive:true,
    quote:async(c,i,a,task)=>{calls.push(task);return quote(task==='adaptive'?1.18:1);}};
  let sim=new B111Shadow(root,opts);
  for(let m=1000;m<=1061;m++){
    for(let j=0;j<3;j++){t+=20000;sim.observe({validated:true});}
    sim.minute(m,[{key,minute:m,at:t-1,price:m<1060?.8:m===1060?.9:1,xrp:m===1061?300:280,volume:30,swaps:6}]);
  }
  await sim.tick();assert.deepEqual(calls,['entry']);
  t+=1000;sim.swap(key,issuer,1.4,t);sim.swap('DEF:'+issuer,amm,1.4,t);
  t+=6000;await sim.tick();assert.equal(calls.length,1);
  sim.swap(key,amm,1.16,t);
  t+=4999;await sim.tick();assert.equal(calls.length,1);
  sim=new B111Shadow(root,opts);
  t++;await sim.tick();assert.deepEqual(calls,['entry','adaptive']);
  t+=100;sim.swap(key,amm,1.08,t);
  t+=5000;await sim.tick();assert.equal(calls.length,3);
  t=1092*M;await sim.tick();
  const rows=fs.readFileSync(path.join(root,'data/b111-shadow/events.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  const last=rows.at(-1);
  assert.equal(last.type,'close');assert.ok(last.net<0);
  assert.deepEqual(rows.filter(r=>r.jobs).map(r=>r.jobs.length),[3,2]);
  for(const r of Object.values(last.experiment.variants))assert.ok(r.net>0&&!r.missing);
  assert.ok(last.experiment.interrupted);
  const out=JSON.parse(require('node:child_process').execFileSync('python3',['-B',path.join(__dirname,'b113_report.py'),'--root',root]));
  assert.equal(out.B.allClosed.tp10.wins,1);assert.equal(out.B.uninterrupted.control.n,0);
  const budget=new ObservationBudget();
  const b=new B5Observer(root,{...opts,experiment:true,budget,b7:{dueAt:()=>undefined},fetch:async()=>null});
  for(const [n,task] of [[18,'entry'],[20,'mark'],[22,'adaptive'],[24,'exit']]){
    budget.extra=Array(n).fill(t);let why;
    await b.spareQuote('ABC',issuer,amm,task,x=>why=x);assert.equal(why,'extra'+n);
  }
  let count=0;
  const cfg={allowed:()=>true,tagged:()=>true,now:()=>t,quote:async()=>{count++;return {...quote(),poolXRP:2000,poolTokens:2000/1.03};}};
  function send(bot){
    for(let i=1;i<=4;i++){
      t+=16000;bot.observe({price:1+(i-1)*.01,xrp:2000,flow:{side:'xrp_inflow',rawCurrency:'ABC',issuer,volumeXRP:5,txHash:String(i).repeat(64)}},t);
    }
  }
  const prior=new B8Momentum(root,cfg);send(prior);await prior.tick();assert.equal(count,1);
  const drain=new B8Momentum(root,{...cfg,drain:true});t+=240*M;await drain.tick();assert.equal(count,2);
  t+=61*M;send(drain);await drain.tick();assert.equal(count,2);
  console.log('PASS B11.3 B8 drain, quote ceilings, shared triggers, issuer identity, delay, stress, restart and matched report');
}
run().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>fs.rmSync(root,{recursive:true,force:true}));
