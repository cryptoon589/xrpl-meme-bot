'use strict';
// Offline only. No bot, RPC, database or transaction submission.
const fs=require('node:fs'),path=require('node:path');
const {verifiedLedger,sell,issue,label,privateDir,daily,features,history,focus}=require('./b73');
const M=60000,split=Date.parse('2027-01-02T00:00:00Z');
const sum=a=>a.reduce((s,x)=>s+x,0);
const count=(a,k)=>{a[k]=(a[k]||0)+1;};
function model(f){
  if(f.join!=='exact'||f.missingOrInvalidMinutes!==0)return 'unknown';
  if(![f.confirmationMovePct,f.sellBuyPct,f.last5,f.previous5,f.activeMinutes,
      f.netPoolPct,f.buyXRP].every(Number.isFinite))return 'unknown';
  if(f.confirmationMovePct<0||f.confirmationMovePct>5||f.sellBuyPct>25||
     (f.observedMove10Pct!==null&&f.observedMove10Pct>10))return 'guard';
  const swaps=f.last5+f.previous5;
  if(swaps>=10&&f.activeMinutes>=3&&f.netPoolPct>=.2)return 'B';
  if(swaps<=2&&f.buyXRP>=500&&f.netPoolPct>=.5)return 'C';
  return 'other';
}
function totals(a){
  const issues=new Map();
  for(const {key,net} of a)issues.set(key,(issues.get(key)||0)+net);
  const net=sum(a.map(x=>x.net)),rest=a.filter(x=>!focus.includes(x.key));
  return {n:a.length,issues:issues.size,wins:a.filter(x=>x.net>0).length,
    net:a.length?net:null,perTrade:a.length?net/a.length:null,
    exBest:issues.size>1?net-Math.max(...issues.values()):null,
    exBothN:rest.length,exBoth:rest.length?sum(rest.map(x=>x.net)):null};
}
// Overlay on the original position. No new entries when the alternate exit frees cash.
function protect(entry,marks){
  let armed=false,trigger=null,prev=entry.position;
  for(const r of marks){
    if(r.kind==='missing')return {status:'gap'};
    const t=r.quote.observedAtMs;
    const net=prev.received+sell(prev.left*prev.tokens,r.quote)-prev.cost*1.01;
    if(trigger!==null){
      if(t-trigger>240000)return {status:'late'};
      if(t-trigger>=5000)return {status:'filled',net,delaySec:(t-trigger)/1000};
    }
    if(r.profitXRP!==undefined)return {status:'baseline',net:r.profitXRP};
    if(trigger===null&&armed&&net<=.02*prev.cost)trigger=r.at;
    if(net>=.04*prev.cost)armed=true;
    prev=r.position;
  }
  return {status:'open'};
}
function actual(ledger,h){
  const a=[];
  let entry,marks;
  for(const r of ledger){
    if(r.kind==='skip')continue;
    if(r.kind==='entry'){entry=r;marks=[];continue;}
    marks.push(r);
    if(r.profitXRP===undefined)continue;
    const f=features(entry,h);
    a.push({key:issue(entry.id),at:entry.at,net:r.profitXRP,group:model(f),
      overlay:protect(entry,marks),delta:f.swapDelta??null});
  }
  return a;
}
function actualStats(a){
  const paired=a.filter(x=>Number.isFinite(x.overlay.net)),status={};
  for(const x of a)count(status,x.overlay.status);
  return {baseline:totals(a),status,pairedBase:totals(paired),
    protection:totals(paired.map(x=>({...x,net:x.overlay.net})))};
}
function valid(q){
  return q?.source==='amm'&&Number.isSafeInteger(q.observedAtMs)&&
    [q.poolXRP,q.poolTokens].every(x=>Number.isFinite(x)&&x>0)&&
    Number.isInteger(q.tradingFeeUnits)&&q.tradingFeeUnits>=0&&q.tradingFeeUnits<=1000;
}
function endpoint(rows,d,m){
  const matches=rows.filter(r=>r.minutes===m&&['estimate','missing'].includes(r.type));
  if(matches.length!==1)return null;
  const r=matches[0],q=r.quote,due=d.entry.observedAtMs+m*M;
  return r.type==='estimate'&&r.decision===d.result.status&&r.due===due&&valid(q)&&
    q.observedAtMs>=due&&q.observedAtMs<=due+15000&&q.observedAtMs<=r.atMs&&
    q.observedAtMs>d.atMs?q:null;
}
function liquidation(buy,exit,size){
  const input=size*(1-buy.tradingFeeUnits/100000);
  return sell(buy.poolTokens*(input/(buy.poolXRP+input)),exit)-size*1.01;
}
function candidates(obs,tape,now){
  const groups=new Map(),counts={};
  for(const r of obs){
    if(!Number.isSafeInteger(r.atMs)||r.schema!==1)throw Error('Bad observation');
    if(r.atMs>now)continue;
    if(r.type==='skip'&&r.lane==='B')count(counts,'skippedBeforeWatch');
    if(typeof r.id!=='string'||r.id.split(':')[3]!=='B')continue;
    if(!groups.has(r.id))groups.set(r.id,[]);
    groups.get(r.id).push(r);
  }
  const rows=[];
  for(const [id,a] of groups){
    const w=a.filter(r=>r.type==='watch'),ds=a.filter(r=>r.type==='decision');
    if(w.length!==1||ds.length>1){count(counts,'orphanOrDuplicate');continue;}
    count(counts,'watched');
    if(!ds.length){
      const expired=a.find(r=>r.type==='expired');
      if(expired)count(counts,'expired/'+expired.reason);
      count(counts,a.some(r=>r.type==='expired')?'expired':a.some(r=>r.type==='missing')?'missing':'unresolved');
      continue;
    }
    const d=ds[0],q=d.entry,status=d.result?.status;
    if(!['eligible','rejected'].includes(status)||!valid(q)||d.atMs-q.observedAtMs>15000||
      q.observedAtMs>d.atMs||d.result.atMs!==q.observedAtMs||w[0].atMs>q.observedAtMs||
      w[0].signal?.signalId!==id||issue(id)!==w[0].signal.rawCurrency+':'+w[0].signal.issuer){
      count(counts,'unusableDecision');continue;
    }
    count(counts,status);
    const f=features({at:d.atMs,id,quote:q},{obs:a,tape});
    if(status==='eligible'&&f.join!=='exact')count(counts,'unmatchedEligible');
    const size=Math.min(5,q.poolXRP*.001);
    const row={at:d.atMs,key:issue(id),group:status==='rejected'?'rejected':model(f),size,
      delta:f.swapDelta??null};
    const buy=endpoint(a,d,1),exit=endpoint(a,d,60);
    if(now<q.observedAtMs+60*M+15000)row.status='pending';
    else{
      row.status=!buy?'missingDelayQuote':!exit?'missingExit':'paired';
      if(exit)row.net=liquidation(q,exit,size);
      if(buy&&exit)row.delayed=liquidation(buy,exit,size);
    }
    rows.push(row);
  }
  return {counts,rows};
}
function fixed(a){
  const mature=a.filter(x=>x.status!=='pending'),priced=mature.filter(x=>Number.isFinite(x.net));
  const paired=priced.filter(x=>Number.isFinite(x.delayed));
  const missing=mature.filter(x=>!Number.isFinite(x.net));
  return {candidates:a.length,pending:a.length-mature.length,missingExit:missing.length,
    missingDelay:mature.filter(x=>x.status==='missingDelayQuote').length,
    atConfirmation:totals(priced),fullLossIfExitMissing:mature.length?
      sum(mature.map(x=>x.net??(-1.01*x.size-.001))):null,
    pairedImmediate:totals(paired),pairedOneMinuteLater:totals(paired.map(x=>({...x,net:x.delayed})))};
}
function compare(a,fn){
  const eligible=a.filter(x=>x.group!=='rejected'),counts={};
  for(const x of a)count(counts,x.group);
  const active=eligible.filter(x=>x.group==='B');
  return {counts,activitySplit:{
    rising:totals(active.filter(x=>x.delta>0&&Number.isFinite(x.net))),
    flatOrFalling:totals(active.filter(x=>x.delta<=0&&Number.isFinite(x.net)))},
    A:fn(eligible),B:fn(a.filter(x=>x.group==='B')),C:fn(a.filter(x=>x.group==='C')),
    BplusC:fn(a.filter(x=>['B','C'].includes(x.group))),
    ...(fn===fixed?{rejectedControl:fn(a.filter(x=>x.group==='rejected'))}:{})};
}
function report(root,clock=Date.now){
  const {ledger,now,data}=verifiedLedger(root,clock);
  const dir=path.join(data,'b53-observations');
  privateDir(dir);
  const days=fs.readdirSync(dir).filter(s=>/^\d{4}-\d\d-\d\d\.jsonl$/.test(s)).map(s=>s.slice(0,10));
  const obs=[];
  daily(dir,days,r=>{if(r.lane==='B'||r.id?.split(':')[3]==='B')obs.push(r);});
  const inputs=ledger.filter(e=>e.kind==='entry').map(entry=>({entry}));
  for(const r of obs)if(r.type==='decision'&&r.atMs<=now)inputs.push({entry:{id:r.id,at:r.atMs}});
  const {tape}=history(data,inputs);
  const closed=actual(ledger,{obs,tape}),all=candidates(obs,tape,now);
  const out={simulationOnly:true,asOf:new Date(now).toISOString(),forwardFrom:new Date(split).toISOString(),
    openExcluded:ledger.at(-1)?.position?.id??null,capacitySkips:ledger.filter(r=>r.kind==='skip').length,
    journal:all.counts,tradeDetail:closed.map(r=>({...label(r.key),entry:new Date(r.at).toISOString(),
      group:r.group,swapDelta:r.delta,net:r.net,overlay:r.overlay}))};
  for(const name of ['exploratory','forward']){
    const pick=x=>(x.at>=split)===(name==='forward');
    out[name]={closedB7:compare(closed.filter(pick),actualStats),
      repeatCandidates60m:compare(all.rows.filter(pick),fixed)};
  }
  return out;
}
module.exports={model,protect,actual,compare,fixed,report,split,candidates,totals};
if(require.main===module){
  const out=report(process.cwd());
  for(const [k,v] of Object.entries(out)){
    console.log(k,JSON.stringify(v,(_,x)=>typeof x==='number'?+x.toFixed(6):
      x?.n===0?{n:0}:x?.candidates===0?{candidates:0}:x?.baseline?.n===0?{baseline:{n:0}}:x));
  }
}
