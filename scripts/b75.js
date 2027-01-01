'use strict';
// Forward-only, deterministic journal consumer. No credentials, network, DB or bot hooks.
const path=require('node:path'),fs=require('node:fs');
const {verifiedLedger,privateDir,daily,history,features,issue,sell}=require('./b73');
const {model,totals,split}=require('./b74');
const M=60000,startCash=92.358540,iso=t=>new Date(t).toISOString();
const inc=(obj,k)=>{obj[k]=(obj[k]||0)+1;};
const finite=Number.isFinite;
function quote(q){
  return q?.source==='amm'&&Number.isSafeInteger(q.observedAtMs)&&
    [q.poolXRP,q.poolTokens].every(x=>finite(x)&&x>0)&&
    Number.isInteger(q.tradingFeeUnits)&&q.tradingFeeUnits>=0&&q.tradingFeeUnits<=1000;
}
function same(a,b){
  return quote(a)&&quote(b)&&['poolXRP','poolTokens','tradingFeeUnits','observedAtMs'].every(k=>a[k]===b[k]);
}
function signals(ledger,obs,tape,now){
  const byId=new Map(),audit={},out=[];
  for(const r of obs){
    if(r.schema!==1||!Number.isSafeInteger(r.atMs))throw Error('Invalid observation');
    if(r.atMs>now||typeof r.id!=='string'||r.id.split(':')[3]!=='B')continue;
    if(!byId.has(r.id))byId.set(r.id,[]);
    byId.get(r.id).push(r);
    if(r.atMs>=split&&['watch','expired','decision'].includes(r.type))inc(audit,r.type);
  }
  const seen=new Set();
  for(const r of ledger){
    if(r.kind!=='entry'&&r.kind!=='skip')continue;
    if(r.at<split){if(r.kind==='entry'&&r.position)inc(audit,'preStartEntries');continue;}
    const id=r.id,rows=byId.get(id)||[],ds=rows.filter(x=>x.type==='decision'&&x.atMs<=r.at);
    if(seen.has(id))throw Error('Duplicate B7 admission');
    seen.add(id);
    const d=ds[0],t=r.quote.observedAtMs;
    if(t<split){inc(audit,'boundaryExcluded');continue;}
    const matched=ds.length===1&&d.result?.status==='eligible'&&d.atMs>=t&&same(d.entry,r.quote);
    const f=matched?features(r,{obs:rows,tape}):{join:'mismatch'};
    const group=model(f);
    inc(audit,group);
    if(!matched)inc(audit,'unmatchedDecision');
    if(r.kind==='skip')inc(audit,'baselineSkipped');
    out.push({id,key:issue(id),at:r.at,entry:r,marks:[],group,delta:f.swapDelta??null,
      rows:matched?rows:[],size:Math.min(5,r.quote.poolXRP*.001)});
  }
  const index=new Map(out.map(c=>[c.id,c]));
  for(const r of ledger)if(['mark','missing'].includes(r.kind))index.get(r.id)?.marks.push(r);
  for(const [id,a] of byId)if(!seen.has(id)&&a.some(r=>r.type==='decision'&&r.atMs>=split&&r.result?.status==='eligible'))
    inc(audit,'eligibleWithoutB7Record');
  return {out,audit};
}
function sample(c,n){
  const due=c.entry.quote.observedAtMs+n*M;
  const a=c.rows.filter(x=>x.minutes===n&&['estimate','missing'].includes(x.type));
  if(a.length>1)throw Error('Ambiguous estimate for '+c.id);
  const r=a[0],q=r?.quote;
  if(r?.type!=='estimate'||r.decision!=='eligible'||r.due!==due||!quote(q)||
    q.observedAtMs<due||q.observedAtMs>r.atMs||r.atMs>due+15000||q.observedAtMs<=c.at)return null;
  return r;
}
function fixed(c,delay){
  const t=c.entry.quote.observedAtMs,entry=delay?sample(c,1):c.entry;
  if(!entry)return {at:t+M+15000,reason:'noEntryQuote',cancel:true};
  const exit=sample(c,60),q=entry.quote,x=c.size*(1-q.tradingFeeUnits/100000);
  const tokens=q.poolTokens*(x/(q.poolXRP+x));
  if(!exit)return {at:t+60*M+15000,reason:'no60mQuote',buyAt:entry.atMs??c.at};
  return {at:exit.atMs,reason:'fixed60',buyAt:entry.atMs??c.at,
    net:sell(tokens,exit.quote)-c.size*1.01,delayMs:exit.quote.observedAtMs-t-60*M};
}
// Use only the actual B7 position stream for dynamic exits. Never substitute another issuer's path.
function dynamic(c,protect){
  const deadline=c.entry.quote.observedAtMs+244*M;
  if(c.entry.kind==='skip')return {at:deadline,reason:'noDynamicPath'};
  let prev=c.entry.position,armed=false,trigger=null,missing=0,partial=0;
  let last=c.entry.quote.observedAtMs;
  for(const r of c.marks){
    if(r.at>deadline)break;
    if(trigger!==null&&r.at>trigger+4*M)
      return {at:trigger+4*M,reason:'protectionTimeout',partial,missing};
    if(protect&&r.at-last>4*M)return {at:deadline,reason:'monitorGap',partial,missing:missing+1};
    last=r.at;
    if(r.kind==='missing'){
      missing++;
      if(protect)return {at:deadline,reason:'monitorGap',partial,missing};
      prev=r.position;continue;
    }
    const value=prev.received+sell(prev.tokens*prev.left,r.quote)-c.size*1.01;
    if(trigger!==null&&r.quote.observedAtMs>=trigger+5000){
      return {at:r.at,reason:'protected',net:value,delayMs:r.at-trigger,missing};
    }
    if(r.profitXRP!==undefined)return {at:r.at,reason:r.action,net:r.profitXRP,missing};
    if(protect&&trigger===null&&armed&&value<=.02*c.size)trigger=r.at;
    if(value>=.04*c.size)armed=true;
    prev=r.position;partial=prev.received;
  }
  if(trigger!==null&&trigger+4*M<=deadline)return {at:trigger+4*M,reason:'protectionTimeout',partial,missing};
  return {at:deadline,reason:'noDynamicClose',partial,missing};
}
function stats(a){
  const s=totals(a);
  const gains=a.reduce((x,r)=>x+Math.max(0,r.net),0),loss=a.reduce((x,r)=>x+Math.max(0,-r.net),0);
  return {...s,profitFactor:loss?gains/loss:null,winRatePct:a.length?100*s.wins/a.length:null};
}
// Reserve one slot from the decision. Future prices never participate in choosing candidates.
function portfolio(candidates,rule,now){
  let cash=startCash,high=cash,dd=0,open=null,admitted=0;
  const skips={},reasons={},closed=[];
  function settle(at){
    if(!open||open.sale.at>at)return;
    const {c,sale}=open;
    open=null;
    if(sale.cancel){inc(skips,sale.reason);return;}
    const priced=finite(sale.net),net=priced?sale.net:(sale.partial||0)-c.size*1.01-.001;
    if(!finite(net))throw Error('Bad net');
    cash+=net;high=Math.max(high,cash);dd=Math.max(dd,high-cash);
    inc(reasons,sale.reason);
    closed.push({id:c.id,key:c.key,delta:c.delta,net,priced,reason:sale.reason,at:sale.at,
      monitorMissing:sale.missing||0,delayMs:sale.delayMs});
  }
  for(const c of candidates){
    if(c.at>now)continue;
    // Equal timestamps retain the occupied slot conservatively.
    settle(c.at-1);
    if(open){inc(skips,'occupied');continue;}
    if(c.size*1.01>cash){inc(skips,'cash');continue;}
    const sale=rule==='fixed60'||rule==='delayed60'?fixed(c,rule==='delayed60'):dynamic(c,rule==='protected');
    if(sale.at<=c.at)throw Error('Noncausal exit');
    open={c,sale};admitted++;
  }
  settle(now);
  const priced=closed.filter(x=>x.priced);
  const weekly={};
  for(const x of closed){
    const week=iso(split+Math.floor((x.at-split)/(7*1440*M))*7*1440*M).slice(0,10);
    const w=weekly[week]??={priced:0,unpriced:0,stressNetXRP:0};
    w[x.priced?'priced':'unpriced']++;
    w.stressNetXRP+=x.net;
  }
  const held=open?open.c.size*1.01:0;
  const summary={admitted,skips,reasons,weekly,open:open?{id:open.c.id,
    pendingEntry:rule==='delayed60'&&(open.sale.cancel||open.sale.buyAt>now)}:null,
    availableAfterReserve:cash-held,settledCash:cash,maxSettledDrawdownXRP:dd,
    unpriced:closed.length-priced.length,missingChecks:closed.reduce((s,x)=>s+x.monitorMissing,0),
    stressed:stats(closed),priced:stats(priced),distinctIssuers:new Set(priced.map(x=>x.key.split(':')[1])).size};
  return {closed,summary};
}
function paired(a,b){
  const right=new Map(b.filter(x=>x.priced).map(x=>[x.id,x]));
  const left=a.filter(x=>x.priced&&right.has(x.id)),other=left.map(x=>right.get(x.id));
  return {matched:left.length,leftOnlyOrUnpriced:a.length-left.length,rightOnlyOrUnpriced:b.length-left.length,
    left:totals(left),right:totals(other),delta:left.length?totals(other).net-totals(left).net:null};
}
function simulate(candidates,now){
  const result={};
  for(const group of ['A','B','C']){
    const a=candidates.filter(c=>group==='A'||c.group===group);
    const books={};
    for(const rule of ['dynamic','fixed60','delayed60','protected'])books[rule]=portfolio(a,rule,now);
    const {dynamic:d,fixed60:f,delayed60:l,protected:p}=books;
    const priced=f.closed.filter(x=>x.priced);
    result[group]={signals:a.length,books:Object.fromEntries(Object.entries(books).map(([k,b])=>[k,b.summary])),
      dynamicVs60:paired(d.closed,f.closed),immediateVsDelayed:paired(f.closed,l.closed),
      dynamicVsProtection:paired(d.closed,p.closed),
      fixed60Activity:{rising:stats(priced.filter(x=>x.delta>0)),flatOrFalling:stats(priced.filter(x=>x.delta!==null&&x.delta<=0)),
        unknown:priced.filter(x=>x.delta===null).length},
      exceptions:Object.entries(books).flatMap(([rule,b])=>b.closed.filter(x=>!x.priced||x.reason==='protected')
        .map(x=>({rule,...x})))};
  }
  return result;
}
function benchmark(ledger){
  const entries=new Set(),closed=[];
  for(const r of ledger){
    if(r.kind==='entry'&&r.quote.observedAtMs>=split)entries.add(r.id);
    if(entries.has(r.id)&&r.profitXRP!==undefined)closed.push({key:issue(r.id),net:r.profitXRP});
  }
  const id=ledger.at(-1)?.position?.id;
  return {entries:entries.size,closed:stats(closed),open:id??null,carryInOpen:!!id&&!entries.has(id)};
}
function report(root,clock=Date.now){
  const {ledger,data,now}=verifiedLedger(root,clock);
  const dir=path.join(data,'b53-observations');
  privateDir(dir);
  const days=fs.readdirSync(dir).filter(s=>/^\d{4}-\d\d-\d\d\.jsonl$/.test(s))
    .map(s=>s.slice(0,10)).filter(d=>d>=iso(split-86400000).slice(0,10)&&d<=iso(now).slice(0,10));
  const obs=[];
  daily(dir,days,r=>{if(r.id?.split(':')[3]==='B')obs.push(r);});
  const wanted=ledger.filter(e=>['entry','skip'].includes(e.kind)&&e.at>=split).map(entry=>({entry}));
  const {tape}=history(data,wanted);
  const {out,audit}=signals(ledger,obs,tape,now);
  return {simulationOnly:true,from:iso(split),asOf:iso(now),phase:now<split?'before_start':'forward',
    initialEachXRP:startCash,audit,existingB7:benchmark(ledger),...simulate(out,now)};
}
module.exports={signals,simulate,portfolio,report,dynamic,paired,fixed};
if(require.main===module){
  const r=report(process.cwd());
  for(const [k,v] of Object.entries(r)){
    const value=v?.signals===0?{signals:0}:v;
    if(k==='audit'&&!Object.keys(v).length)console.log('No forward observations yet');
    console.log(k,JSON.stringify(value,(_,x)=>typeof x==='number'?+x.toFixed(6):
      x?.n===0?{n:0}:x?.matched===0?{matched:0,leftOnlyOrUnpriced:x.leftOnlyOrUnpriced,rightOnlyOrUnpriced:x.rightOnlyOrUnpriced}:x));
  }
}
