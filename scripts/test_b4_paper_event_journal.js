#!/usr/bin/env node
/** PAPER B4 opt-in passive journal. All tests synthetic; no real database/RPC. */
'use strict';
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const assert=require('node:assert/strict');
const {B4PaperEventJournal}=require('../dist/research/b4PaperEventJournal');

const raw='52495A4C00000000000000000000000000000000';
const issuer='rpYYe5GQWX7hEPkyMGuDnaCvYM74BxtBLL';
const other='rPeUGJhb6DrrTSRA8WPnae8fv4x3P6G7HS';
const start=Date.parse('2026-12-15T10:00:00Z');
const hash=n=>n.toString(16).toUpperCase().padStart(64,'0');
const signal=(id=issuer,at=start)=>({
  rawCurrency:raw,issuer:id,signalAtMs:at,source:'burst_seen',
  signalQuote:{source:'amm',observedAtMs:at-5000,
    poolXRP:2000,poolTokens:100000,tradingFeeUnits:100}
});
const flow=(n,id=issuer,side='xrp_inflow')=>({
  txHash:hash(n),rawCurrency:raw,issuer:id,side,volumeXRP:20
});
const quote=at=>({source:'amm',observedAtMs:at,
  poolXRP:2100,poolTokens:99000,tradingFeeUnits:100});
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hunterix-b4-journal-'));
try{
  let at=start,allowed=true;
  const journal=new B4PaperEventJournal(dir,{now:()=>at,allowed:()=>allowed});
  assert.equal(journal.observeSignal(signal()),true);
  assert.equal(journal.observeSignal(signal()),false,'same issuer/day retry forbidden');
  assert.equal(journal.observeSignal(signal(other)),true,'issuer exact');
  at=start+10000;
  assert.equal(journal.observeValidatedFlow(flow(1),at),true);
  assert.equal(journal.observeValidatedFlow(flow(1),at+1),false,
    'same validated tx hash must not be written twice');
  assert.equal(journal.observeValidatedFlow(flow(2,other),at+1),true);
  assert.equal(journal.observeValidatedFlow(flow(3,issuer,'xrp_outflow'),at+2),true);
  assert.equal(journal.observeValidatedFlow({...flow(4),txHash:'BAD'},at+2),false);
  assert.equal(journal.observeValidatedFlow(flow(5,'rWrongIssuer'),at+2),false);
  assert.equal(journal.observeFetchedAmmQuote(raw,issuer,quote(start+30000),at),
    false,'future quote cannot be stored at earlier observation time');
  at=start+36000;
  assert.equal(journal.observeFetchedAmmQuote(raw,issuer,quote(at-1000),at),true);
  assert.equal(journal.observeFetchedAmmQuote(raw,issuer,quote(at-1000),at),false,
    'same underlying fetched quote only once');
  assert.equal(journal.observeFetchedAmmQuote(raw,issuer,quote(start+10000),at),false,
    'stale cached quote is not a new fresh quote');
  const stats=journal.expireAndReport();
  assert.equal(stats.signals,2);
  assert.equal(stats.validatedFlows,3);
  assert.equal(stats.freshAmmQuotes,1);
  assert.equal(stats.duplicateFlows,1);
  assert.equal(stats.failures,0);
  assert.equal(stats.active,2);
  const file=path.join(dir,'data','b4-event-capture','2026-12-15.jsonl');
  const data=fs.readFileSync(file,'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(data.filter(r=>r.type==='signal').length,2);
  assert.equal(data.filter(r=>r.type==='validated_amm_flow').length,3);
  assert.equal(data.filter(r=>r.type==='amm_quote_observed').length,1);
  assert(!fs.readFileSync(file,'utf8').includes('wallet') &&
    !fs.readFileSync(file,'utf8').includes('seed'),'never record wallets/secrets');
  assert.equal(fs.statSync(file).mode&0o777,0o600,'private disk permissions');
  assert(data.every(r=>r.schema===1));
  assert(data.filter(r=>r.type==='validated_amm_flow').every(r=>
    r.observationType==='validated_amm_swap_not_proven_organic_buyer'));
  allowed=false;
  at=start+40000;
  assert.equal(journal.observeValidatedFlow(flow(10),at),false,
    'capture must stop immediately if freeze/permission drops');
  allowed=true;
  at=start+92000;
  assert.equal(journal.expireAndReport().expired,2);
  assert.equal(journal.observeValidatedFlow(flow(11),at),false,
    'expired 90s window is permanently closed');
  const expired=fs.readFileSync(file,'utf8').trim().split('\n')
    .map(JSON.parse).filter(x=>x.type==='expired');
  assert.equal(expired.length,2);
  assert.equal(expired.find(x=>x.issuer===issuer).observedFlows,2);
  assert.equal(expired.find(x=>x.issuer===other).reason,'missing_quote_in_90s');
  // A restart must not permit a second same-day candidate or reuse the
  // partial pre-restart signal window to manufacture continuity.
  const restarted=new B4PaperEventJournal(dir,{now:()=>at,allowed:()=>allowed});
  assert.equal(restarted.observeSignal(signal()),false,
    'first signal per issue/day persists across restart');
  assert.equal(restarted.observeValidatedFlow(flow(1),at),false,
    'a recovered hash cannot be replayed without an active signal');
  assert.equal(restarted.expireAndReport().active,0,
    'a restart never pretends an old 90s window remained continuously observed');

  const emptyRoot=fs.mkdtempSync(path.join(os.tmpdir(),'hunterix-b4-symlink-'));
  try{
    fs.symlinkSync(dir,path.join(emptyRoot,'data'));
    assert.throws(()=>new B4PaperEventJournal(emptyRoot),/real local data directory/);
  }finally{fs.rmSync(emptyRoot,{force:true,recursive:true});}

  const source=fs.readFileSync(path.join(__dirname,'../src/index.ts'),'utf8');
  const price=fs.readFileSync(path.join(__dirname,'../src/market/ammPriceFetcher.ts'),'utf8');
  assert(source.includes("process.env.BOT_PAPER_B4_EVENT_CAPTURE === '1'"));
  assert(source.includes("readPaperEntryFreeze().reason!=='operator_freeze'"));
  assert(source.includes("paperTrader.getOpenPositions().length!==0"));
  assert(source.includes("process.env.TRADING_WALLET_SEED"));
  assert(source.includes("b4Capture?.observeValidatedFlow(flow,now)"));
  assert(source.includes("b4Capture.observeSignal({"));
  assert(price.includes('onFreshAmmQuote'));
  assert(price.includes('this.onFreshAmmQuote(ammCurrency,issuer,observed)'));
  assert.equal(source.includes('b4Capture.openTrade'),false);
  assert.equal(source.includes('b4Capture.tryOpenTrade'),false);
  console.log('PASS B4 passive capture: explicit PAPER-only gated hook, exact issuer, per-hash flow, 90s expiry, first/day, fresh AMM quote provenance, strict file size/mode, stop-on-unfreeze, zero RPC/trades');
}finally{fs.rmSync(dir,{force:true,recursive:true});}
