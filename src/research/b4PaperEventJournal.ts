/**
 * Opt-in PAPER-only B4 transaction/AMM quote observation journal.
 *
 * NOT an entry system; never imports PaperTrader, TDE or an XRPL client,
 * never makes RPC calls or writes to an existing PAPER SQLite database.
 * Only observes validated AMM flows supplied by the preexisting
 * classifyValidatedAmmFlow callback and AMM quotes already fetched by
 * existing code paths. No wallet addresses, account secrets or order submits.
 *
 * One attempt per exact issuer/UTC day. Includes expired/no-quote attempts.
 * Records raw source observation timestamps (NOT assumed execution times).
 */
import fs from 'node:fs';
import path from 'node:path';
import { readPaperEntryFreeze } from '../risk/paperEntryFreeze';
import type { ValidatedAmmFlow } from '../diagnostics/xrplAmmFlowEvidence';
import type { B4Quote, B4Signal } from './b4EarlyFlowProbe';

const CAPTURE_DIR='b4-event-capture';
const SCHEMA_VERSION=1;
const MAX_DAILY_BYTES=4*1024*1024;
const MAX_ACTIVE=128;
const MAX_SEEN=24000;
const EXPIRY_MS=90_000;
const KEEP_DAYS=7;
const HEX_HASH=/^[a-fA-F0-9]{64}$/;
const ISSUE_RAW=/^(?:[A-Fa-f0-9]{40}|[A-Za-z0-9]{3})$/;
const ISSUER=/^r[1-9A-HJ-NP-Za-km-z]{24,34}$/;

type JournalSignal = B4Signal;
type Attempt = { signal: JournalSignal; id: string;
  flows: number; quotes: number; lastQuoteAt: number | null };

export type B4CaptureStats={
  signals:number;validatedFlows:number;freshAmmQuotes:number;
  expired:number;ignored:number;duplicateFlows:number;
  failures:number;active:number;
};

export class B4PaperEventJournal {
  private readonly dir:string;
  private readonly attempts=new Map<string,Attempt>();
  private readonly seenDays=new Set<string>();
  private readonly seenHashes=new Set<string>();
  private readonly now:()=>number;
  private readonly allowed:()=>boolean;
  private blocked=false;
  private nSignals=0;
  private nFlows=0;
  private nQuotes=0;
  private nExpired=0;
  private nIgnored=0;
  private nDuplicate=0;
  private nFailures=0;
  private lastPrune=0;

  private listener?: (type:string,at:number,data:Record<string,unknown>)=>void;
  constructor(root:string, opts?:{listener?:(type:string,at:number,data:Record<string,unknown>)=>void; now?:()=>number; allowed?:()=>boolean}) {
    const base=path.resolve(root);
    const data=path.join(base,'data');
    // Refuse symlinked parent/target. Never follow an operator-provided
    // arbitrary output path or touch the trading SQLite.
    if(fs.existsSync(data)) {
      const st=fs.lstatSync(data);
      if(!st.isDirectory()||st.isSymbolicLink())
        throw Error('B4 journal requires real local data directory');
    }else fs.mkdirSync(data,{recursive:true,mode:0o700});
    this.dir=path.join(data,CAPTURE_DIR);
    if(fs.existsSync(this.dir)) {
      const st=fs.lstatSync(this.dir);
      if(!st.isDirectory()||st.isSymbolicLink())
        throw Error('B4 journal must not follow a symlink');
    }else fs.mkdirSync(this.dir,{mode:0o700});
    this.listener=opts?.listener;
    this.now=opts?.now||Date.now;
    this.allowed=opts?.allowed||(()=>readPaperEntryFreeze(base).reason==='operator_freeze');
    this.recoverCurrentDayDedup();
  }

  private recoverCurrentDayDedup():void {
    // Preserve one-attempt/day and exact-tx hash dedup across process restarts.
    // Recovery never reactivates an old 90-second observation window.
    const file=path.join(this.dir,this.day(this.now())+'.jsonl');
    if(!fs.existsSync(file))return;
    const st=fs.lstatSync(file);
    if(!st.isFile()||st.isSymbolicLink()||st.size>MAX_DAILY_BYTES)
      throw Error('B4 existing daily journal is unsafe or oversized');
    const data=fs.readFileSync(file,'utf8');
    for(const line of data.split('\n')){
      if(!line.trim())continue;
      let record:any;
      try{record=JSON.parse(line);}catch{
        // Incomplete/corrupt journal prevents silent duplicate inference.
        throw Error('B4 existing daily journal contains invalid JSON');
      }
      if(record.schema!==SCHEMA_VERSION)continue;
      if(['signal','signal_unquotable'].includes(record.type) &&
          typeof record.signalId==='string' && record.signalId.length<200)
        this.seenDays.add(record.signalId);
      if(record.type==='validated_amm_flow' && typeof record.txHash==='string' &&
          HEX_HASH.test(record.txHash))this.seenHashes.add(record.txHash.toUpperCase());
    }
  }

