import { B113Exits } from './b113Exits';
import fs from 'node:fs';
import path from 'node:path';
import type { Candle } from './marketTape';
import type { B4Quote } from './b4EarlyFlowProbe';

type Lane='B'|'C';
type Task='entry'|'mark'|'exit'|'adaptive';
type Quote=B4Quote & {ammAccount?:string};
type Options={
  adaptive?:boolean;
  allowed:()=>boolean;
  permit:(currency:string,issuer:string)=>boolean;
  quote:(currency:string,issuer:string,account:string|undefined,task:Task,blocked?:(why:string)=>void)=>Promise<Quote|null|undefined>;
  now?:()=>number;
};
type Setup={key:string;lane:Lane;anchor:number;xrp:number};
type Watch=Setup & {recent:Candle[];confirmed:boolean;breakout:boolean};
type Ticket=Setup & {due:number};
type Position=Ticket & {account:string;size:number;tokens:number;price:number;marked:boolean};
const M=60000;
const laneOf=(x:number)=>x>=200&&x<900?'B':x>=100&&x<200?'C':undefined;
const cap=(lane:Lane)=>lane==='B'?.5:.1;
const account=/^r[1-9A-HJ-NP-Za-km-z]{24,34}$/;
const valid=(x:number)=>Number.isFinite(x)&&x>0;

