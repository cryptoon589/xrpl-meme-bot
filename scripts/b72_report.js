'use strict';
// Run from the active B7.1 root. Replay only a private copy. No RPC or orders.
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
function report(root,backup,clock=Date.now){
  const data=path.join(root,'data');
  const raw=snapshot(path.join(data,'b7-shadow','portfolio.jsonl'),33554432);
  const before=snapshot(backup,33554432);
  if(!before||!raw.startsWith(before))throw Error('Invalid upgrade history boundary');
  const split=rows(before).length,ledger=rows(raw),now=clock();
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'b72-'));
  try{
    const dir=path.join(tmp,'data','b7-shadow');
    fs.mkdirSync(dir,{recursive:true,mode:0o700});
    fs.writeFileSync(path.join(dir,'portfolio.jsonl'),raw,{mode:0o600});
    const {B7Paper}=require(path.resolve('dist/research/b7Paper.js'));
    new B7Paper(tmp,{now:()=>now,allowed:()=>true,tagged:()=>false});
  }finally{fs.rmSync(tmp,{recursive:true,force:true});}
  const closed=[],sales=[],byIssue=new Map(),samples=[[],[]],missing=[0,0];
  let prev=null,entry=null,trigger=null,mark=null,high=initial,maxDD=0,maxDDpct=0,skips=0;
  for(const [i,r] of ledger.entries()){
    if(r.kind==='skip'){skips++;continue;}
    if(r.kind==='entry')entry=r;
    else {
      const period=Number(i>=split);
      samples[period].push((r.at-prev.next)/1000);
      if(r.kind==='missing')missing[period]++;
    }
    if(r.action.startsWith('trigger_'))trigger=r;
    if(r.action==='half'||r.profitXRP!==undefined){
      if(trigger){
        const tokens=prev.tokens*(r.action==='half'?0.5:prev.left);
        sales.push({...label(r.id),action:r.action,triggerUTC:iso(trigger.at),
          delaySec:(r.at-trigger.at)/1000,fillMinusTriggerXRP:sell(tokens,r.quote)-sell(tokens,trigger.quote)});
        trigger=null;
      }
    }
    if(r.profitXRP!==undefined){
      const key=issue(r.id);
      byIssue.set(key,(byIssue.get(key)||0)+r.profitXRP);
      closed.push({entry,profit:r.profitXRP});
    }
    prev=r.position;
    mark=r.quote||null;
    if(!prev||mark){
      const v=r.cashXRP+(prev?sell(prev.tokens*prev.left,mark):0);
      high=Math.max(high,v);
      maxDD=Math.max(maxDD,high-v);
      maxDDpct=Math.max(maxDDpct,100*(high-v)/high);
    }
  }
  const cash=ledger.at(-1).cashXRP,profit=closed.map(c=>c.profit);
  const realized=sum(profit),loss=-sum(profit.filter(x=>x<0)),wins=profit.filter(x=>x>0);
  const age=prev&&mark?(now-mark.observedAtMs)/1000:null;
  const remaining=prev?(age!==null&&age<=180&&now<=prev.next?sell(prev.tokens*prev.left,mark):null):0;
  const equity=remaining===null?null:cash+remaining;
  const stats=i=>({checks:samples[i].length,missing:missing[i],late30s:samples[i].filter(v=>v>=30).length,
    worstDelaySec:samples[i].length?Math.max(...samples[i]):null});
  // Same entries, independently matched by horizon. No fill substitution.
  const wanted=new Map(closed.map(c=>[c.entry.id,c]));
  const folder=path.join(data,'b53-observations');
  const horizons=[30,60,240],pairs={};
  for(const h of horizons)pairs[h]=new Map();
  for(const f of fs.readdirSync(folder).filter(n=>/^\d{4}-\d\d-\d\d\.jsonl$/.test(n))){
    for(const r of rows(snapshot(path.join(folder,f),4194304))){
      const c=wanted.get(r.id);
      if(!c||r.type!=='estimate'||!horizons.includes(r.minutes)||r.decision!=='eligible')continue;
      const m=pairs[r.minutes],p=c.entry.position,q=r.quote;
      const due=p.entry.observedAtMs+r.minutes*60000;
      if(m.has(r.id)||r.due!==due||q.source!=='amm'||!Number.isSafeInteger(q.observedAtMs)||
        q.observedAtMs<due||q.observedAtMs>due+15000||q.observedAtMs>now||
        !Number.isFinite(q.poolXRP)||q.poolXRP<=0||!Number.isFinite(q.poolTokens)||q.poolTokens<=0||
        !Number.isInteger(q.tradingFeeUnits)||q.tradingFeeUnits<0||q.tradingFeeUnits>1000||
        r.tokens!==p.tokens||r.sizeXRP!==p.cost)throw Error('Invalid matched quote');
      m.set(r.id,{fixed:sell(p.tokens,q)-p.cost*1.01,actual:c.profit});
    }
  }
  const matched={};
  for(const h of horizons){
    const a=[...pairs[h].values()];
    matched[h]={paired:a.length,unpaired:closed.length-a.length,
      simulatedB7XRP:a.length?sum(a.map(v=>v.actual)):null,
      fixedXRP:a.length?sum(a.map(v=>v.fixed)):null};
  }
  return {simulationOnly:true,asOfUTC:iso(now),events:ledger.length,backupEvents:split,
    closed:profit.length,positive:wins.length,skips,cashXRP:cash,realizedXRP:realized,
    estimatedEquityXRP:equity,openTradeNetIncludingPartialsXRP:prev&&equity!==null?equity-initial-realized:null,
    open:prev?{...label(prev.id),fraction:prev.left,quoteAgeSec:age,overdueSec:Math.max(0,(now-prev.next)/1000),pending:prev.pending}:null,
    sampledMaxDrawdownXRP:maxDD,sampledMaxDrawdownPct:maxDDpct,
    expectancyXRP:profit.length?realized/profit.length:null,profitFactor:loss?sum(wins)/loss:null,
    excludingBestIssueXRP:byIssue.size>1?realized-Math.max(...byIssue.values()):null,
    byIssue:[...byIssue].map(([key,netXRP])=>({...label(key),netXRP})),
    monitoring:{before:stats(0),after:stats(1)},triggeredSales:sales,matchedMinutes:matched};
}
module.exports={report};
if(require.main===module)console.log(JSON.stringify(report(process.cwd(),process.argv[2]),
  (_,v)=>typeof v==='number'?Number(v.toFixed(6)):v,2));