  private key(raw:string,issuer:string){return raw+':'+issuer;}
  private day(at:number){return new Date(at).toISOString().slice(0,10);}
  private dayKey(raw:string,issuer:string,at:number){
    return this.key(raw,issuer)+':'+this.day(at);
  }

  private append(type:string,atMs:number,data:Record<string,unknown>):boolean {
    if(this.blocked)return false;
    try {
      const stamp=this.day(atMs);
      const file=path.join(this.dir,stamp+'.jsonl');
      const entry=JSON.stringify({schema:SCHEMA_VERSION,type,atMs,...data})+'\n';
      const flags=fs.constants.O_WRONLY|fs.constants.O_APPEND|
        fs.constants.O_CREAT|(fs.constants.O_NOFOLLOW||0);
      const fd=fs.openSync(file,flags,0o600);
      try {
        const st=fs.fstatSync(fd);
        if(!st.isFile()||st.size+Buffer.byteLength(entry)>MAX_DAILY_BYTES)
          throw Error('B4 daily file size exceeded or path is not regular file');
        fs.writeSync(fd,entry);
      }finally{fs.closeSync(fd);}
      if(atMs-this.lastPrune>3600000)this.prune(atMs);
      try{this.listener?.(type,atMs,data);}catch{this.listener=undefined;}
      return true;
    }catch {
      this.nFailures++;
      this.blocked=true; // fail closed permanently, never break trading path
      return false;
    }
  }

  private prune(atMs:number) {
    this.lastPrune=atMs;
    const oldest=this.day(atMs-KEEP_DAYS*86400000);
    // Remove only dated .jsonl files created in the dedicated local dir.
    // Never operate on the active bot database or arbitrary filenames.
    for(const name of fs.readdirSync(this.dir)){
      if(!/^\d{4}-\d{2}-\d{2}[.]jsonl$/.test(name) ||
        name.slice(0,10)>=oldest)continue;
      const full=path.join(this.dir,name),st=fs.lstatSync(full);
      if(st.isFile()&&!st.isSymbolicLink())fs.unlinkSync(full);
    }
    // The hash set is a bounded in-memory safety aid, not a persistent
    // claim of no repeats across a process restart.
    if(this.seenHashes.size>MAX_SEEN)this.seenHashes.clear();
  }

  private expire(atMs:number){
    for(const [key,r] of this.attempts){
      if(atMs-r.signal.signalAtMs<=EXPIRY_MS)continue;
      this.append('expired',atMs,{
        signalId:r.id,rawCurrency:r.signal.rawCurrency,issuer:r.signal.issuer,
        signalAtMs:r.signal.signalAtMs,
        observedFlows:r.flows,observedQuotes:r.quotes,
        lastQuoteAtMs:r.lastQuoteAt,reason:r.quotes?'window_elapsed':'missing_quote_in_90s'
      });
      this.attempts.delete(key);this.nExpired++;
    }
  }

