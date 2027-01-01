import fs from 'node:fs';
import path from 'node:path';
import { normalizeIssuedCurrency } from '../xrpl/currencyCode';
import { classifyValidatedAmmFlow } from '../diagnostics/xrplAmmFlowEvidence';
import type { B4Quote } from './b4EarlyFlowProbe';

type Launch={id:string;amm:string;issuer:string;currency:string;start:number;ledger:number;index:number;xrp:number;tokens:number};
type Config={allowed:()=>boolean;permit:(c:string,i:string)=>boolean;now?:()=>number;
  quote:(c:string,i:string,amm:string)=>Promise<B4Quote|null|undefined>};
type Pool=Launch & {creator:string; initial:number; opening:number; lastHash:string;
  peak:number;low:number;prev:number;streak:number;retained:number;bar?:{ledger:number;at:number;net:number;x:number;y:number};
  phase:'watch'|'entry'|'exit'|'done';due:number;units:number};
const near=(a:number,b:number)=>Math.abs(a-b)<=Math.max(1e-10,Math.abs(b)*1e-9);
function estimate(input:number,x:number,y:number,fee:number){
  const net=input*(1-fee/100000);
  return y*(net/(x+net));
}

// A separate, bounded stream study. No wallet or execution dependency.
export class B93Recovery{
  private pools=new Map<string,Pool>();
  private dir:string;
  private now:()=>number;
  private last:number;
  private stopped=false;
  private busy=false;
  private latestLedger=0;
  constructor(root:string,private cfg:Config){
    if(!cfg.allowed())throw Error('B93 requires frozen PAPER');
    this.now=cfg.now??Date.now;
    this.last=this.now();
    const parent=path.resolve(root,'data');
    if(!fs.lstatSync(parent).isDirectory())throw Error('Unsafe data');
    this.dir=path.join(parent,'b93-recovery');
    if(!fs.existsSync(this.dir))fs.mkdirSync(this.dir,{mode:0o700});
    const s=fs.lstatSync(this.dir);
    if(!s.isDirectory()||(s.mode&0o077))throw Error('Unsafe B93 directory');
    this.log('session',undefined,{size:.25,holdSec:60});
  }
  private log(type:string,p?:Pool,fields:object={}){
    const at=this.now(),f=fs.constants;
    const line=JSON.stringify({schema:1,simulationOnly:true,type,at,id:p?.id,...fields})+'\n';
    const fd=fs.openSync(path.join(this.dir,new Date(at).toISOString().slice(0,10)+'.jsonl'),
      f.O_APPEND|f.O_CREAT|f.O_WRONLY|f.O_NOFOLLOW|f.O_NONBLOCK,0o600);
    try{
      const s=fs.fstatSync(fd),n=Buffer.byteLength(line);
      if(!s.isFile()||s.nlink!==1||(s.mode&0o077)||s.size+n>33554432||fs.writeSync(fd,line)!==n)
        throw Error('Unsafe or full B93 journal');
    }finally{fs.closeSync(fd);}
  }
  private halt(){
    this.stopped=true;
    this.pools.clear();
    console.error('[B93] study halted');
  }
  private safe(){
    if(!this.stopped&&!this.cfg.allowed()){this.stopped=true;this.pools.clear();}
    return !this.stopped;
  }
  launch(l:Launch,creator:string){
    try{
      if(!this.safe()||!this.cfg.permit(l.currency,l.issuer))return;
      if(this.pools.size>=1024)throw Error('B93 capacity');
      const p:Pool={...l,creator,initial:l.xrp/l.tokens,opening:l.xrp,lastHash:l.id,
        peak:0,low:0,prev:0,streak:0,retained:1,phase:'watch',due:0,units:0};
      this.pools.set(l.amm,p);
      this.log('launch',p,{...l,creator,issuerCreated:creator===l.issuer});
    }catch{this.halt();}
  }
  private finish(p:Pool,reason:string,net?:number){
    if(p.phase==='done')return;
    this.log('finish',p,{reason,phase:p.phase,stressNetXRP:net??(p.phase==='exit'?-.2525:null)});
    p.phase='done';
  }
  private closeBar(p:Pool,now:number){
    const b=p.bar;
    if(!b||p.phase!=='watch')return;
    p.bar=undefined;
    const price=b.x/b.y,age=b.at-p.start;
    if(age<=60000&&price>=1.25*p.initial&&price>p.peak){
      p.peak=price;p.low=p.streak=0;
    }
    if(!p.peak)return;
    if(price<=.8*p.peak&&(!p.low||price<=p.low)){
      p.low=price;p.streak=0;
    }else if(p.low){
      p.streak=price>p.prev&&b.net>0?p.streak+1:0;
      if(age>=300000&&age<=900000&&p.streak>=2&&price>=1.05*p.low&&price<p.peak&&b.x>=p.opening*.75){
        if(now-b.at>15000)return this.finish(p,'late_signal');
        p.phase='entry';p.due=now+4000;
        this.log('signal',p,{sourceLedger:b.ledger,observedLedger:this.latestLedger,price,low:p.low,peak:p.peak,due:p.due});
      }
    }
    p.prev=price;
  }
  observe(e:any){
    if(this.stopped||e?.validated!==true)return;
    try{
      const at=this.now(),ledger=e.ledger_index,meta=e.meta,tx=e.tx_json??e.tx??e.transaction;
      if(at<this.last)throw Error('clock reversal');
      if(at-this.last>30000){
        if(!this.safe())return;
        this.log('gap');this.pools.clear();this.latestLedger=0;
      }
      this.last=at;
      if(!this.pools.size||!Number.isSafeInteger(ledger)||ledger<=0)return;
      if(ledger>this.latestLedger){
        if(!this.safe())return;
        this.latestLedger=ledger;
        for(const p of this.pools.values()){
          if(!this.cfg.permit(p.currency,p.issuer)){this.pools.delete(p.amm);continue;}
          if(p.bar&&p.bar.ledger<ledger)this.closeBar(p,at);
          if(p.phase==='watch'&&at-p.start>915000)this.finish(p,'expired');
          if(at-p.start>7200000)this.pools.delete(p.amm);
        }
      }
      if(meta?.TransactionResult!=='tesSUCCESS'||!tx)return;
      const nodes=meta.AffectedNodes;
      if(!Array.isArray(nodes)){
        if(!this.safe())return;
        this.log('gap',undefined,{reason:'unreadable_metadata'});this.pools.clear();return;
      }
      const touched=new Set<Pool>();
      for(const item of nodes){
        const f=(item.ModifiedNode??item.DeletedNode)?.FinalFields;
        for(const key of [f?.Account,f?.LowLimit?.issuer,f?.HighLimit?.issuer]){
          const p=this.pools.get(key);
          if(p)touched.add(p);
        }
      }
      for(const p of touched){
        if(!this.safe())return;
        if(!this.cfg.permit(p.currency,p.issuer)){this.pools.delete(p.amm);continue;}
        if(nodes.length>200){
          this.finish(p,'oversized_metadata');this.pools.delete(p.amm);continue;
        }
        this.update(p,tx,e,nodes,at);
      }
    }catch{this.halt();}
  }
  private update(p:Pool,tx:any,e:any,nodes:any[],at:number){
    const ledger=e.ledger_index,index=e.meta.TransactionIndex,hash=String(e.hash??tx.hash??'').toUpperCase();
    if(hash===p.lastHash)return;
    if(!/^[A-F0-9]{64}$/.test(hash)||!Number.isSafeInteger(index)||index<0||
       ledger<this.latestLedger||ledger<p.ledger||(ledger===p.ledger&&index<=p.index)){
      this.finish(p,'invalid_order');this.pools.delete(p.amm);return;
    }
    const kind=tx.TransactionType;
    let x=p.xrp,y=p.tokens,deleted=false,bad=false,root=false,line=false,lp=false;
    let tinyRoot=false,tinyLine=false;
    let oldX:number|undefined,oldY:number|undefined;
    let lpBefore:string|undefined,lpAfter:string|undefined;
    for(const item of nodes){
      const n=item.ModifiedNode??item.DeletedNode,f=n?.FinalFields,b=n?.PreviousFields;
      if(!f)continue;
      if(n.LedgerEntryType==='AMM'&&f.Account===p.amm){
        lp=true;deleted=!!item.DeletedNode;
        lpBefore=b?.LPTokenBalance?.value;lpAfter=f.LPTokenBalance?.value;
      }
      if(n.LedgerEntryType==='AccountRoot'&&f.Account===p.amm&&b?.Balance!==undefined){
        if(root)bad=true;
        const validDrops=(v:unknown)=>typeof v==='string'&&/^[0-9]{1,18}$/.test(v)&&Number.isSafeInteger(Number(v));
        if(item.ModifiedNode&&validDrops(f.Balance)&&validDrops(b.Balance)){
          const drops=Math.abs(Number(f.Balance)-Number(b.Balance));
          tinyRoot=drops>0&&drops<1000&&Number(b.Balance)===Math.round(p.xrp*1e6);
        }
        root=true;oldX=Number(b.Balance)/1e6;x=Number(f.Balance)/1e6;
        if(!near(oldX,p.xrp))bad=true;
      }
      if(n.LedgerEntryType!=='RippleState'||!b?.Balance||normalizeIssuedCurrency(f.Balance?.currency)!==p.currency)continue;
      const lo=f.LowLimit?.issuer,hi=f.HighLimit?.issuer;
      const sign=lo===p.amm&&hi===p.issuer?1:hi===p.amm&&lo===p.issuer?-1:0;
      if(!sign)continue;
      if(line)bad=true;
      tinyLine=!!item.ModifiedNode&&typeof b.Balance.value==='string'&&typeof f.Balance.value==='string'&&
        (b.Balance.currency===undefined||normalizeIssuedCurrency(b.Balance.currency)===p.currency);
      line=true;oldY=sign*Number(b.Balance.value);y=sign*Number(f.Balance.value);
      if(!near(oldY,p.tokens))bad=true;
    }
    if(!root&&!line&&!lp)return;
    if(kind==='AMMDeposit'||kind==='AMMWithdraw'){
      const assets=[tx.Asset,tx.Asset2];
      if(!assets.some(a=>a?.currency==='XRP')||
         !assets.some(a=>a?.issuer===p.issuer&&normalizeIssuedCurrency(a.currency)===p.currency))bad=true;
    }
    const flow=classifyValidatedAmmFlow(e,p.amm,p.currency,p.issuer);
    const liquidity=kind==='AMMDeposit'||kind==='AMMWithdraw';
    const ratio=x*y/(p.xrp*p.tokens);
    // Preserve reserve continuity for verified sub-threshold changes only.
    // These rows never contribute to a signal bar, including its closing price.
    const tiny=!bad&&!deleted&&!flow&&tinyRoot&&tinyLine&&
      (kind==='Payment'||kind==='OfferCreate')&&(e.engine_result??e.meta.TransactionResult)==='tesSUCCESS'&&
      oldX!==undefined&&oldY!==undefined&&oldX>0&&oldY>0&&
      (x-oldX)*(y-oldY)<0&&Math.abs(ratio-1)<=Math.min(.0001,(.02*Math.abs(x-oldX)+.000001)/oldX+1e-10);
    if(!Number.isFinite(ratio)||x<=0||y<=0||(!liquidity&&(root||line)&&((!flow&&!tiny)||Math.abs(ratio-1)>.05)))bad=true;
    const drop=Math.max(0,1-x/p.xrp,1-y/p.tokens);
    const type=deleted?'deleted':liquidity?kind:flow?'swap':tiny?'tiny_change':'other';
    this.log(type,p,{ledger,index,hash,kind,oldX,oldY,beforeX:p.xrp,beforeY:p.tokens,x,y,root,line,
      ratio,drop,bad,lpBefore,lpAfter,actor:tx.Account,issuerInitiated:tx.Account===p.issuer,creatorInitiated:!!p.creator&&tx.Account===p.creator});
    p.lastHash=hash;p.ledger=ledger;p.index=index;
    if(deleted||bad||(!root&&!line&&liquidity)){
      this.finish(p,deleted?'deleted':'uncertain_reserves');this.pools.delete(p.amm);return;
    }
    if(liquidity){
      p.bar=undefined;p.low=p.prev=p.streak=0;
      p.retained*=1-drop;
      if(p.phase==='entry'||p.retained<=.95)this.finish(p,'liquidity_change');
    }else if(flow&&p.phase==='watch'){
      if(!p.bar)p.bar={ledger,at,net:0,x,y};
      p.bar.x=x;p.bar.y=y;
      p.bar.at=at;p.bar.net+=x-p.xrp;
    }
    p.xrp=x;p.tokens=y;
  }
  async tick(exitOnly?:boolean){
    if(this.busy||this.stopped||!this.pools.size)return;
    this.busy=true;
    try{
      if(!this.safe())return;
      const now=this.now();
      if(now-this.last>30000||now<this.last)return;
      const due=[...this.pools.values()].filter(p=>(p.phase==='entry'||p.phase==='exit')&&p.due<=now)
        .sort((a,b)=>Number(b.phase==='exit')-Number(a.phase==='exit')||a.due-b.due);
      for(const p of due){
        if(exitOnly!==undefined&&exitOnly!==(p.phase==='exit'))continue;
        if(!this.cfg.permit(p.currency,p.issuer)){this.pools.delete(p.amm);continue;}
        if(now-p.due>15000){this.finish(p,'budget_deadline');continue;}
        const phase=p.phase;
        const q=await this.cfg.quote(p.currency,p.issuer,p.amm);
        const at=this.now();
        if(!this.safe()||this.pools.get(p.amm)!==p||phase!==p.phase)return;
        if(!this.cfg.permit(p.currency,p.issuer)){this.pools.delete(p.amm);return;}
        if(q===undefined)return;
        if(at<now||!q||q.source!=='amm'||!Number.isSafeInteger(q.observedAtMs)||q.observedAtMs<now||q.observedAtMs>at||at-p.due>15000||
           at-this.last>30000||![q.poolXRP,q.poolTokens].every(v=>v>0&&Number.isFinite(v))||
           !Number.isInteger(q.tradingFeeUnits)||q.tradingFeeUnits<0||q.tradingFeeUnits>1000){
          this.finish(p,'missing_quote');return;
        }
        this.log('snapshot',p,{phase,requestedAt:now,due:p.due,quote:q});
        if(phase==='entry'){
          if(.25>q.poolXRP*.005){this.finish(p,'size_cap');return;}
          p.units=estimate(.25,q.poolXRP,q.poolTokens,q.tradingFeeUnits);
          p.phase='exit';p.due=at+60000;
        }else{
          this.finish(p,'fixed_60',estimate(p.units,q.poolTokens,q.poolXRP,q.tradingFeeUnits)-.2535);
        }
        return;
      }
    }catch{this.halt();}
    finally{this.busy=false;}
  }
}
