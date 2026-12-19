import fs from 'node:fs';
import path from 'node:path';
import { B4EarlyFlowProbe, B4_RULES, B4Quote, B4Signal } from './b4EarlyFlowProbe';
import { parseXrpIssuedAmm } from '../market/parseIssuedAmm';
import type { ValidatedAmmFlow } from '../diagnostics/xrplAmmFlowEvidence';

const horizons=[1,5,15,30,60,240,1440];
type Signal=B4Signal & {signalId:string};
type Watch={signal:Signal; probe:B4EarlyFlowProbe; attempted:boolean; version:number};
type Track={id:string; entry:B4Quote; currency:string; issuer:string;
  decision:string; tokens:number; next:number; low:number|null; high:number|null};
type Options={allowed:()=>boolean; now?:()=>number;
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
  private busy=false;
  private stopped=false;
  private nextRpc=0;
  private starts:number[]=[];
  private dir:string;
  private now:()=>number;
  constructor(root:string,private opts:Options){
    if(!opts.allowed())throw Error('B5 requires frozen flat PAPER');
    this.now=opts.now||Date.now;
    const data=path.resolve(root,'data');
    this.dir=path.join(data,'b5-observations');
    for(const dir of [data,this.dir]){
      if(!fs.existsSync(dir))fs.mkdirSync(dir,{mode:0o700});
      const st=fs.lstatSync(dir);
      if(!st.isDirectory()||(dir===this.dir&&(st.mode&0o077)))throw Error('Unsafe B5 directory');
    }
    this.log('session',{recovery:'previous windows not resumed'});
  }
  private log(type:string,fields:Record<string,unknown>){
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
  }
  private safe(){
    if(!this.stopped&&!this.opts.allowed())this.stopped=true;
    return !this.stopped;
  }
  private fail(){
    this.stopped=true;
    console.error('[B5] disabled after observer failure');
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
        this.watches.set(id,{signal,probe:new B4EarlyFlowProbe(signal),attempted:false,version:0});
        this.log('watch',{id,signal});
      }else {
        const w=this.watches.get(id);
        if(w?.probe.observeValidatedFlow(row as unknown as ValidatedAmmFlow,at))w.version++;
      }
    }catch{this.fail();}
  }
  async tick(){
    try{
      if(this.busy||!this.safe())return;
      const now=this.now();
      this.starts=this.starts.filter(t=>now-t<3600000);
      const ready=now>=this.nextRpc&&this.starts.length<60;
      let candidate:Watch|undefined;
      for(const [id,w] of this.watches){
        if(now>w.signal.signalAtMs+B4_RULES.maxObserveMs){
          this.log('expired',{id,reason:w.attempted?'rpc_budget_or_delay':'no_observed_qualifying_flow'});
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
      if(!ready||(!candidate&&!due))return;
      this.busy=true;
      this.nextRpc=now+2000;
      this.starts.push(now);
      try{
        if(candidate)await this.confirm(candidate);
        else if(due)await this.sample(due);
      }finally{this.busy=false;}
    }catch{this.fail();}
  }
  private target(t:Track){return t.entry.observedAtMs+horizons[t.next]*60000;}
  private async quote(currency:string,issuer:string):Promise<B4Quote|null>{
    const start=this.now();
    let raw:any;
    try{raw=await this.opts.fetch(currency,issuer);}catch{raw=null;}
    const at=this.now();
    if(!raw||at-start>15000||at<start){
      this.nextRpc=at+120000;
      return null;
    }
    if(!Number.isInteger(raw.trading_fee))return null;
    const p=parseXrpIssuedAmm(raw,currency,issuer);
    return p?{source:'amm',observedAtMs:at,poolXRP:p.poolXRP,
      poolTokens:p.poolTokens,tradingFeeUnits:p.tradingFeeUnits}:null;
  }
  private async confirm(w:Watch){
    const {signalId:id,rawCurrency:currency,issuer}=w.signal;
    const version=w.version;
    const trigger=w.probe.evaluate(this.now(),null);
    this.log('request',{id,trigger});
    const entry=await this.quote(currency,issuer);
    if(!this.safe())return;
    this.watches.delete(id);
    if(version!==w.version){this.log('missing',{id,reason:'flow_changed_during_request'});return;}
    if(!entry){this.log('missing',{id,reason:'confirmation_unavailable'});return;}
    const result=w.probe.evaluate(entry.observedAtMs,entry);
    this.log('decision',{id,entry,result});
    if(result.status==='pending'||result.reason==='no_valid_confirmation_within_90s')return;
    if(this.tracks.size>=256){this.log('capacity',{id});return;}
    const tokens=swap(B4_RULES.sizeXRP,entry.poolXRP,entry.poolTokens,entry.tradingFeeUnits);
    this.tracks.set(id,{id,currency,issuer,entry,tokens,decision:result.status,next:0,low:null,high:null});
  }
  private async sample(t:Track){
    const due=this.target(t),minutes=horizons[t.next++];
    const q=await this.quote(t.currency,t.issuer);
    if(!this.safe())return;
    const base={id:t.id,minutes,due,decision:t.decision};
    if(!q||q.observedAtMs>due+15000||q.observedAtMs<due){
      this.log('missing',{...base,reason:'exit_unavailable_or_late'});return;
    }
    const xrp=swap(t.tokens,q.poolTokens,q.poolXRP,q.tradingFeeUnits);
    const pct=100*(xrp/B4_RULES.sizeXRP-1);
    t.low=Math.min(t.low??pct,pct);
    t.high=Math.max(t.high??pct,pct);
    this.log('estimate',{...base,quote:q,sizeXRP:B4_RULES.sizeXRP,tokens:t.tokens,
      exitXRP:xrp,returnPct:pct,sampledLowPct:t.low,sampledHighPct:t.high,
      reserveChangePct:100*(q.poolXRP/t.entry.poolXRP-1)});
  }
}