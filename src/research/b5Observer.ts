import type { B7Paper } from './b7Paper';
import fs from 'node:fs';
import path from 'node:path';
import { B4EarlyFlowProbe, B4_RULES, B4Quote, B4Signal } from './b4EarlyFlowProbe';
import { parseXrpIssuedAmm } from '../market/parseIssuedAmm';
import type { ValidatedAmmFlow } from '../diagnostics/xrplAmmFlowEvidence';

const horizons=[1,5,15,30,60,240,1440];
type Signal=B4Signal & {signalId:string; smallPool?:boolean};
type Watch={signal:Signal; probe:B4EarlyFlowProbe; attempted:boolean; retries?:number; version:number};
type Track={id:string; entry:B4Quote; currency:string; issuer:string;
  decision:string; size:number; tokens:number; next:number; low:number|null; high:number|null};
export class ObservationBudget {
  busy=false;
  private recent?:{key:string;start:number;end:number;quote:B4Quote};
  remember(key:string,start:number,end:number,quote:B4Quote){
    this.recent={key,start,end,quote};
  }
  shared(key:string,due:number,now:number){
    const r=this.recent;
    return r&&r.key===key&&r.start>=due&&now>=r.end&&now-r.end<1500?r.quote:null;
  }
  next=0;
  starts:number[]=[];
  extra:number[]=[];
  reserveMonitor=false;
  monitors:number[]=[];
  ready(now:number,extra:boolean,monitor=false){
    this.starts=this.starts.filter(t=>now-t<3600000);
    this.extra=this.extra.filter(t=>now-t<3600000);
    this.monitors=this.monitors.filter(t=>now-t<3600000);
    if(this.busy||now<this.next||this.starts.length>=60)return false;
    if(monitor)return this.reserveMonitor;
    if(this.reserveMonitor&&this.starts.length-this.monitors.length>=36)return false;
    return !extra||this.extra.length<24;
  }
  begin(now:number,extra:boolean,monitor=false){
    this.busy=true;
    this.next=now+2000;
    this.starts.push(now);
    if(monitor)this.monitors.push(now);
    else if(extra)this.extra.push(now);
  }
}

export type Options={b7?:B7Paper; budget?:ObservationBudget; experiment?:boolean;
  onRecord?:(type:string,at:number,fields:Record<string,unknown>)=>void;
  permit?:(currency:string,issuer:string)=>boolean;allowed:()=>boolean; now?:()=>number;
  fetch:(currency:string,issuer:string)=>Promise<unknown>};

// Reserve estimates only. No issuer transfer fees, wallet constraints,
// network fees or guarantee that either leg would have filled.
function swap(input:number,x:number,y:number,fee:number){
  const net=input*(1-fee/100000);
  const amount=y*(net/(x+net));
  if(!Number.isFinite(amount)||amount<=0||amount>=y)throw Error('invalid estimate');
  return amount;
}

export class B5Observer {
  private watches=new Map<string,Watch>();
  private tracks=new Map<string,Track>();
  private budget:ObservationBudget;
  private stopped=false;

