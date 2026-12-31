'use strict';
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const {B93Recovery}=require('../dist/research/b93Recovery');
const {B9Launch}=require('../dist/research/b9Launch');
const {B53Coverage}=require('../dist/research/b53Coverage');
const {B7Paper}=require('../dist/research/b7Paper');
const {ObservationBudget}=require('../dist/research/b5Observer');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'b93-'));
const issuer='rpYYe5GQWX7hEPkyMGuDnaCvYM74BxtBLL',amm='rPeUGJhb6DrrTSRA8WPnae8fv4x3P6G7HS';
const start=Date.UTC(2026,11,29);
function fixture(name,reply){
  const dir=path.join(root,name);
  fs.mkdirSync(path.join(dir,'data'),{recursive:true});
  let t=start,on=true,calls=0,x=100,y=100,n=0;
  const cfg={allowed:()=>on,permit:()=>true,now:()=>t,quote:async(c,i,a)=>{
    assert.deepEqual([c,i,a],['ABC',issuer,amm]);
    calls++;
    if(reply)return reply(()=>on=false);
    return {source:'amm',observedAtMs:t,poolXRP:calls===1?108:120,poolTokens:10000/(calls===1?108:120),tradingFeeUnits:500};
  }};
  const r=new B93Recovery(dir,cfg);
  const b=new B9Launch(dir,{...cfg,onLaunch:(l,a)=>r.launch(l,a)});
  function emit(sec,kind,nodes,extra={}){
    t=start+sec*1000;
    const e={validated:true,ledger_index:++n,hash:n.toString(16).padStart(64,'0'),
      tx_json:{Account:issuer,TransactionType:kind,...extra},meta:{TransactionIndex:1,TransactionResult:'tesSUCCESS',AffectedNodes:nodes}};
    r.observe(e);b.observe(e);
    return e;
  }
  const token={currency:'ABC',issuer,value:'100'},account={Account:amm,AMMID:'B'.repeat(64),Balance:'100000000'};
  emit(0,'AMMCreate',[{CreatedNode:{LedgerEntryType:'AccountRoot',NewFields:account}}],{Amount:token,Amount2:account.Balance});
  const pulse=s=>emit(s,'Payment',[]);
  function change(s,z,kind='Payment',v=10000/z,prev=y){
    const nodes=[];
    if(z!==x)nodes.push({ModifiedNode:{LedgerEntryType:'AccountRoot',PreviousFields:{Balance:String(Math.round(x*1e6))},FinalFields:{...account,Balance:String(Math.round(z*1e6))}}});
    if(y!==v)nodes.push({ModifiedNode:{LedgerEntryType:'RippleState',PreviousFields:{Balance:{value:String(-prev)}},FinalFields:{
      LowLimit:{issuer},HighLimit:{issuer:amm},Balance:{currency:'ABC',value:String(-v)}}}});
    x=z;y=v;
    return emit(s,kind,nodes,{Asset:token,Asset2:{currency:'XRP'}});
  }
  function recover(){
    change(4,125);
    for(let i=20;i<280;i+=20)pulse(i);
    change(280,100);change(296,103);change(300,108);
    pulse(304);
  }
  const file=path.join(dir,'data/b93-recovery/2026-12-29.jsonl');
  const rows=()=>fs.readFileSync(file,'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(fs.statSync(file).mode&0o777,0o600);
  return {r,recover,change,pulse,rows,calls:()=>calls,off:()=>on=false};
}
async function run(){
  for(const [k,delta] of [['OfferCreate',-4],['Payment',750],['Payment',250],['Payment',999],['Payment',1]]){
    const tiny=fixture('tiny'+delta);
    tiny.change(2,100+delta/1e6,k);
    assert.equal(tiny.rows().at(-1).type,'tiny_change');
    assert.equal(tiny.rows().at(-1).bad,false);
    tiny.change(4,110);
    assert.equal(tiny.rows().at(-1).type,'swap');
  }
  const boundary=fixture('threshold');
  boundary.change(1,100.001);
  assert.equal(boundary.rows().at(-1).type,'swap');
  for(const [name,kind,tokens,prior] of [['same','Payment',101,100],['mismatch','Payment',99.999,99],
    ['huge','OfferCreate',99,100],['other','TrustSet',99.9995,100],['oneSide','Payment',100,100]]){
    const bad=fixture(name);
    bad.change(1,100.0005,kind,tokens,prior);
    assert.equal(bad.rows().at(-1).reason,'uncertain_reserves');
  }
  const f=fixture('quiet');f.recover();
  assert.equal(f.rows().at(-1).type,'signal');
  await f.r.tick();assert.equal(f.calls(),0);
  f.pulse(308);await f.r.tick();
  for(const t of [328,348,368])f.pulse(t);
  await f.r.tick();assert.equal(f.calls(),2);
  assert.equal(f.rows().at(-1).reason,'fixed_60');
  assert(f.rows().at(-1).stressNetXRP>0);
  const d=fixture('deposit');
  d.r.observe(d.change(1,100,'AMMDeposit',10000));
  assert.equal(d.rows().length,3);
  assert.equal(d.rows().at(-1).y,10000);
  d.change(3,100,'AMMWithdraw',8000);
  assert.equal(d.rows().at(-1).reason,'liquidity_change');
  const m=fixture('mismatch');
  m.change(2,125,'Payment',8000,10000);
  assert.equal(m.rows().at(-1).reason,'uncertain_reserves');
  const a=fixture('freeze',off=>{off();return null;});a.recover();a.pulse(308);await a.r.tick();
  assert.equal(a.rows().at(-1).type,'signal');
  const z=fixture('deadline',()=>undefined);z.recover();z.pulse(308);await z.r.tick();
  z.pulse(324);await z.r.tick();assert.equal(z.rows().at(-1).reason,'budget_deadline');
  const g=fixture('gap');g.recover();g.pulse(340);await g.r.tick();assert.equal(g.calls(),0);
  assert.equal(g.rows().at(-1).type,'gap');
  let t=start;
  const budget=new ObservationBudget(),opts={allowed:()=>true,tagged:()=>true,now:()=>t};
  const b7=new B7Paper(root,opts);
  const observer=new B53Coverage(root,{...opts,b7,budget,permit:()=>true,fetch:async()=>({
    account:amm,amount:'100000000',amount2:{currency:'ABC',issuer,value:'100'},trading_fee:500})});
  budget.extra=Array(24).fill(t);
  assert.equal(await observer.spareQuote('ABC',issuer,amm),undefined);
  budget.extra=[];
  assert.equal(await observer.spareQuote('ABC',issuer,issuer),null);
  t+=3000;
  assert.equal((await observer.spareQuote('ABC',issuer,amm)).poolXRP,100);
  console.log('PASS B9.3.1 tiny reserve changes, 1000-drop boundary, quiet pool, exact account, token-only changes, mismatch, duplicate, freeze, shared cap, deadline and gap');
}
run().finally(()=>fs.rmSync(root,{recursive:true,force:true}));
