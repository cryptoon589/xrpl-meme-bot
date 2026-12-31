'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {B111Shadow}=require('../dist/research/b111Shadow');
const {ObservationBudget,B5Observer}=require('../dist/research/b5Observer');
const {MarketTape}=require('../dist/research/marketTape');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'b111-'));
const issuer='rpYYe5GQWX7hEPkyMGuDnaCvYM74BxtBLL',amm='rPeUGJhb6DrrTSRA8WPnae8fv4x3P6G7HS';
const M=60000;
function fixture(name){
  const dir=path.join(root,name);
  fs.mkdirSync(path.join(dir,'data'),{recursive:true});
  let now=1000*M,enabled=true,mode='',calls=[];
  const opts={now:()=>now,allowed:()=>enabled,permit:()=>true,quote:async(c,i,a,task)=>{
    calls.push([c,i,a,task]);
    if(mode==='busy')return undefined;
    if(mode==='freeze')enabled=false;
    const x=c==='ABC'?300:150;
    return {source:'amm',ammAccount:mode==='wrong'?issuer:amm,observedAtMs:now,
      poolXRP:x,poolTokens:task==='exit'?80:100,tradingFeeUnits:500};
  }};
  let sim=new B111Shadow(dir,opts);
  const file=path.join(dir,'data/b111-shadow/events.jsonl');
  function minute(m,codes=['ABC'],price=1,x=290,swaps=5){
    while(now<(m+1)*M){
      now+=20000;
      sim.observe({validated:true});
    }
    sim.minute(m,codes.map(c=>({key:c+':'+issuer,minute:m,price,xrp:c==='ABC'?x:x/2,
      volume:40,swaps,at:now-1})));
  }
  function seed(codes=['ABC']){
    for(let m=1000;m<1060;m++)minute(m,codes);
    minute(1060,codes,1.2,300);
    minute(1061,codes,1.21,301);
  }
  return {file,seed,minute,calls,mode:v=>mode=v,advance:t=>now+=t,tick:()=>sim.tick(),
    restart:()=>sim=new B111Shadow(dir,opts),read:()=>fs.readFileSync(file,'utf8').trim().split('\n').map(JSON.parse),
    remove:(deleted,who)=>sim.observe({validated:true,tx_json:{TransactionType:'AMMWithdraw'},
      meta:{TransactionResult:'tesSUCCESS',AffectedNodes:[{[deleted?'DeletedNode':'ModifiedNode']:{
        LedgerEntryType:'AccountRoot',FinalFields:{Account:who}}}]}})};
}
async function test(){
  const f=fixture('both');
  f.seed(['ABC','DEF']);await f.tick();await f.tick();
  assert.deepEqual(f.read().filter(x=>x.type==='entry').map(r=>r.size),[.3,.1]);
  f.minute(1062,['ABC'],1.22,302);f.minute(1063,['ABC'],1.27,303);
  assert.equal(f.read().filter(r=>r.type==='breakout').length,1);
  f.restart();f.advance(13*M);await f.tick();await f.tick();
  f.advance(15*M);await f.tick();await f.tick();
  const closes=f.read().filter(r=>r.type==='close');
  assert.equal(closes.length,2);
  assert.ok(closes.every(r=>r.net>0&&r.reason==='priced'&&r.delayMs===0));
  assert.deepEqual(f.calls.map(c=>c[2]),[undefined,undefined,amm,amm,amm,amm]);
  const report=JSON.parse(require('node:child_process').execFileSync('python3',['-B',path.join(__dirname,'b111_report.py'),'--root',path.join(root,'both')]));
  assert.equal(report.B.closed,1);assert.equal(report.C.priced,1);assert.equal(report.B.exBest,null);
  for(const mode of ['busy','wrong']){
    const s=fixture(mode);s.seed();await s.tick();s.mode(mode);s.advance(30*M);await s.tick();s.advance(3*M);await s.tick();
    const loss=s.read().find(r=>r.type==='close');
    assert.equal(loss.reason,'unpriced');assert.equal(loss.net,-.3*1.01);
  }
  const blocked=fixture('blocked');blocked.seed();blocked.mode('busy');await blocked.tick();
  blocked.minute(1062);blocked.minute(1063);blocked.minute(1064);await blocked.tick();
  assert.equal(blocked.read().at(-1).reason,'entry_deadline');
  const abandoned=fixture('abandoned');abandoned.seed();abandoned.restart();await abandoned.tick();
  assert.equal(abandoned.calls.length,0);assert.equal(abandoned.read().at(-1).abandoned,1);
  const d=fixture('deleted');d.seed();await d.tick();
  d.remove(true,issuer);d.remove(false,amm);assert.equal(d.read().at(-1).type,'liquidity');
  d.remove(true,amm);assert.equal(d.read().at(-1).reason,'deleted');
  const g=fixture('gap');g.seed();g.advance(31000);await g.tick();assert.equal(g.calls.length,0);
  const h=fixture('halt');h.seed();h.mode('freeze');
  const saved=console.error,errors=[];
  try{console.error=x=>errors.push(x);await h.tick();}finally{console.error=saved;}
  assert.ok(errors.some(x=>x.includes('simulation halted')));
  assert.ok(!h.read().some(r=>r.type==='entry'));
  fs.appendFileSync(d.file,'{');assert.throws(d.restart);
  const budget=new ObservationBudget(),now=10000000;
  budget.extra=Array(18).fill(now);
  const b=new B5Observer(root,{allowed:()=>true,now:()=>now,experiment:true,budget,b7:{dueAt:()=>undefined},
    fetch:async()=>({account:amm,amount:'300000000',amount2:{currency:'ABC',issuer,value:'100'},trading_fee:500})});
  assert.equal(await b.spareQuote('ABC',issuer,undefined,'entry'),undefined);
  assert.equal((await b.spareQuote('ABC',issuer,amm,'exit')).ammAccount,amm);
  assert.equal(budget.extra.length,19);
  const minutes=[];
  const tape=new MarketTape(root,()=>true,()=>true,undefined,m=>minutes.push(m));
  tape.flush(M);tape.flush(M+2);tape.flush(M*2);assert.deepEqual(minutes,[1]);
  console.log('PASS B11.1 completed minutes, B/C isolation, breakout, restart, quiet exits, loss stress, freeze, deletion, budget and reporting');
}
test().catch(err=>{console.error(err);process.exitCode=1;}).finally(()=>fs.rmSync(root,{recursive:true,force:true}));
