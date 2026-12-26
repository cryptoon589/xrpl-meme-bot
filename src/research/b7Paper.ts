import fs from 'node:fs';
import path from 'node:path';
import type { B4Quote } from './b4EarlyFlowProbe';

type EventRow={at:number; id:string; kind:'entry'|'skip'|'mark'|'missing'; quote?:B4Quote};
type Position={id:string; entry:B4Quote; tokens:number; cost:number; left:number; peak:number;
  pending:string; next:number; received:number};
type Config={b8?:boolean; allowed:()=>boolean; tagged:(raw:string,issuer:string)=>boolean; now?:()=>number};
const horizon=14400000;
const interval=180000;
const initial=92.358540;
function swap(amount:number,x:number,y:number,fee:number){
  const net=amount*(1-fee/100000);
  const out=y*(net/(x+net));
  if(!Number.isFinite(out)||out<=0||out>=y)throw Error('Invalid reserve estimate');
  return out;
}

// Single writer, isolated forward simulation. Replay and verify all derived balances.
export class B7Paper {
  private file:string;
  private clock:()=>number;
  private cash=initial;
  private seen=new Set<string>();
  private open?:Position;
  private stopped=false;
  private last=0;
  private bytes=0;
  constructor(root:string,private cfg:Config){
    if(!cfg.allowed())throw Error('B7 requires frozen flat PAPER');
    this.clock=cfg.now??Date.now;
    const data=path.resolve(root,'data'),dir=path.join(data,cfg.b8?'b8-shadow':'b7-shadow');
    for(const p of [data,dir]){
      if(!fs.existsSync(p))fs.mkdirSync(p,{mode:0o700});
      const st=fs.lstatSync(p);
      if(!st.isDirectory()||(p===dir&&(st.mode&0o077)))throw Error('Unsafe B7 directory');
    }
    this.file=path.join(dir,'portfolio.jsonl');
    if(!fs.existsSync(this.file))fs.closeSync(fs.openSync(this.file,'wx',0o600));
    this.bytes=this.check();
    const raw=fs.readFileSync(this.file,'utf8');
    if(raw&&!raw.endsWith('\n'))throw Error('Incomplete B7 journal');
    for(const line of raw.split('\n').slice(0,-1)){
      const {at,id,kind,quote}=JSON.parse(line);
      if(JSON.stringify(this.apply({at,id,kind,quote}))!==line)throw Error('B7 ledger mismatch');
    }
  }
  private check(){
    const s=fs.lstatSync(this.file);
    if(!s.isFile()||s.nlink!==1||(s.mode&0o077)||s.size>33554432)throw Error('Unsafe B7 ledger');
    return s.size;
  }
  private apply(e:EventRow){
    const {id,at,kind,quote:q}=e;
    if(!Number.isSafeInteger(at)||at<this.last||at>this.clock()||
      !/^(?:[A-Za-z0-9]{3}|[0-9A-Fa-f]{40}):r[1-9A-HJ-NP-Za-km-z]{24,34}:\d{4}-\d\d-\d\d:[BH]:\d+$/.test(id)||id.split(":")[3]!== (this.cfg.b8?"H":"B"))
      throw Error('Invalid B7 event');
    if(q&&(!Number.isSafeInteger(q.observedAtMs)||q.observedAtMs>at||at-q.observedAtMs>15000||
      q.source!=='amm'||!Number.isFinite(q.poolXRP)||!Number.isFinite(q.poolTokens)||
      q.poolXRP<=0||q.poolTokens<=0||!Number.isInteger(q.tradingFeeUnits)||q.tradingFeeUnits<0||q.tradingFeeUnits>1000))
      throw Error('Invalid B7 quote');
    this.last=at;
    let action:string=kind,profitXRP:number|undefined;
    const p=this.open;
    if(kind==='entry'||kind==='skip'){
      if(!q||this.seen.has(id)||q.poolXRP<900)throw Error('Invalid B7 entry');
      this.seen.add(id);
      const cost=Math.min(5,q.poolXRP*.001);
      const blocked=!!p||this.cash<cost*1.01;
      if(blocked!==(kind==='skip'))throw Error('B7 capacity mismatch');
      if(blocked)action=p?'occupied':'cash_limit';
      else{
        this.cash-=cost*1.01;
        this.open={id,entry:q,tokens:swap(cost,q.poolXRP,q.poolTokens,q.tradingFeeUnits),
          cost,left:1,peak:1,pending:'',next:q.observedAtMs+interval,received:0};
      }
    }else{
      if(!p||id!==p.id||at<p.next)throw Error('Unexpected B7 sample');
      const end=p.entry.observedAtMs+horizon;
      if(kind==='missing'&&!q)p.next=at+interval;
      else if(kind==='mark'&&q&&q.observedAtMs>=p.next){
        const value=(fraction:number)=>swap(p.tokens*fraction,q.poolTokens,q.poolXRP,q.tradingFeeUnits);
        const ratio=value(1)/p.cost;
        p.peak=Math.max(p.peak,ratio);
        const timed=q.observedAtMs>=end;
        if(timed||p.pending){
          action=timed?'scheduled_240':p.pending;
          const fraction=action==='half'?.5:p.left;
          const proceeds=value(fraction)-.001;
          this.cash+=proceeds;
          p.received+=proceeds;
          p.left-=fraction;
          p.pending='';
          if(!p.left){
            profitXRP=p.received-p.cost*1.01;
            this.open=undefined;
          }
        }else{
          if(q.poolXRP<=p.entry.poolXRP*.85)p.pending='reserve_drop';
          else if(ratio<=.90)p.pending='loss_limit';
          else if(p.peak>=1.10&&ratio<=p.peak*.90)p.pending='trailing_exit';
          else if(p.left===1&&ratio>=1.15)p.pending='half';
          if(p.pending)action='trigger_'+p.pending;
        }
        p.next=Math.min(end,at+(p.pending?2000:interval));
      }else throw Error('Invalid B7 sample');
    }
    return {schema:1,...e,action,cashXRP:this.cash,position:this.open??null,profitXRP};
  }
  private record(e:EventRow){
    if(this.check()!==this.bytes)throw Error('B7 concurrent modification');
    const line=JSON.stringify(this.apply(e))+'\n';
    const fd=fs.openSync(this.file,fs.constants.O_WRONLY|fs.constants.O_APPEND|fs.constants.O_NOFOLLOW);
    try{fs.writeFileSync(fd,line);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    this.bytes+=Buffer.byteLength(line);
  }
  private safe(){
    if(!this.cfg.allowed())this.stopped=true;
    return !this.stopped;
  }
  private fail(){this.stopped=true;console.error(this.cfg.b8?'[B8] simulation halted, verify ledger':'[B7] simulation halted, verify ledger');}
  enter(id:string,q:B4Quote){
    try{
      const [raw,issuer,,lane]=id.split(':');
      if(!this.safe()||lane!==(this.cfg.b8?'H':'B')||q.poolXRP<900||this.seen.has(id)||!this.cfg.tagged(raw,issuer))return;
      const skip=this.open||this.cash<Math.min(5,q.poolXRP*.001)*1.01;
      this.record({at:this.clock(),id,kind:skip?'skip':'entry',quote:q});
    }catch{this.fail();}
  }
  occupied(){return !!this.open;}
  dueAt(){
    return this.open?.next;
  }
  due(){
    if(this.safe()&&this.open&&this.clock()>=this.open.next)return this.open.id;
    return undefined;
  }
  sample(id:string,q:B4Quote|null){
    try{
      if(this.due()!==id)return;
      const at=this.clock();
      if(q&&q.observedAtMs>=this.open!.next&&q.observedAtMs<=at&&at-q.observedAtMs<=15000)
        this.record({at,id,kind:'mark',quote:q});
      else this.record({at,id,kind:'missing'});
    }catch{this.fail();}
  }
}
