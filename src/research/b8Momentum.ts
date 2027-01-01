import fs from 'node:fs';
import path from 'node:path';
import type { B4Quote } from './b4EarlyFlowProbe';
import type { reserves } from './marketTape';
import { B7Paper } from './b7Paper';

type Row=ReturnType<typeof reserves>[number];
type Point={at:number;price:number;xrp:number;signed:number;hash:string};
type Options={drain?:boolean;allowed:()=>boolean; tagged:(c:string,i:string)=>boolean; now?:()=>number;
  quote:(c:string,i:string)=>Promise<B4Quote|null|undefined>};
type Candidate={at:number;price:number;id:string;pool:number};
type History={points:Point[];lastLog:number};
const minute=60000;
const day=(at:number)=>new Date(at).toISOString().slice(0,10);

// Amounts refer only to validated AMM legs, never distinct wallets.
export function pressure(points:Point[]){
  const last=points[points.length-1],now=last.at;
  const windows=[30,90,180,300,900].map(sec=>{
    const slice=points.filter(p=>p.at>now-sec*1000);
    let buys=0,gross=0,out=0;
    for(const p of slice){
      if(p.signed>0){buys++;gross+=p.signed;}else out-=p.signed;
    }
    return {sec,buys,gross,out,net:gross-out,bps:10000*(gross-out)/last.xrp};
  });
  const [fast,short,mid,long]=windows;
  const base=points[0],move=last.price/base.price-1;
  const early=points.filter(p=>p.at<=now-90000);
  const pause=points.filter(p=>p.at>now-90000&&p.at<=now-30000);
  const high=Math.max(0,...early.map(p=>p.price));
  const continuation=early.length>=2&&high>=base.price*1.02&&pause.length>0&&
    pause.every(p=>p.price>=high*.94&&p.price<=high)&&last.price>high&&fast.net>0;
  const sustained=[mid,long,windows[4]].some(w=>w.buys>=4&&w.net>=10&&w.bps>=25&&
    w.out<=w.gross*.35&&points.some(p=>p.at>now-w.sec*1000&&p.at<=now-30000&&p.signed>0));
  const accelerating=fast.net>0&&fast.net*2>short.net-fast.net;
  const retained=last.xrp/Math.max(...points.map(p=>p.xrp));
  const score=[fast.net>0,short.buys>=2,short.bps>=10,accelerating,sustained,continuation].filter(Boolean).length;
  const reason=last.xrp<900?'small_pool':retained<.95?'reserve_drop':move>.20?'extended':
    move<=0?'no_price_gain':last.signed<=0||short.net<=0||short.out>short.gross*.35?'sell_pressure':
    now-base.at<30000?'early':!sustained&&!continuation?'weak_flow':score<4?'low_score':'candidate';
  return {windows,move,retained,score,continuation,sustained,reason};
}