export class B111Shadow{
  private now:()=>number;
  private file:string;
  private seq=0;
  private last=0;
  private pulse=0;
  private cold:number;
  private previous=-1;
  private history=new Map<string,Candle[]>();
  private cooldown=new Map<string,number>();
  private watches=new Map<string,Watch>();
  private waiting=new Map<Lane,Ticket>();
  private open=new Map<Lane,Position>();
  private cash={B:5,C:1};
  private stopped=false;
  private busy=false;
  private experiments=new Map<Lane,B113Exits>();
  private blocks=new Map<Ticket,Record<string,number>>();
  private block(w:Ticket,why:string){
    if(!this.cfg.adaptive)return;
    const counts=this.blocks.get(w)??{};
    counts[why]=(counts[why]??0)+1;
    this.blocks.set(w,counts);
  }
  constructor(root:string,private cfg:Options){
    this.now=cfg.now??Date.now;
    this.cold=Math.floor(this.now()/M)+1;
    const parent=path.resolve(root,'data'),dir=path.join(parent,'b111-shadow');
    if(!cfg.allowed()||!fs.lstatSync(parent).isDirectory())throw Error('Unsafe B111 start');
    if(!fs.existsSync(dir))fs.mkdirSync(dir,{mode:0o700});
    const st=fs.lstatSync(dir);
    if(!st.isDirectory()||(st.mode&0o077))throw Error('Unsafe B111 directory');
    this.file=path.join(dir,'events.jsonl');
    const f=fs.constants;
    const fd=fs.openSync(this.file,f.O_RDONLY|f.O_CREAT|f.O_NOFOLLOW|f.O_NONBLOCK,0o600);
    try{
      this.check(fd,0);
      const data=fs.readFileSync(fd,'utf8');
      if(data&&!data.endsWith('\n'))throw Error('Incomplete B111 journal');
      for(const line of data.split('\n'))if(line)this.apply(JSON.parse(line));
    }finally{fs.closeSync(fd);}
    this.write('session',{adaptive:!!cfg.adaptive,holdSec:1800,restored:this.open.size,abandoned:this.waiting.size});
  }
  private check(fd:number,add:number){
    const s=fs.fstatSync(fd);
    if(!s.isFile()||s.nlink!==1||(s.mode&0o077)||s.size+add>33554432)throw Error('Unsafe B111 file');
  }
  private apply(r:any){
    if(r.schema!==1||r.simulationOnly!==true||r.seq!==this.seq+1||!Number.isSafeInteger(r.at)||
       r.at<this.last||r.at>this.now())throw Error('B111 sequence');
    this.seq=r.seq;this.last=r.at;
    if(r.type==='session'||r.type==='gap'){
      for(const experiment of this.experiments.values())experiment.gap();
      this.blocks.clear();this.waiting.clear();return;
    }
    if(r.type==='pulse')return;
    const l:Lane=r.lane;
    if(!['B','C'].includes(l)||typeof r.key!=='string'||!account.test(r.key.split(':')[1]))throw Error('B111 issue');
    const p=this.open.get(l);
    const study=this.experiments.get(l);
    if(r.jobs){
      if(!study||p?.key!==r.key)throw Error('Orphan B113 jobs');
      study.settle(r.jobs,r.start,r.at,r.quote);
    }else if(r.type==='sample'&&r.swapPrice!==undefined){
      if(!study||p?.key!==r.key)throw Error('Orphan swap');
      study.sample(r.swapPrice,r.at);
    }else if(r.type==='mark'&&r.quote)study?.sample(r.quote.poolXRP/r.quote.poolTokens,r.at);
    if(r.type==='setup'){
      if(!Number.isSafeInteger(r.anchor))throw Error('B111 invalid setup');
      this.cooldown.set(r.key,r.anchor+90);
    }
    else if(r.type==='queue'){
      if(p||this.waiting.has(l))throw Error('B111 overlapping queue');
      this.waiting.set(l,r);
    }
    else if(r.type==='skip'){
      const w=this.waiting.get(l);
      if(w)this.blocks.delete(w);
      this.waiting.delete(l);
    }
    else if(r.type==='entry'){
      if(p||this.waiting.get(l)?.key!==r.key||!valid(r.size)||r.size>cap(l)||!valid(r.tokens)||
         !valid(r.price)||!account.test(r.account)||r.due!==r.at+30*M||this.cash[l]<r.size*1.01)
        throw Error('B111 invalid entry');
      this.blocks.delete(this.waiting.get(l)!);
      this.waiting.delete(l);
      if(r.adaptive)this.experiments.set(l,new B113Exits(r));
      this.cash[l]-=r.size*1.01;
      this.open.set(l,{...r,marked:false});
    }else if(r.type==='close'||r.type==='mark'){
      if(!p||p.key!==r.key)throw Error('B111 orphan');
      if(r.type==='mark'){p.marked=true;return;}
      if(!Number.isFinite(r.received)||r.received<0||Math.abs(r.net-(r.received-p.size*1.01))>1e-9||
         !Number.isFinite(r.net))throw Error('B111 invalid settlement');
      this.cash[l]+=r.received;
      this.blocks.delete(p);this.open.delete(l);this.experiments.delete(l);
    }else if(!['signal','breakout','expired','sample','liquidity','failure','occupied','cancel'].includes(r.type))
      throw Error('B111 unknown event');
  }
  private write(type:string,fields:object={},at=this.now()){
    if(this.stopped||!this.cfg.allowed())throw Error('B111 disabled');
    const meta=fields as {lane?:Lane};
    const ticket=meta.lane?(this.waiting.get(meta.lane)??this.open.get(meta.lane)):undefined;
    const blocked=ticket?this.blocks.get(ticket):undefined;
    const r={...fields,...(blocked&&['entry','skip','close'].includes(type)?{blocked}:{}),schema:1,simulationOnly:true,seq:this.seq+1,at,type};
    const data=Buffer.from(JSON.stringify(r)+'\n'),f=fs.constants;
    const fd=fs.openSync(this.file,f.O_APPEND|f.O_WRONLY|f.O_NOFOLLOW|f.O_NONBLOCK);
    try{
      this.check(fd,data.length);
      this.apply(r);
      if(fs.writeSync(fd,data)!==data.length)throw Error('B111 short write');
      if(['entry','close','session'].includes(type)||'jobs' in r)fs.fsyncSync(fd);
    }finally{fs.closeSync(fd);}
  }
  private halt(){this.stopped=true;console.error('[B111] simulation halted, inspect safety and private journal');}
  private reset(reason:string){
    this.write('gap',{reason,abandoned:this.waiting.size,watches:this.watches.size});
    this.history.clear();this.watches.clear();this.cold=Math.floor(this.now()/M)+1;
  }
  swap(key:string,amm:string,price:number,at:number){
    if(!this.cfg.adaptive||this.stopped||!valid(price))return;
    try{
      for(const p of this.open.values()){
        if(p.key!==key||p.account!==amm||!this.experiments.has(p.lane)||
           at<=p.due-30*M||at>=p.due||at>this.now()||this.now()-at>15000)continue;
        this.write('sample',{key,lane:p.lane,swapPrice:price,observed:at});
      }
    }catch{this.halt();}
  }
  observe(e:any){
    if(this.stopped||e?.validated!==true)return;
    try{
      const now=this.now();
      if(!this.pulse)this.write('pulse');
      if(this.pulse&&now-this.pulse>30000)this.reset('stream_silence');
      this.pulse=now;
      const tx=e.tx_json??e.tx??e.transaction;
      if(e.meta?.TransactionResult!=='tesSUCCESS'||!['AMMWithdraw','AMMDeposit','AMMDelete'].includes(tx?.TransactionType))return;
      const nodes=e.meta.AffectedNodes;
      if(!Array.isArray(nodes))return;
      for(const p of this.open.values()){
        const matching=nodes.filter((item:any)=>{
          const n=item.DeletedNode??item.ModifiedNode;
          return ['AMM','AccountRoot'].includes(n?.LedgerEntryType)&&n.FinalFields?.Account===p.account;
        });
        if(!matching.length)continue;
        const deleted=matching.some((item:any)=>item.DeletedNode);
        this.write('liquidity',{lane:p.lane,key:p.key,kind:tx.TransactionType,deleted,ledger:e.ledger_index});
        if(deleted)this.close(p,'deleted');
      }
    }catch{this.halt();}
  }
  minute(m:number,bars:Candle[]){
    if(this.stopped)return;
    try{
      if(!this.cfg.allowed())throw Error();
      if(this.previous===-1)this.cold=Math.max(this.cold,m+1);
      if(this.previous!==-1&&m!==this.previous+1)this.reset('minute_gap');
      this.previous=m;
      if(!this.pulse||this.now()-this.pulse>30000){
        this.reset('no_stream');return;
      }
      if(m<this.cold)return;
      for(const [k,w] of this.watches)if(m>w.anchor+15){
        if(!w.confirmed)this.write('expired',{key:k,lane:w.lane,anchor:w.anchor});
        this.watches.delete(k);
      }
      for(const [k,t] of this.cooldown)if(t<=m)this.cooldown.delete(k);
      for(const [k,h] of this.history)if(h[h.length-1].minute<=m-60)this.history.delete(k);
      for(const b of bars){
        if(b.minute!==m||!valid(b.price)||!valid(b.xrp)||!valid(b.volume))throw Error();
        const key=b.key;
        for(const p of this.open.values())if(p.key===key&&b.at>=p.due-30*M&&b.at<=p.due)
          this.write('sample',{key,lane:p.lane,observed:b.at,move:b.price/p.price-1});
        const h=(this.history.get(key)??[]).filter(x=>x.minute>m-60);
        h.push(b);this.history.set(key,h);
        if(this.history.size>30000)throw Error();
        const w=this.watches.get(key);
        if(w){this.trigger(w,b);continue;}
        const lane=laneOf(b.xrp);
        if(!lane||m<this.cold+59||this.cooldown.has(key))continue;
        const pct=lane==='B'?8:10,prices=h.map(v=>v.price);
        const volume=h.reduce((s,v)=>s+v.volume,0);
        const swaps=h.reduce((s,v)=>s+(v.minute>m-15?v.swaps:0),0);
        if(volume*100<b.xrp*pct||Math.max(...prices)*100<Math.min(...prices)*(100+pct)||
           (lane==='B'&&swaps<5))continue;
        const a:Setup={key,lane,anchor:m,xrp:b.xrp};
        this.write('setup',{...a,volume,swaps});
        this.watches.set(key,{...a,recent:[b],confirmed:false,breakout:false});
      }
    }catch{this.halt();}
  }
  private trigger(w:Watch,b:Candle){
    const {key,lane,anchor,xrp,recent}=w,last=recent[recent.length-1];
    const t={key,lane,anchor,xrp,minute:b.minute};
    if(b.price>last.price&&b.xrp>last.xrp){
      const prices=recent.map(v=>v.price),high=Math.max(...prices);
      if(!w.breakout&&prices.length===3&&high<=Math.min(...prices)*1.03&&b.price>=high*1.02){
        w.breakout=true;this.write('breakout',t);
      }
      if(!w.confirmed){
        w.confirmed=true;this.write('signal',t);
        if(this.open.has(lane)||this.waiting.has(lane))this.write('occupied',t);
        else this.write('queue',{...t,due:(b.minute+1)*M});
      }
    }
    recent.push(b);if(recent.length>3)recent.shift();
  }
  private close(p:Position,reason:string,q?:Quote){
    const amount=q?p.tokens*(1-q.tradingFeeUnits/100000):0;
    const received=q?Math.max(0,q.poolXRP*amount/(q.poolTokens+amount)-.001):0;
    const at=this.now();
    const study=this.experiments.get(p.lane);
    this.write('close',{experiment:study?.result(at,q),lane:p.lane,key:p.key,reason,received,net:received-p.size*1.01,
      delayMs:at-p.due,quote:q},at);
  }
  private async adaptiveQuote(p:Position,now:number){
    const study=this.experiments.get(p.lane);
    if(!study)return false;
    const {lane,key}=p;
    const expired=study.orders(now,true);
    if(expired.length)this.write('failure',{lane,key,start:now,jobs:expired,task:'adaptive',reason:'deadline'});
    const jobs=study.orders(now);
    if(!jobs.length||p.due-now<16000)return false;
    const [c,i]=key.split(':');
    const q=this.cfg.permit(c,i)?await this.cfg.quote(c,i,p.account,'adaptive',why=>this.block(p,why)):null;
    const at=this.now();
    if(!this.cfg.allowed())throw Error();
    if(this.open.get(lane)!==p||q===undefined)return true;
    const ok=q&&q.source==='amm'&&q.ammAccount===p.account&&this.cfg.permit(c,i)&&
      Number.isSafeInteger(q.observedAtMs)&&q.observedAtMs>=now&&q.observedAtMs<=at&&at-now<=15000&&
      valid(q.poolXRP)&&valid(q.poolTokens)&&Number.isInteger(q.tradingFeeUnits)&&
      q.tradingFeeUnits>=0&&q.tradingFeeUnits<=1000;
    this.write(ok?'sample':'failure',{lane,key,start:now,jobs,task:'adaptive',quote:ok?q:undefined},at);
    return true;
  }
  async tick(){
    if(this.stopped||this.busy)return;
    this.busy=true;
    try{
      if(!this.cfg.allowed())throw Error();
      const now=this.now();
      if(this.pulse&&now-this.pulse>30000){this.reset('stream_silence');this.pulse=0;}
      for(const p of this.open.values()){
        if(!p.marked&&now>=p.due-12*M)this.write('mark',{lane:p.lane,key:p.key,missing:true});
        if(now>=p.due+3*M)this.close(p,'unpriced');
      }
      for(const w of this.waiting.values())if(now>=w.due+3*M)
        this.write('skip',{key:w.key,lane:w.lane,reason:'entry_deadline'});
      const positions=[...this.open.values()].sort((a,b)=>a.due-b.due);
      const exit=positions.find(p=>now>=p.due);
      if(!exit&&this.cfg.adaptive){
        for(const p of positions)if(await this.adaptiveQuote(p,now)){
          for(const w of this.waiting.values())this.block(w,'adaptive_due');
          return;
        }
      }
      const fresh=this.pulse&&this.previous===Math.floor(now/M)-1;
      const queued=[...this.waiting.values()].filter(w=>now>=w.due);
      const entry=fresh?queued[0]:undefined;
      for(const w of queued){
        if(exit)this.block(w,'exit_due');
        else if(!fresh)this.block(w,'stream_or_minute');
        else if(entry!==w)this.block(w,'other_lane');
      }
      const mark=positions.find(p=>!p.marked&&now>=p.due-15*M&&now<p.due-12*M);
      const job=exit??(this.cfg.adaptive?mark??entry:entry??mark);
      if(!job)return;
      const task:Task=exit?'exit':job===mark?'mark':'entry';
      if(task==='mark'&&entry)this.block(entry,'mark_due');
      const {key,lane,due}=job,[c,i]=key.split(':');
      const q=this.cfg.permit(c,i)?await this.cfg.quote(c,i,task==='entry'?undefined:(exit??mark)?.account,task,why=>this.block(job,why)):null;
      const at=this.now();
      if(!this.cfg.allowed())throw Error();
      if((task==='entry'?this.waiting:this.open).get(lane)!==job||q===undefined)return;
      const deadline=task==='mark'?due-12*M:due+3*M;
      if(!q||!this.cfg.permit(c,i)||!q.ammAccount||!account.test(q.ammAccount)||
         (task!=='entry'&&q.ammAccount!==(exit??mark)?.account)||at>=deadline||
         !Number.isSafeInteger(q.observedAtMs)||q.observedAtMs<now||q.observedAtMs>at||at-now>15000||
         !valid(q.poolXRP)||!valid(q.poolTokens)||!Number.isInteger(q.tradingFeeUnits)||
         q.tradingFeeUnits<0||q.tradingFeeUnits>1000||q.source!=='amm'){
        this.write('failure',{key,lane,task});
        if(exit)this.close(exit,'unpriced');
        else if(entry&&task==='entry')this.write('skip',{key,lane,reason:'quote_failed'});
        else this.write('mark',{key,lane,missing:true});
        return;
      }
      const price=q.poolXRP/q.poolTokens;
      if(exit)this.close(exit,'priced',q);
      else if(entry&&task==='entry'){
        const size=Math.min(cap(lane),q.poolXRP*.001);
        if(!this.pulse||at-this.pulse>30000||laneOf(q.poolXRP)!==lane||q.poolXRP<entry.xrp*.85||
           this.cash[lane]<size*1.01){
          this.write('skip',{key,lane,reason:'entry_guard',detail:!this.pulse||at-this.pulse>30000?'stream':
            laneOf(q.poolXRP)!==lane?'lane':q.poolXRP<entry.xrp*.85?'reserve_drop':'cash'});return;
        }
        const amount=size*(1-q.tradingFeeUnits/100000);
        this.write('entry',{adaptive:!!this.cfg.adaptive,lane,key,size,price,account:q.ammAccount,quote:q,anchor:job.anchor,
          tokens:q.poolTokens*amount/(q.poolXRP+amount),due:at+30*M,delayMs:at-due},at);
      }else if(mark)this.write('mark',{key,lane,move:price/mark.price-1,quote:q});
    }catch{this.halt();}
    finally{this.busy=false;}
  }
}
