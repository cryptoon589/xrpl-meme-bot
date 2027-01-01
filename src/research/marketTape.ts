import fs from 'node:fs';
import path from 'node:path';
import { classifyValidatedAmmFlow } from '../diagnostics/xrplAmmFlowEvidence';

// Read-only market sample before application-level token selection.
// Never use a display name, inferred AMM account, or a payment's face value.
export function reserves(event:any){
  const nodes=event?.meta?.AffectedNodes;
  if(event?.validated!==true||!Array.isArray(nodes)||nodes.length>200)return [];
  const pools=new Map<string,any>();
  for(const item of nodes){
    const n=item?.ModifiedNode,f=n?.FinalFields;
    if(n?.LedgerEntryType==='AccountRoot'&&/^[A-Fa-f0-9]{64}$/.test(f?.AMMID)&&
       typeof f.Account==='string'&&n.PreviousFields?.Balance!==undefined)pools.set(f.Account,f);
  }
  const rows:{amm:string;flow:NonNullable<ReturnType<typeof classifyValidatedAmmFlow>>;xrp:number;price:number}[]=[];
  if(!pools.size)return rows;
  for(const item of nodes){
    const n=item?.ModifiedNode,f=n?.FinalFields;
    if(n?.LedgerEntryType!=='RippleState'||!f?.Balance||!n.PreviousFields?.Balance)continue;
    const lo=f.LowLimit?.issuer,hi=f.HighLimit?.issuer;
    if(pools.has(lo)===pools.has(hi))continue;
    const low=pools.has(lo),amm=low?lo:hi,issuer=low?hi:lo;
    const currency=f.Balance.currency;
    if(!/^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(issuer)||!/^([a-zA-Z0-9]{3}|[A-Fa-f0-9]{40})$/.test(currency)||currency==='XRP')continue;
    const flow=classifyValidatedAmmFlow(event,amm,currency,issuer);
    if(!flow?.txHash)continue;
    const xrp=Number(pools.get(amm).Balance)/1e6,tokens=Number(f.Balance.value)*(low?1:-1);
    if(!(xrp>0&&tokens>0&&Number.isFinite(xrp/tokens)&&xrp/tokens>0))continue;
    rows.push({amm,flow,xrp,price:xrp/tokens});
  }
  return rows;
}
export type Candle={key:string;minute:number;at:number;price:number;xrp:number;swaps:number;volume:number};
export class MarketTape{
  private bars=new Map<string,Candle>();
  private seen=new Set<string>();
  private stopped=false;
  private dir:string;
  private current=-1;
  constructor(root:string,private allowed:()=>boolean,private permit:(c:string,i:string)=>boolean,
    private listener?:(row:ReturnType<typeof reserves>[number],at:number)=>void,
    private completed?:(minute:number,bars:Candle[])=>void){
    if(!allowed())throw Error('Frozen PAPER required');
    const parent=path.resolve(root,'data');
    this.dir=path.join(parent,'market-tape');
    if(!fs.lstatSync(parent).isDirectory())throw Error('Unsafe tape parent');
    if(!fs.existsSync(this.dir))fs.mkdirSync(this.dir,{mode:0o700});
    const st=fs.lstatSync(this.dir);
    if(!st.isDirectory()||(st.mode&0o077))throw Error('Unsafe tape directory');
  }
  observe(event:any,at=Date.now()){
    if(this.stopped)return;
    try{
      const minute=Math.floor(at/60000);
      if(minute!==this.current)this.flush(at);
      if(this.stopped||minute!==this.current)return;
      for(const {amm,flow,xrp,price} of reserves(event)){
        const key=flow.rawCurrency+':'+flow.issuer,hash=key+':'+flow.txHash;
        if(this.seen.has(hash)||!this.permit(flow.rawCurrency,flow.issuer))continue;
        if(this.seen.size>=50000||this.bars.size>=5000)throw Error('capacity');
        this.seen.add(hash);
        try{this.listener?.({amm,flow,xrp,price},at);}catch{this.listener=undefined;console.error("[B8] flow listener disabled");}
        const old=this.bars.get(key);
        this.bars.set(key,{key,minute,at,xrp,price,swaps:(old?.swaps??0)+1,volume:(old?.volume??0)+flow.volumeXRP});
      }
    }catch{this.disable();}
  }
  private disable(){this.stopped=true;console.error('[Tape] observation disabled: check safety, capacity and disk');}
  flush(at=Date.now()){
    if(this.stopped)return;
    try{
      if(!this.allowed()){this.disable();return;}
      const m=Math.floor(at/60000);
      if(m<=this.current)return;
      if(this.current>=0){
        const file=path.join(this.dir,new Date(this.current*60000).toISOString().slice(0,10)+'.jsonl');
        const data=JSON.stringify({minute:this.current,bars:[...this.bars.values()]})+'\n';
        const f=fs.constants;
        const fd=fs.openSync(file,f.O_CREAT|f.O_APPEND|f.O_WRONLY|f.O_NOFOLLOW|f.O_NONBLOCK,0o600);
        try{
          const st=fs.fstatSync(fd);
          if(!st.isFile()||st.nlink!==1||(st.mode&0o077)||st.size+Buffer.byteLength(data)>32*1024*1024)
            throw Error('unsafe tape');
          if(fs.writeSync(fd,data)!==Buffer.byteLength(data))throw Error('short write');
        }finally{fs.closeSync(fd);}
      }
      if(this.current>=0 && this.completed){
        try{this.completed(this.current,[...this.bars.values()]);}
        catch{this.completed=undefined;console.error('[B111] minute listener disabled');}
      }
      this.current=m;this.bars.clear();this.seen.clear();
    }catch{this.disable();}
  }
}
