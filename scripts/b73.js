'use strict';
// Run from the active B11.3 root. Replay only a private copy. No RPC or orders.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const initial=92.358540;
const sum=a=>a.reduce((x,y)=>x+y,0);
const iso=t=>new Date(t).toISOString();
function snapshot(file,max){
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try{
    const s=fs.fstatSync(fd);
    if(!s.isFile()||s.nlink!==1||(s.mode&0o077)||s.size>max)throw Error('Unsafe journal');
    const buf=Buffer.alloc(s.size);
    let n=0;
    while(n<s.size){
      const read=fs.readSync(fd,buf,n,s.size-n,n);
      if(!read)throw Error('Journal truncated');
      n+=read;
    }
    const text=buf.toString('utf8');
    if(text&&!text.endsWith('\n'))throw Error('Partial journal row. Retry after write');
    return text;
  }finally{fs.closeSync(fd);}
}
const rows=text=>text.trimEnd().split('\n').filter(Boolean).map(x=>JSON.parse(x));
function sell(tokens,q){
  const net=tokens*(1-q.tradingFeeUnits/100000);
  return q.poolXRP*(net/(q.poolTokens+net))-.001;
}
function issue(id){return id.split(':').slice(0,2).join(':');}
function label(id){
  const [raw,issuer]=issue(id).split(':');
  return {token:raw.length===40?Buffer.from(raw,'hex').toString().replace(/\0+$/,''):raw,issuer};
}
const cutoff=1798817344529;
const focus=[
  '5345414C'.padEnd(40,'0')+':r4pXXQzJ8soYSX4QKeeW4BzRQS1PCtVYLJ',
  '424348414D50'.padEnd(40,'0')+':rhYhn7s6z4HAfuJm7ehuSE7wxepRoUPwpi'
];
const minute=60000;
const day=t=>iso(t).slice(0,10);
function privateDir(dir){
  const s=fs.lstatSync(dir);
  if(!s.isDirectory()||(s.mode&0o077))throw Error('Unsafe journal directory');
}
function daily(dir,days,visit){
  if(!fs.existsSync(dir))return;
  privateDir(dir);
  for(const d of [...days].sort()){
    const f=path.join(dir,d+'.jsonl');
    if(fs.existsSync(f))for(const row of rows(snapshot(f,33554432)))visit(row);
  }
}
function history(data,trades){
  const days=new Set(),ids=new Set(),keys=new Set(),obs=[],tape=new Map();
  for(const {entry:e} of trades){
    days.add(day(e.at));days.add(day(e.at-3700000));
    ids.add(e.id);keys.add(issue(e.id));
  }
  daily(path.join(data,'b53-observations'),days,r=>{
    if(r.schema===1&&Number.isSafeInteger(r.atMs)&&(ids.has(r.id)||keys.has(r.key)))obs.push(r);
  });
  daily(path.join(data,'market-tape'),days,r=>{
    if(!Number.isSafeInteger(r.minute)||!Array.isArray(r.bars))throw Error('Malformed tape');
    tape.set(r.minute,tape.has(r.minute)?null:r.bars.filter(b=>keys.has(b.key)));
  });
  return {obs,tape};
}
function activity(tape,key,t){
  const end=Math.floor(t/minute),bars=[];
  let gaps=0;
  for(let m=end-10;m<end;m++){
    const a=tape.get(m)?.filter(b=>b.key===key);
    if(!a||a.length>1){gaps++;continue;}
    if(!a.length)continue;
    const b=a[0];
    if(b.minute!==m||Math.floor(b.at/minute)!==m||!Number.isSafeInteger(b.swaps)||b.swaps<1||
       ![b.price,b.volume].every(x=>Number.isFinite(x)&&x>0)){gaps++;continue;}
    bars.push(b);
  }
  if(gaps)return {missingOrInvalidMinutes:gaps};
  const count=recent=>sum(bars.filter(b=>(b.minute>=end-5)===recent).map(b=>b.swaps));
  return {missingOrInvalidMinutes:0,activeMinutes:bars.length,previous5:count(false),last5:count(true),
    swapDelta:count(true)-count(false),volume10XRP:sum(bars.map(b=>b.volume)),
    observedMove10Pct:bars.length>=2?100*(bars.at(-1).price/bars[0].price-1):null};
}
function features(e,{obs,tape}){
  const key=issue(e.id),matches=obs.filter(r=>r.id===e.id&&r.atMs<=e.at);
  const w=matches.filter(r=>r.type==='watch'),d=matches.filter(r=>r.type==='decision');
  if(w.length!==1||d.length!==1)return {join:'missing_or_ambiguous'};
  const s=w[0].signal,r=d[0].result,q=s?.signalQuote,t=s?.signalAtMs,h=e.quote.observedAtMs;
  if(s?.signalId!==e.id||s.rawCurrency+':'+s.issuer!==key||!Number.isSafeInteger(t)||
    !(t<=w[0].atMs&&w[0].atMs<=h&&h<=d[0].atMs&&h>t&&h-t<=90000)||
    !['source','observedAtMs','poolXRP','poolTokens','tradingFeeUnits'].every(k=>d[0].entry?.[k]===e.quote[k])||
    q?.source!=='amm'||!(q.observedAtMs<=t&&t-q.observedAtMs<=15000)||
    r?.status!=='eligible'||r.atMs!==h||!(r.lastInflowAtMs>=t&&r.lastInflowAtMs<=h)||
    ![q.poolXRP,q.poolTokens,r.inflowXRP,r.distinctInflowTransactions].every(n=>Number.isFinite(n)&&n>0)||
    !Number.isFinite(r.outflowXRP)||r.outflowXRP<0)return {join:'mismatch'};
  const prior=obs.filter(a=>a.type==='attempt'&&a.key===key&&a.id!==e.id&&a.atMs<t&&
    a.signalAtMs>=t-60*minute&&a.signalAtMs<=a.atMs);
  return {join:'exact',source:s.source,signalUTC:iso(t),poolXRP:q.poolXRP,
    confirmationSec:(h-t)/1000,transactions:r.distinctInflowTransactions,
    inflowsPerMin:r.distinctInflowTransactions*minute/(h-t),lastInflowAgeSec:(h-r.lastInflowAtMs)/1000,
    buyXRP:r.inflowXRP,sellXRP:r.outflowXRP,buyPoolPct:100*r.inflowXRP/q.poolXRP,
    netPoolPct:100*(r.inflowXRP-r.outflowXRP)/q.poolXRP,sellBuyPct:100*r.outflowXRP/r.inflowXRP,
    confirmationMovePct:100*((e.quote.poolXRP/e.quote.poolTokens)/(q.poolXRP/q.poolTokens)-1),
    retries:matches.filter(a=>a.type==='retry'&&a.atMs<=h).length,
    priorMomentum60:prior.filter(a=>a.source==='momentum_seen').length,
    priorBursts60:prior.filter(a=>a.source==='burst_seen').length,
    ...activity(tape,key,t)};
}
// Value the unsold fraction at each observed quote before applying that row's action.
function paths(ledger){
  let entry,prev,out,last;
  const trades=[];
  for(const r of ledger){
    if(r.kind==='skip')continue;
    if(r.kind==='entry'){
      entry=r;last=r.quote.observedAtMs;
      out={marks:0,missing:0,halves:0,maxGapSec:0,peakNetXRP:-Infinity,lowNetXRP:Infinity};
    }else if(r.kind==='missing')out.missing++;
    else{
      const t=r.quote.observedAtMs;
      const net=prev.received+sell(prev.tokens*prev.left,r.quote)-prev.cost*1.01;
      out.maxGapSec=Math.max(out.maxGapSec,(t-last)/1000);
      last=t;out.marks++;
      if(r.action==='half')out.halves++;
      if(net>out.peakNetXRP){
        out.peakNetXRP=net;out.minutesToPeak=(t-entry.quote.observedAtMs)/minute;
      }
      out.lowNetXRP=Math.min(out.lowNetXRP,net);
      if(r.profitXRP!==undefined){
        if(Math.abs(net-r.profitXRP)>1e-8)throw Error('Exit reconciliation failed');
        trades.push({entry,close:r.at,outcome:{...out,exit:r.action,netXRP:r.profitXRP,
          minutesHeld:(t-entry.quote.observedAtMs)/minute,givebackXRP:out.peakNetXRP-net,
          retainedPct:out.peakNetXRP>0?100*net/out.peakNetXRP:null}});
      }
    }
    prev=r.position;
  }
  return trades;
}
function summary(a){
  const totals=new Map();
  for(const t of a)totals.set(t.key,(totals.get(t.key)||0)+t.outcome.netXRP);
  const net=sum([...totals.values()]);
  return {n:a.length,wins:a.filter(t=>t.outcome.netXRP>0).length,issues:totals.size,
    netXRP:a.length?net:null,exBestXRP:totals.size>1?net-Math.max(...totals.values()):null,
    exact:a.filter(t=>t.before.join==='exact').length};
}
function compare(a){
  const result=summary(a);
  for(const [section,fields] of Object.entries({
    before:'poolXRP confirmationSec transactions inflowsPerMin buyPoolPct netPoolPct sellBuyPct priorMomentum60 priorBursts60 swapDelta observedMove10Pct confirmationMovePct',
    outcome:'peakNetXRP minutesToPeak retainedPct givebackXRP netXRP'
  })){
    result[section]={};
    for(const field of fields.split(' ')){
      const v=a.map(t=>t[section][field]).filter(Number.isFinite).sort((x,y)=>x-y),n=v.length;
      result[section][field]=[n,n?(v[(n-1)>>1]+v[n>>1])/2:null];
    }
  }
  return result;
}
function verifiedLedger(root,clock=Date.now){
  const data=path.join(root,'data');
  if(!fs.lstatSync(data).isDirectory())throw Error('Unsafe data folder');
  privateDir(path.join(data,'b7-shadow'));
  const raw=snapshot(path.join(data,'b7-shadow','portfolio.jsonl'),33554432);
  const ledger=rows(raw),now=clock();
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'b73-'));
  try{
    const dir=path.join(tmp,'data','b7-shadow');
    fs.mkdirSync(dir,{recursive:true,mode:0o700});
    fs.writeFileSync(path.join(dir,'portfolio.jsonl'),raw,{mode:0o600});
    const {B7Paper}=require(path.resolve('dist/research/b7Paper.js'));
    new B7Paper(tmp,{now:()=>now,allowed:()=>true,tagged:()=>false});
  }finally{fs.rmSync(tmp,{recursive:true,force:true});}
  return {ledger,now,data};
}
function report(root,clock=Date.now){
  const {ledger,now,data}=verifiedLedger(root,clock);
  const trades=paths(ledger),hist=history(data,trades);
  const detail=trades.map(({entry:e,close,outcome})=>({
    ...label(e.id),key:issue(e.id),entryUTC:iso(e.at),costXRP:e.position.cost,
    cohort:close<=cutoff?'original':e.at<=cutoff?'carry':'later',
    before:features(e,hist),outcome
  }));
  const original=detail.filter(t=>t.cohort==='original');
  const target=t=>focus.includes(t.key),won=t=>t.outcome.netXRP>0;
  const last=ledger.at(-1);
  const cash=(last?.cashXRP??initial)+(last?.position?last.position.cost*1.01-last.position.received:0);
  if(Math.abs(cash-initial-sum(detail.map(t=>t.outcome.netXRP)))>1e-7)throw Error('Cash mismatch');
  return {simulationOnly:true,asOf:iso(now),cutoffUTC:iso(cutoff),openExcluded:last?.position?.id??null,
    skipped:ledger.filter(r=>r.kind==='skip').length,lifetime:summary(detail),original:summary(original),
    afterCutoff:summary(detail.filter(t=>t.cohort==='later')),carry:summary(detail.filter(t=>t.cohort==='carry')),
    originalWithoutBoth:summary(original.filter(t=>!target(t))),
    originalByFocus:focus.map(key=>({...label(key),...summary(original.filter(t=>t.key===key))})),
    originalMediansNThenValue:{
      focusWins:compare(original.filter(t=>target(t)&&won(t))),
      otherWins:compare(original.filter(t=>!target(t)&&won(t))),
      nonWins:compare(original.filter(t=>!won(t)))},detail};
}
module.exports={report,focus,cutoff,verifiedLedger,sell,issue,label,privateDir,daily,features,history};
if(require.main===module){
  for(const [k,v] of Object.entries(report(process.cwd()))){
    for(const item of k==='detail'?v:[v])console.log(k,JSON.stringify(item,(_,x)=>typeof x==='number'?+x.toFixed(6):x));
  }
}
