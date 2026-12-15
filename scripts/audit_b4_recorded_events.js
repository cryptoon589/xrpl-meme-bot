#!/usr/bin/env node
/**
 * Reconstruct B4 classification ONLY from future opt-in JSONL evidence.
 * Never creates a fill or P&L and never fetches RPC. No training or tuning.
 * Explicit sequence/order provenance: replay only previously captured events.
 */
'use strict';
const fs=require('node:fs'),path=require('node:path');
const {B4EarlyFlowProbe}=require('../dist/research/b4EarlyFlowProbe');

const DATE=/^\d{4}-\d{2}-\d{2}$/;
const ISSUE=/^r[1-9A-HJ-NP-Za-km-z]{24,34}$/;
const HASH=/^[0-9A-Fa-f]{64}$/;
function load(pathToFile){
  const p=path.resolve(pathToFile);
  if(!/\d{4}-\d{2}-\d{2}[.]jsonl$/.test(path.basename(p)))
    throw Error('Expected dated B4 JSONL evidence file');
  const st=fs.lstatSync(p);
  if(!st.isFile()||st.isSymbolicLink()||st.size>4*1024*1024)
    throw Error('B4 evidence file is unsafe/oversize');
  return fs.readFileSync(p,'utf8').split('\n').filter(Boolean).map(line=>{
    const r=JSON.parse(line);
    if(r.schema!==1)throw Error('Unsupported B4 capture schema');
    if(!Number.isSafeInteger(r.atMs))throw Error('Missing/invalid observation timestamp');
    return r;
  });
}
function loadMany(files){
  if(!files.length || files.length>3)
    throw Error('Provide 1..3 chronologically adjacent B4 daily JSONL files');
  const sorted=[...files].sort((a,b)=>path.basename(a).localeCompare(path.basename(b)));
  const seen=new Set();
  for(let i=0;i<sorted.length;i++){
    const date=path.basename(sorted[i]).slice(0,10);
    if(seen.has(date))throw Error('Duplicate B4 capture date is ambiguous');
    seen.add(date);
    if(i){
      const prev=Date.parse(path.basename(sorted[i-1]).slice(0,10)+'T00:00:00Z');
      const cur=Date.parse(date+'T00:00:00Z');
      if(cur-prev!==86400000)throw Error('B4 daily files must be consecutive UTC days');
    }
  }
  return sorted.flatMap(file=>load(file));
}
function analyze(entries){
  const states=new Map(),out={signals:0,unquotableSignals:0,flows:0,
    usableFlowObservations:0,observedQuotes:0,eligible:0,
    rejected:0,noValidConfirmation:0,duplicates:0,
    incomplete:0,expiredWithMissingQuote:0,unexpected:0,reasons:{},examples:[]};
  function reason(k){out.reasons[k]=(out.reasons[k]||0)+1;}
  for(const e of entries){
    if(e.type==='signal_unquotable'){
      out.unquotableSignals++;reason('unquotable_initial_amm');continue;
    }
    if(e.type==='signal'){
      out.signals++;
      if(typeof e.signalId!=='string'||states.has(e.signalId)||
         !ISSUE.test(e.issuer)){out.duplicates++;continue;}
      try{
        states.set(e.signalId,{probe:new B4EarlyFlowProbe({
          rawCurrency:e.rawCurrency,issuer:e.issuer,
          signalAtMs:e.signalAtMs,signalQuote:e.signalQuote,
          source:e.source}),signalAt:e.signalAtMs,status:null,
          quoteSeen:0,flowsSeen:0,expired:false,label:e.rawCurrency});
      }catch {out.unexpected++;reason('invalid_source_signal');}
      continue;
    }
    if(!['validated_amm_flow','amm_quote_observed','expired'].includes(e.type))
      continue;
    const s=states.get(e.signalId);
    if(!s){out.unexpected++;continue;}
    if(e.type==='validated_amm_flow'){
      out.flows++;
      if(!HASH.test(e.txHash)||!['xrp_inflow','xrp_outflow'].includes(e.side)||
         e.observationType!=='validated_amm_swap_not_proven_organic_buyer'){
        out.unexpected++;continue;
      }
      s.flowsSeen++;
      const ok=s.probe.observeValidatedFlow({
        rawCurrency:e.rawCurrency,issuer:e.issuer,
        txHash:e.txHash,side:e.side,volumeXRP:e.volumeXRP
      },e.atMs);
      if(ok)out.usableFlowObservations++;
      else out.duplicates++;
    }else if(e.type==='amm_quote_observed'){
      out.observedQuotes++;s.quoteSeen++;
      if(!s.status){
        try{
          const outcome=s.probe.evaluate(e.atMs,e.quote);
          if(outcome.status!=='pending')s.status=outcome;
        }catch{out.unexpected++;}
      }
    }else if(e.type==='expired'){
      s.expired=true;
      if(e.reason==='missing_quote_in_90s')out.expiredWithMissingQuote++;
      if(!s.status){
        try{
          const outcome=s.probe.evaluate(s.signalAt+90001,null);
          if(outcome.status!=='pending')s.status=outcome;
        }catch{out.unexpected++;}
      }
    }
  }
  for(const [id,s] of states){
    if(!s.status){out.incomplete++;continue;}
    if(s.status.status==='eligible')out.eligible++;
    else if(s.status.status==='rejected'){
      out.rejected++;
      if(s.status.reason==='no_valid_confirmation_within_90s')
        out.noValidConfirmation++;
    }
    reason(s.status.reason);
    if(out.examples.length<12)out.examples.push({
      issue:id,decision:s.status.status,
      reason:s.status.reason,flows:s.flowsSeen,quotes:s.quoteSeen
    });
  }
  return out;
}
function cli(args){
  if(args.length<1||args.length>3)
    throw Error('Usage: node audit_b4_recorded_events.js <day1.jsonl> [day2.jsonl] [day3.jsonl]');
  // An episode can start before UTC midnight and expire after midnight.
  // Replay adjacent daily files together to preserve its terminal outcome.
  const data=loadMany(args),out=analyze(data);
  console.log('=== B4 PROSPECTIVE EVENT JOURNAL — CLASSIFICATION ONLY ===');
  console.log('Sources:',args.map(x=>path.basename(x)).sort().join(','),'records:',data.length);
  if(args.length===1)console.log('BOUNDARY WARNING: include adjacent UTC day files if any 90s window crosses midnight.');
  console.log(JSON.stringify(out,null,2));
  console.log('No tx hash or XRP inflow establishes independent organic buyers.');
  console.log('Missing/stale post-flow quotes, restarts and partial windows are never positive trades.');
  console.log('No backtest P&L, fill, RPC call, PM2 action, entry/unfreeze or DB writes.');
  return out;
}
if(require.main===module)try{cli(process.argv.slice(2));}
catch(e){console.error('B4 JOURNAL AUDIT FAILED:',e.message);process.exitCode=2;}
module.exports={load,loadMany,analyze,cli};
