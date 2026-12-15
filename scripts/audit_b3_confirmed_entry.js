#!/usr/bin/env node
/**
 * HUNTERIX B3 pre-registered on 2026-12-15. Earliest post-signal
 * confirmation price is the actual hypothetical ENTRY price, not the
 * earlier B2 signal price. Historical dates are development only.
 * No trading, provider/RPC, PM2, DB writes or permission changes.
 */
'use strict';
const fs=require('node:fs'),SQLite=require('better-sqlite3');
const abc=require('./audit_abc_shadow_edge');
const early=require('./audit_early_burst_shadow');

const PRE_REGISTERED_UTC='2026-12-15T00:00:00.000Z';
const HOLDOUT_START_UTC='2026-12-16T00:00:00.000Z';
const RULES=Object.freeze({
  confirmMinMs:120000,confirmMaxMs:480000,
  featureMaxAgeMs:120000,featureAfterSignalMs:60000,
  minPoolXrpReserve:900,minRetainedReserveRatio:0.85,
  minSignalToConfirmSpotMovePct:-8,maxSignalToConfirmSpotMovePct:30,
  minUniqueBuyers5m:3,minBuyCount5m:3,minBuyVolume5m:20,
  minBuySellRatio:1.5,maxAttemptsPerIssuePerUtcDay:1,
  hypotheticalSizeXRP:5,exitMinutes:[10,30,60]
});
const fmt=x=>x===null||x===undefined||!Number.isFinite(x)?'n/a':x.toFixed(4);
const issueKey=c=>c.raw+':'+c.issuer;
const dayKey=c=>issueKey(c)+':'+new Date(c.time).toISOString().slice(0,10);
const count=(o,k)=>{o[k]=(o[k]||0)+1};
function decision(c,q,f){
  const fields=['buy_count_5m','unique_buyers_5m','buy_volume_5m','sell_volume_5m'];
  if(!f||fields.some(k=>typeof f[k]!=='number'||!Number.isFinite(f[k])||f[k]<0))
    return {ok:false,reason:'missing_confirmation_wallet_pressure'};
  if(!q||q.source!=='amm'||!(q.pool_xrp_reserve>0)||!(q.pool_token_reserve>0))
    return {ok:false,reason:'unusable_confirmation_quote'};
  if(q.pool_xrp_reserve<RULES.minPoolXrpReserve ||
     q.pool_xrp_reserve/c.quote.pool_xrp_reserve<RULES.minRetainedReserveRatio)
    return {ok:false,reason:'low_depth_or_pool_drain'};
  const signalSpot=c.quote.pool_xrp_reserve/c.quote.pool_token_reserve;
  const confirmedSpot=q.pool_xrp_reserve/q.pool_token_reserve;
  const change=100*(confirmedSpot/signalSpot-1);
  if(!Number.isFinite(change)||
     change<RULES.minSignalToConfirmSpotMovePct||
     change>RULES.maxSignalToConfirmSpotMovePct)
    return {ok:false,reason:'dump_or_already_chasing'};
  if(f.unique_buyers_5m<RULES.minUniqueBuyers5m ||
     f.buy_count_5m<RULES.minBuyCount5m ||
     f.buy_volume_5m<RULES.minBuyVolume5m ||
     f.buy_volume_5m<RULES.minBuySellRatio*Math.max(1,f.sell_volume_5m))
    return {ok:false,reason:'weak_confirmation_breadth'};
  return {ok:true,reason:'confirmed_candidate',spotChangePct:change};
}
function confirmation(db,c,hasTokens){
  // FIRST quote, not first good-looking quote: do not cherry-pick later prices.
  const q=db.prepare('SELECT * FROM paper_amm_reserve_evidence WHERE '+
    'raw_currency=? AND token_issuer=? AND observed_at>=? AND observed_at<=? '+
    'ORDER BY observed_at ASC LIMIT 1').get(c.raw,c.issuer,
      c.time+RULES.confirmMinMs,c.time+RULES.confirmMaxMs);
  if(!q)return {status:'missing_confirmation_quote'};
  const gate=abc.entryGate(q);
  if(!gate.ok)return {status:'confirmation_amm_gate_reject',quote:q,
    decision:{ok:false,reason:gate.reason}};
  const aliases=abc.safeAliases(db,c.raw,c.issuer,hasTokens);
  const f=abc.selectFeature(db,aliases,c.issuer,q.observed_at,'signals',q.observed_at);
  if(!f||!Number.isSafeInteger(f.timestamp)||
     f.timestamp>q.observed_at||
     q.observed_at-f.timestamp>RULES.featureMaxAgeMs||
     f.timestamp<c.time+RULES.featureAfterSignalMs)
    return {status:'missing_post_signal_feature',quote:q};
  const d=decision(c,q,f);
  return {status:'paired',quote:q,feature:f,decision:d,
    confirmedAt:q.observed_at,delayMs:q.observed_at-c.time,
    featureAgeMs:q.observed_at-f.timestamp};
}
function select(db,opt,now=Date.now()){
  if(opt.cohort!=='signals'||opt.includeUntagged)
    throw Error('B3 requires tagged --cohort=signals; no include-untagged');
  const base=abc.makeCandidates(db,opt,now),records=[],selection={};
  if(base.fatal)return {base,records,selection};
  const seen=new Set();
  const hasTokens=Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='tokens'").get());
  for(const c of base.candidates){
    if(!early.earlyDecision(c).ok){count(selection,'B2_rejected');continue;}
    const key=dayKey(c);
    if(seen.has(key)){count(selection,'same_issue_day_suppressed');continue;}
    seen.add(key); // IMPORTANT: before looking at confirmation or P&L
    const conf=confirmation(db,c,hasTokens);
    count(selection,conf.status);
    if(conf.status==='paired'){
      count(selection,conf.decision.reason);
      count(selection,conf.decision.ok?'B3_accepted':'B3_rejected');
    }
    records.push({c,conf});
  }
  selection.B2_first_issue_day=records.length;
  selection.distinctIssues=new Set(records.map(x=>issueKey(x.c))).size;
  return {base,records,selection};
}
function isSelected(record,arm){
  if(arm==='B2')return true;
  if(record.conf.status!=='paired')return false;
  if(arm==='delayed')return true;
  if(arm==='B3')return record.conf.decision.ok;
  if(arm==='rejected')return !record.conf.decision.ok;
  throw Error('Invalid arm '+arm);
}
function summarize(db,records,mins,arm,now=Date.now()){
  const selected=records.filter(r=>isSelected(r,arm));
  const status={},quoted=[];
  for(const r of selected){
    const c=arm==='B2'?r.c:
      {...r.c,time:r.conf.confirmedAt,quote:r.conf.quote};
    const out=abc.outcomeForCandidate(db,c,mins,now);
    count(status,out.status);
    if(out.status!=='complete')continue;
    const q=abc.scenario(RULES.hypotheticalSizeXRP,c.quote,out.exit);
    if(!q){count(status,'scenario_unquotable');continue;}
    quoted.push({c,q});
  }
  const metrics=early.computeMetrics(quoted.map(x=>x.q));
  const sums=new Map();
  for(const r of quoted){
    const k=issueKey(r.c),o=sums.get(k)||{key:k,label:r.c.label,n:0,netXRP:0};
    o.n++;o.netXRP+=r.q.pnlXRP;sums.set(k,o);
  }
  const issues=[...sums.values()].sort((a,b)=>b.netXRP-a.netXRP);
  const highest=issues.find(x=>x.netXRP>0);
  return {arm,selected:selected.length,status,quoted,metrics,issues,
    distinctQuotedIssues:issues.length,topPositive:highest||null,
    withoutTop:highest?metrics.netXRP-highest.netXRP:metrics.netXRP};
}
function analyze(db,opt,now=Date.now()){
  const selected=select(db,opt,now);
  if(selected.base.fatal)return {...selected,horizons:{}};
  const horizons={};
  for(const mins of RULES.exitMinutes)
    horizons[mins]=Object.fromEntries(['B2','delayed','B3','rejected']
      .map(arm=>[arm,summarize(db,selected.records,mins,arm,now)]));
  return {...selected,horizons};
}
function format(r){
  const m=r.metrics;
  return r.arm+': selected='+r.selected+' quoted='+m.n+
    ' unresolved='+(r.selected-m.n)+
    ' distinct_quoted_issues='+r.distinctQuotedIssues+
    ' net='+fmt(m.netXRP)+' XRP return='+fmt(m.returnOnCommittedPct)+
    '% win='+fmt(m.winPct)+'% PF='+fmt(m.pf)+
    ' excluding_top_positive_issue='+fmt(r.withoutTop)+
    ' status='+JSON.stringify(r.status);
}
function cli(args,now=Date.now()){
  const opt=abc.readOptions(args);
  if(opt.fromMs===null||opt.toMs===null)
    throw Error('B3 requires --from and --to explicit UTC bounds');
  if(!fs.existsSync(opt.path)||!fs.statSync(opt.path).isFile())
    throw Error('Expected existing PAPER SQLite file');
  const db=new SQLite(opt.path,{readonly:true,fileMustExist:true});
  try{
    db.pragma('query_only = ON');
    const x=analyze(db,opt,now);
    console.log('=== HUNTERIX B3 TWO-STAGE ENTRY, RESEARCH ONLY ===');
    console.log('Event-time cohort',new Date(opt.fromMs).toISOString(),
      'to',new Date(opt.toMs).toISOString());
    console.log('Pre-registration:',PRE_REGISTERED_UTC,
      'prospective period begins:',HOLDOUT_START_UTC);
    console.log(opt.fromMs<Date.parse(HOLDOUT_START_UTC)
      ?'HISTORICAL DEVELOPMENT DATA — NOT A FORWARD VALIDATION'
      :'POST-REGISTRATION COHORT — NOT EXECUTABLE TRADE VALIDATION');
    console.log('Frozen rules:',JSON.stringify(RULES));
    console.log('First B2 signal/issue/UTC day; attempt consumes slot even when rejected.');
    console.log('Confirmation = first issuer-exact AMM +2..8m, post-signal feature recorded before quote.');
    console.log('Hypothetical buy AT CONFIRMATION, exits measured from confirmation.');
    console.log('Base A candidates:',x.base.data.candidates.length,
      'B2 first/day:',x.records.length,
      'distinct issues:',x.selection.distinctIssues||0);
    console.log('Pre-entry selection:',JSON.stringify(x.selection));
    if(x.base.fatal){console.log('REQUIRED TABLES MISSING');return x;}
    for(const mins of RULES.exitMinutes){
      console.log('\nHorizon +'+mins+'m measured AFTER EACH ENTRY timestamp:');
      for(const arm of ['B2','delayed','B3','rejected'])
        console.log('  '+format(x.horizons[mins][arm]));
      const y=x.horizons[mins].B3,top=y.topPositive;
      if(top)console.log('  top B3 positive: '+top.label+' '+top.key+
        ' episodes='+top.n+' net='+fmt(top.netXRP)+' XRP');
      if(y.metrics.n<100||y.distinctQuotedIssues<30)
        console.log('  NOT VALIDATED: B3 quoted fewer than 100 OR fewer than 30 distinct issuers.');
      if(y.metrics.n<y.selected)
        console.log('  Missing future quotes are UNKNOWN, never counted as zero-PnL trades.');
    }
    console.log('\nB2=immediate source signal; delayed=all paired quotes at confirmation time;');
    console.log('B3=post-signal quality-gated subset; rejected=delayed paired quotes excluded by B3.');
    console.log('B2 vs delayed is NOT matched entry timing. Sparse prices do not prove fillability.');
    console.log('No live routes, stops, TP, transfer fees, actual wallet independence or TDE replay.');
    console.log('No trading, provider/RPC, DB writes, PM2, deployment or unfreeze.');
    return x;
  }finally{db.close();}
}
if(require.main===module)try{cli(process.argv.slice(2));}
catch(e){console.error('B3 STUDY BLOCKED:',e.message);process.exitCode=2;}
module.exports={PRE_REGISTERED_UTC,HOLDOUT_START_UTC,RULES,
  issueKey,dayKey,decision,confirmation,select,isSelected,summarize,analyze,cli};