  /**
   * The B4 signal must have already passed existing qualified observation
   * gates. This method creates NO new signal, watch, or transaction on its own.
   */
  observeSignal(signal:JournalSignal):boolean {
    if(this.blocked||!this.allowed())return false;
    const at=this.now();
    if(!ISSUER.test(signal.issuer)||!ISSUE_RAW.test(signal.rawCurrency) ||
       !Number.isSafeInteger(signal.signalAtMs) ||
       signal.signalAtMs>at+1000||at-signal.signalAtMs>30_000 ||
       !['burst_seen','momentum_seen'].includes(signal.source)) {
      this.nIgnored++;return false;
    }
    this.expire(at);
    const id=this.dayKey(signal.rawCurrency,signal.issuer,signal.signalAtMs);
    if(this.seenDays.has(id)||this.attempts.size>=MAX_ACTIVE){
      this.nIgnored++;return false;
    }
    this.seenDays.add(id); // consume first attempted episode, even if invalid
    const q=signal.signalQuote;
    const good=q && q.source==='amm'&&
      Number.isSafeInteger(q.observedAtMs)&&q.observedAtMs<=signal.signalAtMs &&
      signal.signalAtMs-q.observedAtMs<=15_000&&
      Number.isFinite(q.poolXRP)&&q.poolXRP>0 &&
      Number.isFinite(q.poolTokens)&&q.poolTokens>0 &&
      Number.isInteger(q.tradingFeeUnits)&&q.tradingFeeUnits>=0&&q.tradingFeeUnits<=1000;
    if(!good) {
      this.append('signal_unquotable',at,{
        signalId:id,rawCurrency:signal.rawCurrency,
        issuer:signal.issuer,source:signal.source,
        signalAtMs:signal.signalAtMs,reason:'missing_or_stale_initial_amm_quote'});
      this.nIgnored++;return false;
    }
    if(!this.append('signal',at,{
      signalId:id,rawCurrency:signal.rawCurrency,
      issuer:signal.issuer,source:signal.source,
      signalAtMs:signal.signalAtMs,signalQuote:q
    }))return false;
    this.attempts.set(this.key(signal.rawCurrency,signal.issuer),
      {signal,id,flows:0,quotes:0,lastQuoteAt:null});
    this.nSignals++;return true;
  }

  observeValidatedFlow(flow:ValidatedAmmFlow,atMs=this.now()):boolean {
    if(this.blocked||!this.allowed())return false;
    this.expire(this.now());
    const r=this.attempts.get(this.key(flow.rawCurrency,flow.issuer));
    if(!r||!flow.txHash||!HEX_HASH.test(flow.txHash)||
      !['xrp_inflow','xrp_outflow'].includes(flow.side)||
      !Number.isFinite(flow.volumeXRP)||flow.volumeXRP<=0||
      !Number.isSafeInteger(atMs)||
      atMs<r.signal.signalAtMs||atMs>r.signal.signalAtMs+EXPIRY_MS){
      this.nIgnored++;return false;
    }
    const hash=flow.txHash.toUpperCase();
    if(this.seenHashes.has(hash)){this.nDuplicate++;return false;}
    if(!this.append('validated_amm_flow',atMs,{
      signalId:r.id,rawCurrency:flow.rawCurrency,issuer:flow.issuer,
      txHash:hash,side:flow.side,volumeXRP:flow.volumeXRP,
      observationType:'validated_amm_swap_not_proven_organic_buyer'
    }))return false;
    this.seenHashes.add(hash);
    r.flows++;this.nFlows++;return true;
  }

  /** No RPC fetch; caller supplies a newly fetched AMM quote from an
   * existing scanner/stream request, not a fresh request from B4.
   */
  observeFetchedAmmQuote(rawCurrency:string,issuer:string,
    quote:B4Quote,atMs=this.now()):boolean {
    if(this.blocked||!this.allowed())return false;
    this.expire(this.now());
    const r=this.attempts.get(this.key(rawCurrency,issuer));
    if(!r||!quote||quote.source!=='amm'||
      !Number.isSafeInteger(atMs)||
      !Number.isSafeInteger(quote.observedAtMs) ||
      quote.observedAtMs<r.signal.signalAtMs||
      quote.observedAtMs>atMs || atMs-quote.observedAtMs>15_000 ||
      atMs>r.signal.signalAtMs+EXPIRY_MS ||
      !(Number.isFinite(quote.poolXRP)&&quote.poolXRP>0) ||
      !(Number.isFinite(quote.poolTokens)&&quote.poolTokens>0) ||
      !Number.isInteger(quote.tradingFeeUnits) ||
      quote.tradingFeeUnits<0||quote.tradingFeeUnits>1000) {
      this.nIgnored++;return false;
    }
    if(r.lastQuoteAt===quote.observedAtMs)return false;
    if(!this.append('amm_quote_observed',atMs,{
      signalId:r.id,rawCurrency,issuer,signalAtMs:r.signal.signalAtMs,quote
    }))return false;
    r.lastQuoteAt=quote.observedAtMs;
    r.quotes++;this.nQuotes++;return true;
  }

  expireAndReport(atMs=this.now()):B4CaptureStats {
    if(!this.blocked&&this.allowed())this.expire(atMs);
    return {signals:this.nSignals,validatedFlows:this.nFlows,
      freshAmmQuotes:this.nQuotes,expired:this.nExpired,
      ignored:this.nIgnored,duplicateFlows:this.nDuplicate,
      failures:this.nFailures,active:this.attempts.size};
  }
}
