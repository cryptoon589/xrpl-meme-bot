import type { B4Quote } from './b4EarlyFlowProbe';

// Pure matched exit experiments. Only an independent later quote can settle a trigger.
type Leg={left:number;received:number;trigger?:number;failed?:string;partial?:boolean};
type Order={name:string;trigger:number;fraction:number};
const rules=['tp10','tp15','hybrid','runner'];
const limit=60000;
function sale(tokens:number,q:B4Quote){
  const amount=tokens*(1-q.tradingFeeUnits/100000);
  return Math.max(0,q.poolXRP*amount/(q.poolTokens+amount)-.001);
}

export class B113Exits{
  private legs=new Map<string,Leg>();
  private high=1;
  private low=1;
  private interrupted=false;
  private delays:{rule:string;ms:number;fraction:number}[]=[];
  constructor(private entry:{price:number;tokens:number;size:number;due:number}){
    for(const name of rules)this.legs.set(name,{left:1,received:0});
  }
  gap(){this.interrupted=true;}
  sample(price:number,at:number){
    const ratio=price/this.entry.price;
    if(!Number.isFinite(ratio)||ratio<=0||at>=this.entry.due)return;
    this.high=Math.max(this.high,ratio);
    this.low=Math.min(this.low,ratio);
    for(const [name,l] of this.legs){
      if(!l.left||l.trigger!==undefined)continue;
      const trail=name==='runner'||l.partial;
      if(trail?this.high>=1.10&&ratio<=this.high*.95:ratio>=(name==='tp15'?1.15:1.10))l.trigger=at;
    }
  }
  orders(now:number,expired=false){
    const jobs:Order[]=[];
    for(const [name,l] of this.legs){
      if(l.trigger===undefined)continue;
      const age=now-l.trigger;
      if(expired?age>=limit:age>=5000&&age<limit){
        jobs.push({name,trigger:l.trigger,fraction:name==='hybrid'&&!l.partial ? .5 : l.left});
      }
    }
    return jobs;
  }
  settle(jobs:Order[],start:number,at:number,q?:B4Quote){
    for(const j of jobs){
      const l=this.legs.get(j.name);
      if(!l||l.trigger!==j.trigger||start-j.trigger<5000||at<start||
        j.fraction!==(j.name==='hybrid'&&!l.partial ? .5 : l.left))throw Error('Invalid B113 settlement');
      delete l.trigger;
      if(!q||at-j.trigger>=limit){
        l.left=0;l.failed=at-j.trigger>=limit?'deadline':'quote';continue;
      }
      l.received+=sale(this.entry.tokens*j.fraction,q);
      l.left-=j.fraction;
      this.delays.push({rule:j.name,ms:at-j.trigger,fraction:j.fraction});
      if(l.left){
        l.partial=true;
        // A reversal during the delayed half sale needs another, later quote.
        if(q.poolXRP/q.poolTokens/this.entry.price<=this.high*.95)l.trigger=at;
      }
    }
    if(q)this.sample(q.poolXRP/q.poolTokens,at);
  }
  result(at:number,q?:B4Quote){
    if(q){
      const price=q.poolXRP/q.poolTokens/this.entry.price;
      this.high=Math.max(this.high,price);
      this.low=Math.min(this.low,price);
    }
    const variants:Record<string,{net:number;missing:string|null}>={};
    for(const [name,l] of this.legs){
      const stale=l.trigger!==undefined&&at-l.trigger>=limit;
      const missing=l.failed??(l.left&&(!q||stale)?'unpriced':null);
      const value=l.received+(l.left&&q&&!missing?sale(this.entry.tokens*l.left,q):0);
      variants[name]={net:value-this.entry.size*1.01,missing};
    }
    return {variants,highPct:100*(this.high-1),lowPct:100*(this.low-1),interrupted:this.interrupted,delays:this.delays};
  }
}