  private dir:string;
  private now:()=>number;
  constructor(root:string,private opts:Options){
    if(!opts.allowed())throw Error('B5 requires frozen flat PAPER');
    this.budget=opts.budget??new ObservationBudget();
    if(opts.b7)this.budget.reserveMonitor=true;
    this.now=opts.now||Date.now;
    const data=path.resolve(root,'data');
    this.dir=path.join(data,opts.experiment?'b53-observations':'b5-observations');
    for(const dir of [data,this.dir]){
      if(!fs.existsSync(dir))fs.mkdirSync(dir,{mode:0o700});
      const st=fs.lstatSync(dir);
      if(!st.isDirectory()||(dir===this.dir&&(st.mode&0o077)))throw Error('Unsafe B5 directory');
    }
    const recovered=this.restore();
    this.log('session',{recovery:'future exit samples only',recovered});
  }
  private restore(){
    const now=this.now();
    const completed=new Map<string,Set<number>>();
    let missed=0;
    for(const delta of [2,1,0]){
      const file=path.join(this.dir,new Date(now-delta*86400000).toISOString().slice(0,10)+'.jsonl');
      if(!fs.existsSync(file))continue;
      const st=fs.lstatSync(file);
      if(!st.isFile()||st.nlink!==1||(st.mode&0o077)||st.size>4194304)throw Error('Unsafe observation history');
      for(const line of fs.readFileSync(file,'utf8').split('\n')){
        if(!line)continue;
        const row=JSON.parse(line);
        if(row.schema!==1||!Number.isSafeInteger(row.atMs)||row.atMs>now)throw Error('Invalid observation history');
        if(row.type==='rpc'&&now-row.atMs<3600000){
          this.budget.starts.push(row.atMs);
          if(this.opts.experiment&&this.opts.b7&&row.purpose==='b7_monitor')
            this.budget.monitors.push(row.atMs);
          else if(this.opts.experiment)this.budget.extra.push(row.atMs);
          this.budget.next=Math.max(this.budget.next,row.atMs+2000);
        }
        if(row.type==='backoff')this.budget.next=Math.max(this.budget.next,row.atMs+120000);
        if(row.type==='decision'){
          const {id,entry,result}=row;
          if(!['eligible','rejected'].includes(result.status)||result.reason==='no_valid_confirmation_within_90s')continue;
          const [currency,issuer]=id.split(':');
          if(!/^(?:[A-Za-z0-9]{3}|[A-Fa-f0-9]{40})$/.test(currency)||
             !/^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(issuer)||entry.source!=='amm'||
             !Number.isSafeInteger(entry.observedAtMs)||entry.observedAtMs>row.atMs||
             !Number.isFinite(entry.poolXRP)||entry.poolXRP<=0||!Number.isFinite(entry.poolTokens)||entry.poolTokens<=0||
             !Number.isInteger(entry.tradingFeeUnits)||entry.tradingFeeUnits<0||entry.tradingFeeUnits>1000)
            throw Error('Invalid saved decision');
          if(now-entry.observedAtMs>86415000)continue;
          const size=this.opts.experiment?Math.min(5,0.001*entry.poolXRP):B4_RULES.sizeXRP;
          const tokens=swap(size,entry.poolXRP,entry.poolTokens,entry.tradingFeeUnits);
          this.tracks.set(id,{id,currency,issuer,entry,size,tokens,decision:result.status,next:0,low:null,high:null});
          completed.set(id,new Set());
        }
        const t=this.tracks.get(row.id);
        if(!t)continue;
        if(['estimate','missing','sampling'].includes(row.type)&&row.minutes!==undefined)
          completed.get(row.id)?.add(row.minutes);
        if(row.type==='estimate'){
          t.low=row.sampledLowPct;t.high=row.sampledHighPct;
        }
        if(row.type==='capacity')this.tracks.delete(row.id);
      }
    }
    for(const [id,t] of this.tracks){
      while(t.next<horizons.length){
        if(completed.get(id)?.has(horizons[t.next])){t.next++;continue;}
        if(this.target(t)>=now)break;
        this.log('missing',{id,minutes:horizons[t.next++],reason:'restart_gap'});missed++;
      }
      if(t.next===horizons.length)this.tracks.delete(id);
    }
    if(this.tracks.size>256)throw Error('Recovery capacity exceeded');
    return {tracks:this.tracks.size,missed};
  }
  protected log(type:string,fields:Record<string,unknown>){
    const atMs=this.now();
    const file=path.join(this.dir,new Date(atMs).toISOString().slice(0,10)+'.jsonl');
    const line=JSON.stringify({schema:1,type,atMs,...fields})+'\n';
    const f=fs.constants;
    const fd=fs.openSync(file,f.O_APPEND|f.O_CREAT|f.O_WRONLY|f.O_NOFOLLOW|f.O_NONBLOCK,0o600);
    try{
      const st=fs.fstatSync(fd);
      if(!st.isFile()||st.nlink!==1||(st.mode&0o077)||st.size+Buffer.byteLength(line)>4194304)
        throw Error('Unsafe or full B5 journal');
      if(fs.writeSync(fd,line)!==Buffer.byteLength(line))throw Error('short write');
    }finally{fs.closeSync(fd);}
    try{this.opts.onRecord?.(type,atMs,fields);}catch{ /* never disable baseline for an external listener */ }
  }
  protected safe(){
    if(!this.stopped&&!this.opts.allowed())this.stopped=true;
    return !this.stopped;
  }
  protected fail(){
    this.stopped=true;
    console.error(this.opts.experiment?'[B53] observer failure':'[B5] disabled after observer failure');
  }
  // Only receive successful B4 journal appends. No network work in this callback.
  accept(type:string,at:number,row:Record<string,unknown>){
    try{
      if(!['signal','validated_amm_flow'].includes(type)||!this.safe())return;
      const id=String(row.signalId);
      if(type==='signal'){
        if(this.watches.has(id)||this.tracks.has(id))return;
        if(this.watches.size>=128){this.log('capacity',{id});return;}
        const signal=row as unknown as Signal;
        this.watches.set(id,{signal,probe:new B4EarlyFlowProbe(signal,!!this.opts.experiment&&signal.smallPool===true),attempted:false,version:0});
        this.log('watch',{id,signal});
      }else {
        const w=this.watches.get(id);
        if(w?.probe.observeValidatedFlow(row as unknown as ValidatedAmmFlow,at))w.version++;
      }
    }catch{this.fail();}
  }
  private warnedDue?:number;
  // Service due or pending shadow exits before either research queue.
  async monitorFirst(){
    try{
      const b7=this.opts.b7;
      if(!b7||!this.safe())return;
      const id=b7.due(),due=b7.dueAt(),now=this.now();
      if(!id||due===undefined)return;
      const ready=this.budget.ready(now,false,true);
      if(now-due>=30000&&this.warnedDue!==due){
        this.warnedDue=due;
        const reason=this.budget.busy?'in_flight':now<this.budget.next?'spacing_or_backoff':
          this.budget.starts.length>=60?'global_cap':'late_tick';
        this.log('monitor_overdue',{id,due,lateMs:now-due,reason});
        console.warn('[B7] monitor overdue',now-due,reason);
      }
      if(!ready)return;
      const [raw,issuer]=id.split(':');
      this.budget.begin(now,false,true);
      try{
        const q=await this.quote(raw,issuer,true);
        if(this.safe())b7.sample(id,q);
      }finally{this.budget.busy=false;}
    }catch{this.fail();}
  }
  async tick(){
    if(this.opts.b7)await this.monitorFirst();
    try{
      if(this.budget.busy||!this.safe())return;
      const now=this.now();
      const ready=this.budget.ready(now,!!this.opts.experiment);
      let candidate:Watch|undefined;
      for(const [id,w] of this.watches){
        if(now>w.signal.signalAtMs+B4_RULES.maxObserveMs){
          this.log('expired',{id,...(this.opts.experiment?{final:w.probe.evaluate(now,null)}:{}),reason:w.attempted?'rpc_budget_or_delay':'no_observed_qualifying_flow'});
          this.watches.delete(id);
        }else if(w.probe.evaluate(now,null).reason==='waiting_for_fresh_post_flow_amm_quote'){
          w.attempted=true;
          if(!candidate)candidate=w;
        }
      }
      let due:Track|undefined;
      for(const [id,t] of this.tracks){
        while(t.next<horizons.length&&now>this.target(t)+15000){
          this.log('missing',{id,minutes:horizons[t.next++],reason:'sampling_deadline'});
        }
        if(t.next===horizons.length)this.tracks.delete(id);
        else if(now>=this.target(t)&&(!due||this.target(t)<this.target(due)))due=t;
      }
      if(due&&!candidate){
        const reusable=this.budget.shared(due.currency+':'+due.issuer,this.target(due),now);
        if(reusable){await this.sample(due,reusable);return;}
      }
      if(!ready||(!candidate&&!due))return;
      this.budget.begin(now,!!this.opts.experiment);
      try{
        if(candidate)await this.confirm(candidate);
        else if(due)await this.sample(due);
      }finally{this.budget.busy=false;}
    }catch{this.fail();}
  }
  private target(t:Track){return t.entry.observedAtMs+horizons[t.next]*60000;}
  // B8 never borrows B7 reserved capacity or bypasses shared backoff.
  async spareQuote(currency:string,issuer:string,expectedAmm?:string,study?:'entry'|'exit'|'mark'|'adaptive',blocked?:(why:string)=>void):Promise<(B4Quote & {ammAccount?:string})|null|undefined>{
    const now=this.now(),next=this.opts.b7?.dueAt();
    const deny=(why:string)=>{blocked?.(why);return undefined;};
    if(!this.opts.experiment||!this.opts.b7||!this.safe())return deny('disabled');
    if(next!==undefined&&next-now<16000)return deny('b7_reserved');
    const b=this.budget;
    if(!b.ready(now,true))return deny(b.busy?'in_flight':now<b.next?'spacing_or_backoff':
      b.starts.length>=60?'global60':b.starts.length-b.monitors.length>=36?'nonMonitor36':'extra24');
    if(study&&study!=='exit'){
      const cap=study==='entry'?18:study==='mark'?20:22;
      if(b.extra.length>=cap)return deny('extra'+cap);
    }
    this.budget.begin(now,true);
    try{return await this.quote(currency,issuer,false,true,expectedAmm,study);}
    catch{this.fail();return null;}
    finally{this.budget.busy=false;}
  }
  private async quote(currency:string,issuer:string,monitor=false,b8=false,expectedAmm?:string,study?:string):Promise<(B4Quote & {ammAccount?:string})|null>{
    if(this.opts.permit&&!this.opts.permit(currency,issuer))return null;
    const start=this.now();
    this.log('rpc',{currency,issuer,...(study?{purpose:'b111_'+study}:monitor?{purpose:'b7_monitor'}:expectedAmm?{purpose:'b93'}:b8?{purpose:'b8'}:{})});
    let raw:any;
    try{raw=await this.opts.fetch(currency,issuer);}catch{raw=null;}
    const at=this.now();
    if(!raw||at-start>15000||at<start){
      this.log('backoff',{currency,issuer});
      this.budget.next=at+120000;
      return null;
    }
    if(study && (typeof raw.account!=='string'||!/^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(raw.account)))return null;
    if(expectedAmm&&raw.account!==expectedAmm)return null;
    if(!Number.isInteger(raw.trading_fee))return null;
    const p=parseXrpIssuedAmm(raw,currency,issuer);
    const q:B4Quote|null=p?{source:'amm',observedAtMs:at,poolXRP:p.poolXRP,
      poolTokens:p.poolTokens,tradingFeeUnits:p.tradingFeeUnits}:null;
    if(q)this.budget.remember(currency+':'+issuer,start,at,q);
    return study&&q?{...q,ammAccount:raw.account}:q;
  }
  private async confirm(w:Watch){
    const {signalId:id,rawCurrency:currency,issuer}=w.signal;
    const version=w.version;
    const trigger=w.probe.evaluate(this.now(),null);
    this.log('request',{id,trigger});
    const entry=await this.quote(currency,issuer);
    if(!this.safe())return;
    if(this.opts.b7&&id.split(':')[3]==='B'&&entry&&version!==w.version&&
        (w.retries??0)<2&&this.now()<w.signal.signalAtMs+B4_RULES.maxObserveMs){
      w.retries=(w.retries??0)+1;
      this.log('retry',{id,attempt:w.retries,reason:'flow_changed_during_request'});
      return;
    }
    this.watches.delete(id);
    if(version!==w.version){this.log('missing',{id,reason:'flow_changed_during_request'});return;}
    if(!entry){this.log('missing',{id,reason:'confirmation_unavailable'});return;}
    const result=w.probe.evaluate(entry.observedAtMs,entry);
    this.log('decision',{id,entry,result});
    if(result.status==='eligible')this.opts.b7?.enter(id,entry);
    if(result.status==='pending'||result.reason==='no_valid_confirmation_within_90s')return;
    if(this.tracks.size>=256){this.log('capacity',{id});return;}
    const size=this.opts.experiment?Math.min(5,0.001*entry.poolXRP):B4_RULES.sizeXRP;
    const tokens=swap(size,entry.poolXRP,entry.poolTokens,entry.tradingFeeUnits);
    this.tracks.set(id,{id,currency,issuer,entry,size,tokens,decision:result.status,next:0,low:null,high:null});
  }
  private async sample(t:Track,shared?:B4Quote){
    const due=this.target(t),minutes=horizons[t.next++];
    this.log('sampling',{id:t.id,minutes,shared:!!shared});
    const q=shared??await this.quote(t.currency,t.issuer);
    if(!this.safe())return;
    const base={id:t.id,minutes,due,decision:t.decision};
    if(!q||q.observedAtMs>due+15000||q.observedAtMs<due){
      this.log('missing',{...base,reason:'exit_unavailable_or_late'});return;
    }
    const monitor=this.opts.b7?.due();
    if(!shared&&monitor&&monitor===t.id)this.opts.b7?.sample(monitor,q);
    const xrp=swap(t.tokens,q.poolTokens,q.poolXRP,q.tradingFeeUnits);
    const pct=100*(xrp/t.size-1);
    t.low=Math.min(t.low??pct,pct);
    t.high=Math.max(t.high??pct,pct);
    this.log('estimate',{...base,quote:q,sizeXRP:t.size,tokens:t.tokens,
      exitXRP:xrp,returnPct:pct,sampledLowPct:t.low,sampledHighPct:t.high,
      reserveChangePct:100*(q.poolXRP/t.entry.poolXRP-1)});
  }
}
