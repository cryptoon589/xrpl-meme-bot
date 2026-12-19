'use strict';
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const assert=require('node:assert/strict');
const {B5Observer}=require('../dist/research/b5Observer');
const {B4PaperEventJournal}=require('../dist/research/b4PaperEventJournal');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'b5-test-'));
const issuer='rpYYe5GQWX7hEPkyMGuDnaCvYM74BxtBLL';
const start=Date.UTC(2026,11,18,23,59,40);
async function run(mode){
  const dir=fs.mkdtempSync(path.join(root,'case-'));
  let time=start, allowed=true, calls=0;
  const now=()=>time;
  const b=new B5Observer(dir,{now,allowed:()=>allowed,fetch:async(c,i)=>{
    calls++;
    assert.equal(c,'ABC');assert.equal(i,issuer);
    if(mode==='freeze')allowed=false;
    if(mode==='late')time+=16000;
    if(mode==='error'||(mode==='exit'&&calls===2))throw Error('offline');
    return {amount:mode==='dump'?'1000000000':'2000000000',
      amount2:{currency:c,issuer:mode==='wrong'?'other':issuer,value:'100000'},trading_fee:500};
  }});
  const j=new B4PaperEventJournal(dir,{now,allowed:()=>allowed,listener:(...args)=>b.accept(...args)});
  assert(j.observeSignal({issuer,rawCurrency:'ABC',source:'burst_seen',signalAtMs:start,
    signalQuote:{source:'amm',observedAtMs:start,poolXRP:2000,poolTokens:100000,tradingFeeUnits:500}}));
  for(let n=1;n<=2;n++){
    time+=1000;
    assert(j.observeValidatedFlow({issuer,rawCurrency:'ABC',txHash:String(n).repeat(64),
      side:'xrp_inflow',volumeXRP:mode==='weak'?1:20},time));
  }
  time=start+29999;await b.tick();assert.equal(calls,0);
  time++;await Promise.all([b.tick(),b.tick()]);
  assert.equal(calls,mode==='weak'?0:1);
  for(const minutes of [1,5,15,30,60,240,1440]){
    time=start+30000+minutes*60000;
    await b.tick();await b.tick();
  }
  const read=name=>fs.readdirSync(path.join(dir,'data',name)).sort().flatMap(f=>
    fs.readFileSync(path.join(dir,'data',name,f),'utf8').trim().split('\n').map(JSON.parse));
  assert.equal(read('b4-event-capture').length,3);
  const rows=read('b5-observations');
  const samples=rows.filter(x=>x.type==='estimate');
  if(['ok','dump','exit'].includes(mode)){
    assert.equal(calls,8);
    assert.equal(rows.find(x=>x.type==='decision').result.status,mode==='dump'?'rejected':'eligible');
    assert.equal(samples.length,mode==='exit'?6:7);
    assert(samples.every(x=>x.exitXRP>0&&x.exitXRP<5&&x.returnPct<0));
    if(mode==='exit')assert.equal(rows.filter(x=>x.type==='missing').length,1);
  }else{
    assert.equal(samples.length,0);
    assert.equal(rows.filter(x=>x.type==='decision').length,0);
    assert(calls<=1);
  }
}
(async()=>{
  assert.throws(()=>new B5Observer(root,{allowed:()=>false}),/frozen/);
  for(const mode of ['ok','weak','freeze','wrong','dump','late','error','exit'])await run(mode);
  console.log('PASS B5 isolated PAPER observations');
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>fs.rmSync(root,{recursive:true,force:true}));