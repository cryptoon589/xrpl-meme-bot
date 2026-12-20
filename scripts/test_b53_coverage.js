'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {B53Coverage}=require('../dist/research/b53Coverage');
const {ObservationBudget,B5Observer}=require('../dist/research/b5Observer');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'b53-'));
const issuer='rpYYe5GQWX7hEPkyMGuDnaCvYM74BxtBLL';
const other='rPeUGJhb6DrrTSRA8WPnae8fv4x3P6G7HS';
let now=Date.UTC(2026,11,20,1),allowed=true,seq=0;
const calls=[],budget=new ObservationBudget();
const opts={now:()=>now,allowed:()=>allowed,budget,permit:c=>c!=='BAN',
  fetch:async(currency,i)=>{
    calls.push([currency,i,now]);
    return {amount:currency==='SML'?'328000000':'2000000000',
      amount2:{currency,issuer:i,value:'100000'},trading_fee:500};
  }};
function signal(rawCurrency,i=issuer,poolXRP=2000){
  return {rawCurrency,issuer:i,source:'burst_seen',signalAtMs:now,
    signalQuote:{source:'amm',poolXRP,poolTokens:100000,tradingFeeUnits:500,observedAtMs:now}};
}
function rows(dir='b53-observations'){
  const folder=path.join(root,'data',dir);
  return fs.readdirSync(folder).sort().flatMap(f=>fs.readFileSync(path.join(folder,f),'utf8').trim().split('\n').map(JSON.parse));
}
let x=new B53Coverage(root,opts);
const a=new B5Observer(root,{...opts,onRecord:(...args)=>x.baseline(...args)});
function flow(rawCurrency,n=20,i=issuer){
  const f={rawCurrency,issuer:i,side:'xrp_inflow',volumeXRP:n,txHash:(++seq).toString(16).padStart(64,'0')};
  x.flow(f,now);x.flow(f,now);
  return f;
}
async function tick(){await a.tick();await x.tick();}
async function run(){
  const id='ABC:'+issuer+':2026-12-20';
  a.accept('signal',now,{...signal('ABC'),signalId:id});
  x.candidate(signal('ABC'),true,id);
  x.candidate(signal('ABC'),true);
  x.candidate(signal('BAN'),false);
  x.candidate(signal('SML',issuer,328),true);
  x.candidate(signal('ABC',other),false,undefined,false);
  x.candidate(signal('LOW',issuer,99),true);
  assert.equal(rows().filter(r=>r.type==='watch').length,2);
  now+=5000;
  flow('SML',10);flow('SML',10);
  flow('ABC',20,other);flow('ABC',20,other);
  for(let n=0;n<2;n++)a.accept('validated_amm_flow',now,{...flow('ABC'),signalId:id});
  now+=25000;await tick();
  assert.deepEqual(calls.map(c=>c[0]),['ABC']);
  now+=2000;await tick();now+=2000;await tick();
  assert.deepEqual(calls.map(c=>c[1]),[issuer,issuer,other]);
  assert.equal(rows().filter(r=>r.type==='decision'&&r.result.status==='eligible').length,2);
  now+=56000;await tick();now+=2000;await tick();now+=2000;await tick();
  assert.equal(rows().find(r=>r.type==='estimate'&&r.id.startsWith('SML')).sizeXRP,0.328);
  assert.equal(rows('b5-observations').find(r=>r.type==='estimate').sizeXRP,5);
  x.candidate(signal('ABC'),true);
  assert.equal(rows().at(-1).reason,'cooldown');
  now+=3600000;
  x.candidate(signal('ABC'),true);
  assert(rows().at(-1).id.includes(':B:'));
  flow('ABC'); // duplicate replay cannot count as a second inflow
  now+=31000;await x.tick();
  assert.equal(rows().filter(r=>r.type==='request').length,2);
  now+=60000;await x.tick();
  x.candidate(signal('ABC'),true);
  assert.equal(rows().at(-1).reason,'cooldown');
  for(let n=0;n<6;n++){
    now+=16*60000;x.candidate(signal('ABC'),true);
    now+=91000;await x.tick();
  }
  now+=16*60000;x=new B53Coverage(root,opts);x.candidate(signal('ABC'),true);
  assert.equal(rows().at(-1).reason,'daily_limit');
  assert(!rows().some(r=>r.key?.startsWith('BAN')));
  const b=new ObservationBudget();
  for(let i=0;i<60;i++){
    const t=i*2000;
    assert.equal(b.ready(t,true),i<24);
    assert(b.ready(t,false));b.begin(t,i<24);
    assert(!b.ready(t+2000,false));b.busy=false;
    assert(!b.ready(t+1999,false));
  }
  assert(!b.ready(120000,false));assert(b.ready(3600000,true));
  const report=require('node:child_process').execFileSync('python3',
    [path.join(__dirname,'audit_b53_coverage.py'),'--data',path.join(root,'data'),'--details'],{encoding:'utf8'});
  const result=JSON.parse(report.slice(report.indexOf('{')));
  assert.equal(result.counts.A.eligible,1);
  assert.equal(result.counts.B.expired,7);
  assert.equal(result.counts.C.eligible,1);
  assert.equal(result.counts.D.eligible,1);
  assert.equal(result.estimates.length,3);
  allowed=false;
  const length=rows().length;
  x.candidate(signal('XYZ'),false);
  assert.equal(rows().length,length);
  assert.throws(()=>new B53Coverage(root,opts),/frozen/);
  console.log('PASS B53 baseline priority, repeat limits, small pools, exact untagged issuers, dedup, shared budget, freeze');
}
run().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>fs.rmSync(root,{recursive:true,force:true}));
