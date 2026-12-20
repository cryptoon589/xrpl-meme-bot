import fs from 'node:fs';
import path from 'node:path';
import { B5Observer, Options, ObservationBudget } from './b5Observer';
import { B4Signal, B4EarlyFlowProbe } from './b4EarlyFlowProbe';
import type { ValidatedAmmFlow } from '../diagnostics/xrplAmmFlowEvidence';

type Config=Options & {budget:ObservationBudget; permit:(currency:string,issuer:string)=>boolean};
type State={day:string; count:number; until:number; active?:string};
const day=(t:number)=>new Date(t).toISOString().slice(0,10);
const issue=(raw:string,issuer:string)=>(raw.length===40?raw.toUpperCase():raw)+':'+issuer;
const minute=60000;

// Side journal only. An extra lane never confers trading eligibility.
export class B53Coverage extends B5Observer {
  private issues=new Map<string,State>();
  private seen=new Map<string,number>();
  private clock:()=>number;
  constructor(root:string,private config:Config){
    super(root,{...config,experiment:true});
    this.clock=config.now??Date.now;
    // Recover daily limits and cooldowns only. Interrupted watches cannot be replayed.
    const now=this.clock();
    for(const date of [day(now-86400000),day(now)]){
      const file=path.join(root,'data','b53-observations',date+'.jsonl');
      if(!fs.existsSync(file))continue;
      const st=fs.lstatSync(file);
      if(!st.isFile()||st.nlink!==1||(st.mode&0o077)||st.size>4194304)
        throw Error('Unsafe B53 history');
      for(const line of fs.readFileSync(file,'utf8').split('\n')){
        if(!line)continue;
        const row=JSON.parse(line);
        if(row.type==='attempt'||row.type==='finish'){
          this.issues.set(row.key,{day:row.day,count:row.count,until:row.until});
        }
      }
    }
  }
  private finish(id:string,eligible:boolean,at:number){
    const [raw,issuer]=id.split(":");
    const key=issue(raw,issuer);
    const state=this.issues.get(key);
    if(!state||state.active!==id)return;
    delete state.active;
    state.until=at+(eligible?60:15)*minute;
    this.log('finish',{key,id,...state,eligible});
  }
  protected log(type:string,fields:Record<string,unknown>){
    super.log(type,fields);
    if(type==='expired'||type==='decision'||type==='capacity'||
        (type==='missing'&&fields.minutes===undefined)){
      this.finish(String(fields.id),(fields.result as {status?:string}|undefined)?.status==='eligible',this.clock());
    }
  }
  baseline(type:string,at:number,row:Record<string,unknown>){
    try{
      if(!this.safe())return;
      if(type==='decision'||type==='expired'||(type==='missing'&&row.minutes===undefined))
        this.finish(String(row.id),(row.result as {status?:string}|undefined)?.status==='eligible',at);
    }catch{this.fail();}
  }
  candidate(s:B4Signal,tagged:boolean,baselineId?:string,gate=true){
    try{
      if(!this.safe()||!this.config.permit(s.rawCurrency,s.issuer))return;
      const now=this.clock(),q=s.signalQuote;
      const key=issue(s.rawCurrency,s.issuer);
      const small=q.poolXRP>=100&&q.poolXRP<900;
      const lane=!tagged?'D':small?'C':baselineId?'A':'B';
      const common={key,lane,source:s.source,tagged,gate,small,signalAtMs:s.signalAtMs};
      const skip=(reason:string)=>this.log('skip',{...common,reason});
      if(!/^(?:[a-zA-Z0-9]{3}|[a-fA-F0-9]{40})$/.test(s.rawCurrency)||s.rawCurrency==='XRP'||
         !/^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(s.issuer))return skip('invalid_issue');
      if(!gate&&tagged)return skip('momentum_threshold');
      if(!Number.isSafeInteger(s.signalAtMs)||s.signalAtMs>now||now-s.signalAtMs>15000||
         s.signalAtMs-q.observedAtMs>15000)return skip('stale');
      try{new B4EarlyFlowProbe(s);}catch{return skip('invalid_quote');}
      if(q.poolXRP<100)return skip('below_research_floor');
      const today=day(now);
      let state=this.issues.get(key);
      if(state?.active)return skip('active_window');
      if(state&&state.until>now)return skip('cooldown');
      if(!state||state.day!==today){
        if(this.issues.size>=12000){
          for(const [k,v] of this.issues)if(v.day!==today&&!v.active&&v.until<=now)this.issues.delete(k);
          if(this.issues.size>=12000)return skip('issue_capacity');
        }
        state={day:today,count:0,until:0};
        this.issues.set(key,state);
      }
      if(state.count>=8)return skip('daily_limit');
      const id=lane==='A'?baselineId!:key+':'+today+':'+lane+':'+now;
      state.count++;
      state.active=id;
      state.until=now+90000+15*minute;
      this.log('attempt',{...common,...state,id,baselineId});
      if(lane!=='A')this.accept('signal',now,{...s,rawCurrency:key.split(':')[0],signalId:id,smallPool:small});
    }catch{this.fail();}
  }
  flow(f:ValidatedAmmFlow,at:number){
    try{
      const key=issue(f.rawCurrency,f.issuer);
      const id=this.issues.get(key)?.active;
      if(!id||id.split(':').length<5||!this.safe()||!f.txHash||!(/^[0-9A-Fa-f]{64}$/).test(f.txHash))return;
      const hash=f.txHash.toUpperCase();
      if(this.seen.has(hash))return;
      if(this.seen.size>=24000){
        for(const [h,t] of this.seen)if(at-t>86400000)this.seen.delete(h);
        if(this.seen.size>=24000)return;
      }
      this.seen.set(hash,at);
      this.accept('validated_amm_flow',at,{...f,rawCurrency:key.split(':')[0],signalId:id});
    }catch{this.fail();}
  }
}
