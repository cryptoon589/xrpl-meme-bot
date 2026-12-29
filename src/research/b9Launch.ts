import fs from 'node:fs';
import path from 'node:path';
import { reserves } from './marketTape';
import { normalizeIssuedCurrency } from '../xrpl/currencyCode';

type Pool={amm:string;currency:string;issuer:string;start:number;ledger:number;index:number;id:string};
type Config={onLaunch?:(p:Pool & {xrp:number;tokens:number},creator:string)=>void;allowed:()=>boolean;permit:(c:string,i:string)=>boolean;now?:()=>number};
const address=/^r[1-9A-HJ-NP-Za-km-z]{24,34}$/;
const hex=/^[a-f0-9]{64}$/i;
const windowMs=7200000;

export class B9Launch{
  private dir:string;
  private pools=new Map<string,Pool>();
  private seen=new Map<string,number>();
  private stopped=false;
  private clock:()=>number;
  private last:number;
  private pulse:number;
  constructor(root:string,private cfg:Config){
    if(!cfg.allowed())throw Error('B9 requires frozen PAPER');
    this.clock=cfg.now??Date.now;
    this.last=this.pulse=this.clock();
    const parent=path.resolve(root,'data');
    if(!fs.lstatSync(parent).isDirectory())throw Error('Unsafe data');
    this.dir=path.join(parent,'b9-launch');
    if(!fs.existsSync(this.dir))fs.mkdirSync(this.dir,{mode:0o700});
    const st=fs.lstatSync(this.dir);
    if(!st.isDirectory()||(st.mode&0o077))throw Error('Unsafe launch journal');
    this.write(this.last,{type:'session'});
  }
  private write(at:number,row:object){
    const f=fs.constants;
    const fd=fs.openSync(path.join(this.dir,new Date(at).toISOString().slice(0,10)+'.jsonl'),
      f.O_APPEND|f.O_CREAT|f.O_WRONLY|f.O_NOFOLLOW|f.O_NONBLOCK,0o600);
    try{
      const line=JSON.stringify({schema:1,at,...row})+'\n',s=fs.fstatSync(fd),n=Buffer.byteLength(line);
      if(!s.isFile()||s.nlink!==1||(s.mode&0o077)||s.size+n>33554432||fs.writeSync(fd,line)!==n)
        throw Error('Unsafe or full journal');
    }finally{fs.closeSync(fd);}
  }
  private reset(at:number,reason:string){
    this.write(at,{type:'gap',reason});
    this.pools.clear();
  }
  observe(e:any){
    if(this.stopped||e?.validated!==true)return;
    try{
      const at=this.clock();
      if(at<this.last)throw Error('Clock reversal');
      if(at-this.last>30000||at-this.pulse>=10000){
        if(!this.cfg.allowed()){this.stopped=true;return;}
        if(at-this.last>30000)this.reset(at,'stream_silence');
        this.write(at,{type:'pulse'});
        this.pulse=at;
        for(const [k,p] of this.pools)if(at-p.start>windowMs)this.pools.delete(k);
        for(const [k,t] of this.seen)if(at-t>windowMs)this.seen.delete(k);
      }
      this.last=at;
      const tx=e.tx_json??e.tx??e.transaction,meta=e.meta;
      if(!tx||meta?.TransactionResult!=='tesSUCCESS')return;
      const kind=tx.TransactionType,create=kind==='AMMCreate',withdraw=kind==='AMMWithdraw';
      if(!create&&!this.pools.size)return;
      const nodes=meta.AffectedNodes;
      if(!Array.isArray(nodes)||nodes.length>200){
        if(create||withdraw)this.reset(at,'unreadable_pool_event');
        return;
      }
      const hash=String(e.hash??tx.hash??'').toUpperCase(),ledger=e.ledger_index,index=meta.TransactionIndex;
      const valid=hex.test(hash)&&Number.isSafeInteger(ledger)&&ledger>0&&Number.isSafeInteger(index)&&index>=0;
      if(create){
        const a=tx.Amount,b=tx.Amount2;
        if(typeof a!=='string'&&typeof b!=='string')return;
        const token=typeof a==='string'?b:a,drops=typeof a==='string'?a:b;
        const currency=normalizeIssuedCurrency(token?.currency),issuer=token?.issuer;
        if(!currency||typeof token?.currency!=='string'||![3,40].includes(token.currency.length)||!address.test(issuer)||!this.cfg.permit(currency,issuer))return;
        if(!this.cfg.allowed()){this.stopped=true;return;}
        const roots=nodes.map((n:any)=>n.CreatedNode).filter((n:any)=>n?.LedgerEntryType==='AccountRoot'&&hex.test(n.NewFields?.AMMID));
        const root=roots[0]?.NewFields,amm=root?.Account;
        const fee=tx.TradingFee??0;
        if(!valid||roots.length!==1||root?.Balance!==drops||!address.test(amm)||!Number.isSafeInteger(Number(drops))||
            Number(drops)<=0||!Number.isFinite(Number(token.value))||Number(token.value)<=0||
            !Number.isInteger(fee)||fee<0||fee>1000){
          this.write(at,{type:'unresolved_create'});return;
        }
        if(this.seen.has(hash))return;
        if(this.pools.size>=1024||this.seen.size>=8192)throw Error('Launch capacity');
        this.seen.set(hash,at);
        const p={amm,currency,issuer,start:at,ledger,index,id:hash};
        this.write(at,{type:'launch',...p,xrp:Number(drops)/1e6,tokens:Number(token.value),fee});
        this.pools.set(amm,p);
        this.cfg.onLaunch?.({...p,xrp:Number(drops)/1e6,tokens:Number(token.value)},String(tx.Account??''));
        return;
      }
      for(const item of nodes){
        const n=item.ModifiedNode??item.DeletedNode,f=n?.FinalFields;
        if(!f||!['AccountRoot','AMM','RippleState'].includes(n.LedgerEntryType))continue;
        if(!withdraw&&n.LedgerEntryType!=='AccountRoot')continue;
        if(!withdraw&&n.PreviousFields?.Balance===undefined)continue;
        const p=this.pools.get(f.Account)??(withdraw?(this.pools.get(f.LowLimit?.issuer)??this.pools.get(f.HighLimit?.issuer)):undefined);
        if(!p||at-p.start>windowMs)continue;
        if(!this.cfg.allowed()){this.stopped=true;return;}
        if(!this.cfg.permit(p.currency,p.issuer)){
          this.write(at,{type:'interrupted',id:p.id});this.pools.delete(p.amm);continue;
        }
        if(!valid){this.write(at,{type:'interrupted',id:p.id});this.pools.delete(p.amm);continue;}
        if(ledger<p.ledger||(ledger===p.ledger&&index<=p.index))continue;
        const common={id:p.id,ledger,index,hash};
        if(withdraw){
          if(![tx.Asset,tx.Asset2].some(a=>a?.currency==='XRP')||
            ![tx.Asset,tx.Asset2].some(a=>a?.issuer===p.issuer&&normalizeIssuedCurrency(a.currency)===p.currency))continue;
          const pool=nodes.map((it:any)=>it.ModifiedNode??it.DeletedNode)
            .find((v:any)=>v?.LedgerEntryType==='AccountRoot'&&v.FinalFields?.Account===p.amm);
          const before=Number(pool?.PreviousFields?.Balance),after=Number(pool?.FinalFields?.Balance);
          const removed=nodes.some((v:any)=>v.DeletedNode?.LedgerEntryType==='AMM'&&v.DeletedNode?.FinalFields?.Account===p.amm);
          this.write(at,{...common,type:'withdraw',removed,xrpDrop:removed?1:before>0&&Number.isFinite(after)?1-after/before:null});
        }else{
          const exact=nodes.filter((v:any)=>v.ModifiedNode?.LedgerEntryType!=='AccountRoot'||v.ModifiedNode?.FinalFields?.Account===p.amm);
          const r=reserves({...e,meta:{...meta,AffectedNodes:exact}}).find(v=>v.flow.issuer===p.issuer&&v.flow.rawCurrency===p.currency);
          if(!r)continue;
          this.write(at,{...common,type:'swap',xrp:r.xrp,tokens:r.xrp/r.price,side:r.flow.side,volume:r.flow.volumeXRP});
        }
        p.ledger=ledger;p.index=index;
      }
    }catch{this.stopped=true;console.error('[B9] launch capture halted, verify history and capacity');}
  }
}
