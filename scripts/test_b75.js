'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {B7Paper}=require(path.resolve('dist/research/b7Paper.js'));
const {split}=require('./b74'),{focus}=require('./b73');
const {signals,simulate,portfolio,report,dynamic,paired,fixed}=require('./b75');
const M=60000,t=split+M,at=t+30000,key=focus[0];
const q=(observedAtMs,poolXRP=5000)=>({source:'amm',poolXRP,poolTokens:100000,tradingFeeUnits:500,observedAtMs});
const id=key+':2027-01-02:B:'+t;
const watch={schema:1,type:'watch',id,atMs:t,signal:{signalId:id,rawCurrency:key.split(':')[0],issuer:key.split(':')[1],
  signalAtMs:t,signalQuote:q(t),source:'burst_seen'}};
const decision={schema:1,type:'decision',id,atMs:at,entry:q(at,5050),result:{status:'eligible',atMs:at,
  inflowXRP:100,outflowXRP:2,lastInflowAtMs:at-500,distinctInflowTransactions:2}};
const estimate=(n,x)=>({schema:1,type:'estimate',id,atMs:at+n*M,minutes:n,due:at+n*M,decision:'eligible',quote:q(at+n*M,x)});
const obs=[watch,decision,estimate(1,5500),estimate(60,5400)];
const tape=new Map();
for(let i=1;i<=10;i++){
  const m=t/M-i;
  tape.set(m,[{key,minute:m,at:m*M,price:1,swaps:i<=5?2:1,volume:1}]);
}
const row={id,at,kind:'entry',quote:decision.entry,position:{tokens:100,cost:5,received:0,left:1}};
const now=at+300*M;
function read(a=obs,h=tape){return signals([row],a,h,now).out[0];}
const c=read();
assert.equal(c.group,'B');assert.equal(c.delta,5);
assert.equal(read(obs,new Map()).group,'unknown');
assert.equal(read([watch,{...decision,atMs:at+1}]).group,'unknown');
assert.equal(read([watch,{...decision,entry:q(at,5099)}]).group,'unknown');
assert.equal(read([{...watch,signal:{...watch.signal,issuer:focus[1].split(':')[1]}},decision]).group,'unknown');
const quiet=read([watch,{...decision,result:{...decision.result,inflowXRP:600}}],new Map([...tape].map(([m])=>[m,[]])));
assert.equal(quiet.group,'C');
assert(fixed(c,false).net>0&&fixed(c,true).net<0);
assert.throws(()=>fixed({...c,rows:[...obs,obs[3]]},false),/Ambiguous/);
const late=read([...obs.slice(0,3),{...obs[3],atMs:at+60*M+15001}]);
assert.equal(fixed(late,false).reason,'no60mQuote');
const before=signals([row],obs,tape,at).out;
const pending=simulate(before,at+1000);
assert.deepEqual(pending,simulate([c],at+1000));
assert.equal(pending.B.books.delayed60.open.pendingEntry,true);
assert.equal(pending.B.books.fixed60.availableAfterReserve,92.358540-5.05);
const missing=simulate(before,now).B.books;
assert.equal(missing.fixed60.unpriced,1);assert.equal(missing.fixed60.stressed.net,-5.051);
assert.equal(missing.delayed60.skips.noEntryQuote,1);assert.equal(missing.delayed60.settledCash,92.358540);
const other={...c,id:'other',group:'C',at:at+1};
const books=simulate([c,other],now);
assert.equal(books.A.books.fixed60.skips.occupied,1);
assert.equal(books.B.books.fixed60.priced.n,1);assert.equal(books.C.books.fixed60.priced.n,1);
assert.equal(books.B.immediateVsDelayed.matched,1);
assert.equal(books.B.fixed60Activity.rising.n,1);
assert.equal(books.B.books.delayed60.stressed.profitFactor,0);
assert(books.B.books.delayed60.maxSettledDrawdownXRP>0);
assert.equal(paired([{id:'x',priced:true}],[{id:'y',priced:true}]).matched,0);
assert.equal(dynamic({...c,entry:{...row,kind:'skip'}},true).reason,'noDynamicPath');
const mark=(n,x)=>({kind:'mark',at:at+n,quote:q(at+n,x),position:row.position});
const marks=[mark(180000,5600),mark(360000,5100)];
const triggered={...c,marks:[...marks,mark(364999,7000),mark(365000,4900)]};
assert.equal(dynamic(triggered,true).delayMs,5000);
assert(dynamic(triggered,true).net<0);
assert.equal(dynamic({...c,marks:[...marks,mark(601000,5500)]},true).reason,'protectionTimeout');
assert.equal(dynamic({...c,marks:[{kind:'missing',at:at+180000}]},true).reason,'monitorGap');
const gap=portfolio([late],'fixed60',at+60*M+14000);
assert(gap.summary.open);assert.equal(gap.closed.length,0);
const root=fs.mkdtempSync(path.join(os.tmpdir(),'b75-'));
try{
  let clock=at;
  const config={now:()=>clock,allowed:()=>true,tagged:()=>true};
  let p=new B7Paper(root,config);
  p.enter(id,decision.entry);
  clock+=3*M;p.sample(id,q(clock,6200));
  clock+=3000;p.sample(id,q(clock,6100));
  p=new B7Paper(root,config);
  while(clock+3*M<at+240*M){clock+=3*M;p.sample(id,q(clock,6000));}
  clock=at+240*M;p.sample(id,q(clock,5400));
  for(const [folder,rows] of [['b53-observations',obs],['market-tape',[...tape].map(([minute,bars])=>({minute,bars}))]]){
    const dir=path.join(root,'data',folder);
    fs.mkdirSync(dir,{mode:0o700});
    for(const day of ['2027-01-01','2027-01-02']){
      const selected=rows.filter(r=>new Date(r.atMs??r.minute*M).toISOString().startsWith(day));
      if(selected.length)fs.writeFileSync(path.join(dir,day+'.jsonl'),selected.map(r=>JSON.stringify(r)+'\n').join(''),{mode:0o600});
    }
  }
  const file=path.join(root,'data/b7-shadow/portfolio.jsonl'),raw=fs.readFileSync(file,'utf8');
  assert(raw.includes('"action":"half"'));
  const r=report(root,config.now);
  assert.deepEqual(report(root,config.now),r);
  assert.equal(r.B.books.dynamic.priced.net,r.existingB7.closed.net);
  assert.equal(r.B.books.protected.priced.net,r.existingB7.closed.net);
  assert.equal(r.B.dynamicVs60.matched,1);assert.equal(r.C.signals,0);
  assert.equal(fs.readFileSync(file,'utf8'),raw);
  fs.writeFileSync(file,raw.trimEnd());assert.throws(()=>report(root,config.now),/Partial/);
  fs.writeFileSync(file,raw.replace('"cashXRP":','"cashXRP":1'));assert.throws(()=>report(root,config.now),/mismatch/);
}finally{fs.rmSync(root,{recursive:true,force:true});}
console.log('PASS B7.5 forward timing, issuer separation, independent capacity, paired outcomes, delays, gaps, stress, partial sales and restart');