export class B8Momentum{
  private history=new Map<string,History>();
  private queue=new Map<string,Candidate>();
  private until=new Map<string,number>();
  private paper:B7Paper;
  private now:()=>number;
  private dir:string;
  private stopped=false;
  private busy=false;
  private last=0;
  private sweep=0;
  private overdue?:number;
  constructor(root:string,private opts:Options){
    this.now=opts.now??Date.now;
    this.paper=new B7Paper(root,{...opts,b8:true});
    this.dir=path.join(root,'data','b8-shadow');
    const now=this.now();
    for(const date of [day(now-86400000),day(now)]){
      const file=path.join(this.dir,date+'.jsonl');
      if(!fs.existsSync(file))continue;
      const s=fs.lstatSync(file);
      if(!s.isFile()||s.nlink!==1||(s.mode&0o077)||s.size>33554432)throw Error('Unsafe B8 history');
      for(const line of fs.readFileSync(file,'utf8').split('\n')){
        if(!line)continue;
        const r=JSON.parse(line);
        if(!Number.isSafeInteger(r.at)||r.at>now)throw Error('Invalid B8 time');
        if(r.until>now)this.until.set(r.key,r.until);
      }
    }
    this.log('session',{coldWindows:true,drain:!!opts.drain});
  }
  private safe(){
    if(!this.stopped&&!this.opts.allowed())this.stopped=true;
    return !this.stopped;
  }
  private fail(){this.stopped=true;console.error('[B8] observer stopped, check journal');}
  private log(type:string,fields:Record<string,unknown>){
    const at=this.now(),file=path.join(this.dir,day(at)+'.jsonl');
    const line=JSON.stringify({schema:1,type,at,...fields})+'\n';
    const f=fs.constants,fd=fs.openSync(file,f.O_CREAT|f.O_APPEND|f.O_WRONLY|f.O_NOFOLLOW|f.O_NONBLOCK,0o600);
    try{
      const s=fs.fstatSync(fd),n=Buffer.byteLength(line);
      if(!s.isFile()||s.nlink!==1||(s.mode&0o077)||s.size+n>33554432||fs.writeSync(fd,line)!==n)
        throw Error('Unsafe B8 journal');
    }finally{fs.closeSync(fd);}
  }
  observe(row:Row,at:number){
    try{
      if(!this.safe())return;
      if(this.opts.drain)return;
      const {flow,xrp,price}=row,{rawCurrency:c,issuer:i,txHash:hash}=flow,key=c+':'+i;
      if(!Number.isSafeInteger(at)||at<this.last||at>this.now()||this.now()-at>15000||
        !hash||!/^([a-fA-F0-9]{64})$/.test(hash)||![price,xrp,flow.volumeXRP].every(v=>Number.isFinite(v)&&v>0))return;
      this.last=at;
      if(at-this.sweep>=minute){
        this.sweep=at;
        for(const [k,h] of this.history)if(h.points[h.points.length-1].at<=at-900000)this.history.delete(k);
        for(const [k,t] of this.until)if(t<=at)this.until.delete(k);
      }
      if(!this.history.has(key)&&this.history.size>=5000)throw Error('B8 capacity');
      const h=this.history.get(key)??{points:[],lastLog:0};
      h.points=h.points.filter(p=>p.at>at-900000);
      if(h.points.some(p=>p.hash===hash.toUpperCase()))return;
      if(h.points.length>=4096)throw Error('B8 issue capacity');
      h.points.push({at,xrp,price,hash:hash.toUpperCase(),signed:flow.side==='xrp_inflow'?flow.volumeXRP:-flow.volumeXRP});
      this.history.set(key,h);
      const result=pressure(h.points);
      const reason=result.reason!=='candidate'?result.reason:!this.opts.tagged(c,i)?'untagged':
        (this.until.get(key)??0)>at?'cooldown':this.paper.occupied()?'occupied':'candidate';
      const prior=this.queue.get(key);
      if(prior)this.queue.delete(key);
      if(reason==='candidate'){
        const id=prior?.id??key+':'+day(at)+':H:'+at;
        this.queue.set(key,{id,at,price,pool:xrp});
        if(!prior)this.log('candidate',{key,id,...result});
      }else if(prior||at-h.lastLog>=minute){
        h.lastLog=at;
        this.log('screen',{key,reason,score:result.score,move:result.move});
      }
    }catch{this.fail();}
  }
  async tick(){
    try{
      if(this.busy||!this.safe())return;
      this.busy=true;
      try{
        const now=this.now(),due=this.paper.due(),target=this.paper.dueAt();
        for(const [key,c] of this.queue){
          if(now-c.at>15000||this.paper.occupied()){
            this.queue.delete(key);
            this.log('skip',{key,id:c.id,reason:this.paper.occupied()?'occupied':'expired'});
          }
        }
        if(due&&target!==undefined){
          if(now-target>=30000&&target!==this.overdue){
            this.overdue=target;
            this.log('monitor_overdue',{id:due,due:target});
          }
          const [raw,issuer]=due.split(':');
          const q=await this.opts.quote(raw,issuer);
          if(this.safe()&&q!==undefined)this.paper.sample(due,q);
          return;
        }
        if(this.opts.drain)return;
        for(const [key,c] of this.queue){
          const [raw,issuer]=key.split(':');
          const q=await this.opts.quote(raw,issuer);
          if(!this.safe()||q===undefined)return;
          if(this.queue.get(key)!==c){this.log('skip',{key,id:c.id,reason:'changed'});return;}
          this.queue.delete(key);
          const age=this.now()-c.at;
          let reason='missing_quote';
          if(q&&q.source==='amm'&&age>=0&&age<=15000&&q.observedAtMs>=c.at&&q.observedAtMs<=this.now()){
            const ratio=q.poolXRP/q.poolTokens/c.price;
            const size=Math.min(5,q.poolXRP*.001);
            const fee=1-q.tradingFeeUnits/100000;
            const tokens=q.poolTokens*size*fee/(q.poolXRP+size*fee);
            const back=q.poolXRP*tokens*fee/(q.poolTokens+tokens*fee)-.001;
            reason=!this.opts.tagged(raw,issuer)?'untagged':q.poolXRP<900||q.poolXRP<c.pool*.95?'reserve_drop':
              !(ratio>=.98&&ratio<=1.03)?'price_drift':!(back>=size*.97)?'round_trip_cost':'qualified';
          }
          const until=this.now()+(reason==='qualified'?60:1)*minute;
          this.until.set(key,until);
          this.log('decision',{key,id:c.id,reason,until,signalAt:c.at,signalPrice:c.price,signalPool:c.pool});
          if(reason==='qualified'&&q)this.paper.enter(c.id,q);
          return;
        }
      }finally{this.busy=false;}
    }catch{this.fail();}
  }
}
