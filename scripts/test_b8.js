'use strict';
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const {B8Momentum,pressure}=require('../dist/research/b8Momentum');
const {B7Paper}=require('../dist/research/b7Paper');
const {B53Coverage}=require('../dist/research/b53Coverage');
const {ObservationBudget}=require('../dist/research/b5Observer');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'b8-'));
const issuer='rpYYe5GQWX7hEPkyMGuDnaCvYM74BxtBLL';
const points=(prices,period=16000)=>prices.map((price,i)=>({price,at:i*period,xrp:2000,signed:5}));
async function run(){
  assert.equal(pressure(points([1,1.01,1.02,1.03])).reason,'candidate');
  assert.equal(pressure(points([1,1.01,1.02,1.30])).reason,'extended');
  assert.equal(pressure(points([1,1.01,1.02,1.03],5000)).reason,'early');
  assert(pressure(points([1,1.05,1.04,1.04,1.06],40000)).continuation);
  const sell=points([1,1.01,1.02,1.03]);sell[2].signed=-20;
  assert.equal(pressure(sell).reason,'sell_pressure');
  for(const mode of ['ok','freeze','busy','changed','drift','untagged','duplicate','expired']){
    const dir=fs.mkdtempSync(path.join(root,'mode-'));
    let time=Date.UTC(2026,11,25),allowed=true,calls=0;
    function send(n,price,side='xrp_inflow'){
      b.observe({price,xrp:2000,flow:{side,rawCurrency:'ABC',issuer,volumeXRP:5,txHash:String(n).repeat(64)}},time);
    }
    const opts={allowed:()=>allowed,tagged:()=>mode!=='untagged',now:()=>time,quote:async()=>{
      calls++;
      if(mode==='changed')send(5,1.03,'xrp_outflow');
      if(mode==='freeze')allowed=false;
      if(mode==='busy')return undefined;
      return {source:'amm',poolXRP:2000,poolTokens:2000/(mode==='drift'?2:1.03),tradingFeeUnits:500,observedAtMs:time};
    }};
    const b=new B8Momentum(dir,opts);
    for(let i=1;i<=4;i++){time+=16000;send(mode==='duplicate'?1:i,1+(i-1)*.01);}
    if(mode==='expired')time+=16000;
    await Promise.all([b.tick(),b.tick()]);
    assert(calls<=1);
    const file=path.join(dir,'data/b8-shadow/portfolio.jsonl');
    assert(!fs.existsSync(path.join(dir,'data/b7-shadow')));
    if(mode!=='ok'){assert.equal(fs.statSync(file).size,0,mode);continue;}
    const entry=JSON.parse(fs.readFileSync(file,'utf8'));
    assert.equal(entry.position.cost,2);assert(entry.id.includes(':H:'));
    const restored=new B8Momentum(dir,opts);
    time+=14400000;await restored.tick();
    const close=JSON.parse(fs.readFileSync(file,'utf8').trim().split('\n').at(-1));
    assert.equal(close.action,'scheduled_240');assert(close.profitXRP<0);
  }
  let t=Date.UTC(2026,11,25),calls=0;
  const budget=new ObservationBudget(),opts={allowed:()=>true,tagged:()=>true,now:()=>t};
  const b7=new B7Paper(root,opts);
  const observer=new B53Coverage(root,{...opts,b7,budget,permit:()=>true,fetch:async()=>{
    calls++;return {amount:'2000000000',amount2:{currency:'ABC',issuer,value:'2000'},trading_fee:500};
  }});
  const quote=()=>observer.spareQuote('ABC',issuer);
  budget.extra=Array(24).fill(t);assert.equal(await quote(),undefined);
  budget.extra=[];budget.starts=Array(36).fill(t);assert.equal(await quote(),undefined);
  budget.starts=[];assert.equal((await quote()).poolXRP,2000);
  assert.equal(budget.extra.length,1);
  b7.enter('ABC:'+issuer+':2026-12-25:B:'+t,{source:'amm',poolXRP:2000,poolTokens:2000,tradingFeeUnits:500,observedAtMs:t});
  t+=170000;assert.equal(await quote(),undefined);assert.equal(calls,1);
  console.log('PASS B8 sustained and continuation flow, exits, restart, strict separation, quote drift, duplicates, freeze and B7 reserved capacity');
}
run().finally(()=>fs.rmSync(root,{recursive:true,force:true})).catch(e=>{console.error(e);process.exitCode=1;});
