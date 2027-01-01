'use strict';
const assert=require('node:assert/strict'),path=require('node:path'),os=require('node:os'),fs=require('node:fs');
const {model,protect,report,split,candidates,totals,fixed}=require('./b74');
const {focus}=require('./b73');
const {B7Paper}=require(path.resolve('dist/research/b7Paper.js'));
const M=60000,key=focus[0],t=split+2*M,id=key+':2027-01-02:B:'+t;
const q=(at,x=5000)=>({source:'amm',poolXRP:x,poolTokens:100000,tradingFeeUnits:500,observedAtMs:at});
const f={join:'exact',missingOrInvalidMinutes:0,confirmationMovePct:1,sellBuyPct:10,
  last5:6,previous5:4,activeMinutes:3,observedMove10Pct:0,netPoolPct:.2,buyXRP:100};
assert.equal(model(f),'B');
assert.equal(model({...f,observedMove10Pct:11}),'guard');
assert.equal(model({...f,confirmationMovePct:6}),'guard');
assert.equal(model({...f,sellBuyPct:26}),'guard');
assert.equal(model({...f,missingOrInvalidMinutes:1}),'unknown');
assert.equal(model({...f,netPoolPct:.19}),'other');
const quiet={...f,last5:0,previous5:0,activeMinutes:0,observedMove10Pct:null,buyXRP:500,netPoolPct:.5};
assert.equal(model(quiet),'C');
assert.equal(model({...quiet,buyXRP:499}),'other');
const watch={id,schema:1,type:'watch',atMs:t,signal:{signalId:id,issuer:key.split(':')[1],
  rawCurrency:key.split(':')[0],signalAtMs:t,signalQuote:q(t),source:'momentum_seen'}};
const at=t+30000;
const d={id,schema:1,type:'decision',atMs:at,entry:q(at,5050),result:{status:'eligible',atMs:at,
  inflowXRP:100,outflowXRP:1,distinctInflowTransactions:2,lastInflowAtMs:at-1}};
const est=(minutes,x)=>({id,schema:1,type:'estimate',decision:'eligible',minutes,due:at+minutes*M,
  atMs:at+minutes*M,quote:q(at+minutes*M,x)});
const obs=[watch,d,est(1,5400),est(60,5300)];
const tape=new Map();
for(let i=1;i<=10;i++){
  const m=t/M-i;
  tape.set(m,[{key,minute:m,at:m*M,swaps:1,price:1,volume:5}]);
}
tape.set(t/M,[{key,swaps:999}]);
const run=(a=obs,now=at+61*M)=>candidates(a,tape,now);
let r=run().rows[0];
assert.equal(r.group,'B');assert.equal(r.status,'paired');assert(r.net>0&&r.delayed<0);
assert.equal(run(obs,at+2*M).rows[0].status,'pending');
assert.equal(run([...obs,obs[2]]).rows[0].status,'missingDelayQuote');
assert.equal(run([...obs,d]).rows.length,0);
assert.equal(run([watch,{...d,result:{...d.result,status:'rejected'}}]).rows[0].group,'rejected');
assert.equal(run([watch,{id,schema:1,atMs:at,type:'expired',reason:'timeout'}]).counts.expired,1);
assert.equal(run([watch,{...d,atMs:at-1}]).rows.length,0);
assert.equal(run([watch,d,obs[2],{...obs[3],quote:q(at+60*M+15001),atMs:at+60*M+15001}]).rows[0].status,'missingExit');
assert.equal(fixed(run(obs.slice(0,3)).rows).fullLossIfExitMissing,-5.051);
assert.equal(totals([{key,net:1},{key,net:1},{key:'other',net:-1}]).exBest,-1);
const entry={position:{cost:5,received:0,left:1,tokens:100}};
const mark=(n,x)=>({at:n,quote:q(n,x),position:entry.position,kind:'mark'});
const marks=[mark(1000,5600),mark(181000,5100),mark(361000,4900)];
assert.equal(protect(entry,marks).status,'filled');
assert(protect(entry,marks).net<0);
assert.equal(protect(entry,[...marks.slice(0,2),mark(185000,5500)]).status,'open');
assert.equal(protect(entry,[...marks.slice(0,2),mark(422000,5500)]).status,'late');
assert.equal(protect(entry,[{kind:'missing'}]).status,'gap');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'test-b74-'));
try{
  let now=at;
  const p=new B7Paper(root,{now:()=>now,allowed:()=>true,tagged:()=>true});
  p.enter(id,d.entry);now+=240*M;p.sample(id,q(now,5300));
  for(const [name,records] of [['b53-observations',obs],['market-tape',[...tape].map(([minute,bars])=>({minute,bars}))]]){
    const dir=path.join(root,'data',name);
    fs.mkdirSync(dir,{mode:0o700});
    for(const day of ['2027-01-01','2027-01-02']){
      const a=records.filter(x=>new Date(x.atMs??x.minute*M).toISOString().startsWith(day));
      if(a.length)fs.writeFileSync(path.join(dir,day+'.jsonl'),a.map(x=>JSON.stringify(x)+'\n').join(''),{mode:0o600});
    }
  }
  const out=report(root,()=>now);
  assert.equal(out.exploratory.closedB7.A.baseline.n,0);
  assert.equal(out.forward.closedB7.B.baseline.n,1);
  assert.equal(out.forward.repeatCandidates60m.B.pairedOneMinuteLater.n,1);
}finally{fs.rmSync(root,{recursive:true,force:true});}
console.log('PASS B7.4 activity, awakening, timing, gaps, delayed exits, stress, issuer exclusion and split');
