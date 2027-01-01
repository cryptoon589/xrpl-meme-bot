'use strict';
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const {B7Paper}=require(path.resolve('dist/research/b7Paper.js'));
const {report,focus,cutoff}=require('./b73');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'test-b73-'));
try{
  let t=Date.UTC(2026,11,25,0,1);
  const now=()=>t,run=()=>report(root,now);
  const p=new B7Paper(root,{now,allowed:()=>true,tagged:()=>true});
  const file=path.join(root,'data/b7-shadow/portfolio.jsonl');
  const quote=x=>({source:'amm',observedAtMs:t,poolXRP:x,poolTokens:100000,tradingFeeUnits:500});
  const key=focus[0],id=key+':2026-12-25:B:'+t;
  const other=key.split(':')[0]+':'+focus[1].split(':')[1];
  const write=(dir,day,a)=>{
    const d=path.join(root,'data',dir);
    fs.mkdirSync(d,{mode:0o700,recursive:true});
    fs.writeFileSync(path.join(d,day+'.jsonl'),a.map(r=>JSON.stringify(r)+'\n').join(''),{mode:0o600});
  };
  const m=t/60000;
  const bars=Array.from({length:10},(_,i)=>{
    const minute=m-10+i;
    return {minute,bars:[{key,minute,at:minute*60000,price:1+i,volume:1,swaps:i<5?1:3}]};
  });
  const tape=a=>write('market-tape','2026-12-24',a);
  tape(bars.slice(0,9));write('market-tape','2026-12-25',[bars[9],{minute:m,bars:[{key,swaps:999}]}]);
  const obs=a=>write('b53-observations','2026-12-25',a);
  const signal={signalAtMs:t,signalId:id,rawCurrency:key.split(':')[0],issuer:key.split(':')[1],
    source:'burst_seen',signalQuote:quote(1990)};
  const watch={schema:1,id,type:'watch',atMs:t,signal};
  const prev={schema:1,id:'past',key,type:'attempt',signalAtMs:t-30000,atMs:t-30000,source:'momentum_seen'};
  t+=30000;
  const decision={schema:1,id,type:'decision',atMs:t,entry:quote(2000),result:{atMs:t,status:'eligible',
    distinctInflowTransactions:3,inflowXRP:40,outflowXRP:2,lastInflowAtMs:t-1000}};
  const records=[prev,{...prev,key:other},watch,decision,{...decision,atMs:t+1}];
  obs(records);
  p.enter(id,quote(2000));
  t+=180000;p.sample(id,quote(2500));
  t+=3000;p.sample(id,quote(2400));
  assert.equal(run().openExcluded,id);assert.equal(run().lifetime.n,0);
  t+=180000;p.sample(id,null);
  t+=14400000;p.sample(id,quote(2100));
  const raw=fs.readFileSync(file,'utf8');
  let r=run(),a=r.detail[0];
  assert.equal(a.before.join,'exact');assert.equal(a.before.swapDelta,10);
  assert.equal(a.before.priorMomentum60,1);assert.equal(a.before.inflowsPerMin,6);
  assert.equal(a.before.sellBuyPct,5);assert.equal(a.outcome.minutesToPeak,3);
  assert.equal(a.outcome.halves,1);assert.equal(a.outcome.missing,1);
  assert(a.outcome.retainedPct>0&&a.outcome.retainedPct<100);
  assert.equal(r.originalMediansNThenValue.focusWins.n,1);
  assert.equal(fs.readFileSync(file,'utf8'),raw);
  obs([...records,decision]);assert.equal(run().detail[0].before.join,'missing_or_ambiguous');
  obs([watch,{...decision,entry:quote(2010)}]);assert.equal(run().detail[0].before.join,'mismatch');
  obs(records);tape(bars.slice(1,9));assert.equal(run().detail[0].before.missingOrInvalidMinutes,1);
  assert.equal(run().detail[0].before.swapDelta,undefined);
  tape([...bars.slice(0,9),bars[0]]);assert.equal(run().detail[0].before.missingOrInvalidMinutes,1);
  const lose=k=>{
    const i=k+':'+new Date(t).toISOString().slice(0,10)+':B:'+t;
    p.enter(i,quote(2000));t+=14400000;p.sample(i,quote(1990));
  };
  lose(other);t=cutoff-1000;lose(focus[1]);lose(focus[1]);
  r=run();assert.equal(r.originalWithoutBoth.n,1);assert.equal(r.carry.n,1);
  assert.equal(r.afterCutoff.n,1);assert.equal(r.original.n,2);
  assert.equal(r.detail[1].outcome.retainedPct,null);
  assert.equal(r.detail[1].before.join,'missing_or_ambiguous');
  fs.writeFileSync(file,raw.replace('"cashXRP":','"cashXRP":1'));
  assert.throws(run,/mismatch/);
  fs.writeFileSync(file,raw.trimEnd());assert.throws(run,/Partial/);
  console.log('PASS B7.3 exact joins, issuer isolation, timing, tape gaps, partial exits, cash, cutoff and private replay');
}finally{fs.rmSync(root,{recursive:true,force:true});}
