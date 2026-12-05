#!/usr/bin/env node
/**
 * HUNTERIX PAPER – READ ONLY, observation-limited exit-policy counterfactual.
 *
 * Simulates only the price/liquidity/time-dependent subset of the real burst
 * checkExits / partialClose / closePosition logic from V2.1.5.
 * NEVER claims executable stops/TPs, a reconstructed PAPER trade, quote
 * timeliness at the unobserved trigger, or replay of trade pressure kills.
 *
 * Entry candidates come from the previously frozen A proxy + B2 shadow;
 * only the source AMM evidence table is used for later price and sell quotes.
 * Does NOT modify DB, PM2, operator freeze, wallet or production code.
 */
'use strict';
const fs=require('node:fs');
const SQLite=require('better-sqlite3');
const {estimateAmmBuy,estimateAmmSell}=require('../dist/paper/ammExecutionQuote');
const {PROFILES}=require('../dist/execution/tradeProfiles');
const abc=require('./audit_abc_shadow_edge');
const b2=require('./audit_early_burst_shadow');

const ADDITIONAL_FEE=0.003;
const SIZE_XRP=5;
const MAX_MINUTES=90;
const PROFILE_NAMES=['BURST_SCALP','NEW_LAUNCH'];
const issuerPattern=/^r[1-9A-HJ-NP-Za-km-z]{24,34}$/;

function readArguments(args) {
  const focus=args.find(x=>x.startsWith('--focus-issuer='));
  const focusIssuer=focus?focus.slice('--focus-issuer='.length):null;
  if(focusIssuer && !issuerPattern.test(focusIssuer))
    throw Error('Invalid exact XRPL issuer for --focus-issuer');
  const opts=abc.readOptions(args.filter(x=>!x.startsWith('--focus-issuer=')));
  if(opts.cohort!=='signals')
    throw Error('Observation exit study requires --cohort=signals');
  return {opts,focusIssuer};
}
function validSample(r){
  return Boolean(r && r.source==='amm' &&
    Number.isFinite(r.pool_xrp_reserve) && r.pool_xrp_reserve>0 &&
    Number.isFinite(r.pool_token_reserve) && r.pool_token_reserve>0 &&
    Number.isInteger(r.trading_fee_units) &&
    r.trading_fee_units>=0 && r.trading_fee_units<=1000 &&
    Number.isSafeInteger(r.observed_at));
}
function buildEntry(c,profile){
  if(!PROFILE_NAMES.includes(profile))throw Error('Unknown profile '+profile);
  const reserve=c.quote;
  if(!validSample(reserve))return null;
  const buy=estimateAmmBuy(SIZE_XRP,reserve.pool_xrp_reserve,
    reserve.pool_token_reserve,reserve.trading_fee_units);
  if(!buy)return null;
  return {c,profile:PROFILES[profile],profileName:profile,buy,
    entrySpot:reserve.pool_xrp_reserve/reserve.pool_token_reserve,
    originalTokens:buy.amountOut,remainingTokens:buy.amountOut,
    returnedXRP:0,costXRP:SIZE_XRP*(1+ADDITIONAL_FEE),
    bestSpot:reserve.pool_xrp_reserve/reserve.pool_token_reserve,
    tp1:false,tp2:false,trailActive:false,legs:[],
    status:'OPEN',reason:null,lastObservedAt:c.time};
}
/** Quote every sale ONLY at actually recorded AMM reserves, never at a threshold. */
function sellFraction(state,sample,fractionOfOriginal,reason) {
  const tokens=Math.min(state.remainingTokens,
    state.originalTokens*fractionOfOriginal);
  if(tokens<=0)return false;
  const q=estimateAmmSell(tokens,sample.pool_token_reserve,
    sample.pool_xrp_reserve,sample.trading_fee_units);
  if(!q)return false;
  const proceeds=q.amountOut*(1-ADDITIONAL_FEE);
  state.remainingTokens=Math.max(0,state.remainingTokens-tokens);
  state.returnedXRP+=proceeds;
  state.legs.push({at:sample.observed_at,minutes:(sample.observed_at-state.c.time)/60000,
    reason,tokens,fracOfOriginal:tokens/state.originalTokens,
    netXRP:proceeds,spotChangePct:100*((sample.pool_xrp_reserve/sample.pool_token_reserve)/state.entrySpot-1),
    quoteImpactPct:q.priceImpactPct});
  return true;
}
function markRemaining(state,sample) {
  if(state.remainingTokens<=0)return 0;
  const q=estimateAmmSell(state.remainingTokens,sample.pool_token_reserve,
    sample.pool_xrp_reserve,sample.trading_fee_units);
  return q?q.amountOut*(1-ADDITIONAL_FEE):null;
}
function replay(c,samples,profileName) {
  const state=buildEntry(c,profileName);
  if(!state)return {status:'ENTRY_UNQUOTABLE',profileName};
  let previous=c.time;
  let maximumGapMins=0,observations=0,last=null;
  let largestObservedFallPct=0;
  let priorSpot=state.entrySpot;
  const prof=state.profile;
  for(const r of samples){
    if(!validSample(r)||r.observed_at<=c.time ||
      r.observed_at>c.time+MAX_MINUTES*60000)continue;
    observations++;
    const gap=(r.observed_at-previous)/60000;
    maximumGapMins=Math.max(maximumGapMins,gap);
    previous=r.observed_at;last=r;
    state.lastObservedAt=r.observed_at;
    const spot=r.pool_xrp_reserve/r.pool_token_reserve;
    largestObservedFallPct=Math.min(largestObservedFallPct,
      100*(spot/priorSpot-1));
    priorSpot=spot;
    state.bestSpot=Math.max(state.bestSpot,spot);
    const pct=100*(spot/state.entrySpot-1);
    const age=r.observed_at-c.time;
    // Same order as PAPER: liquidity kill before burst time/stop/TP/trail.
    // Buy-activity/no-follow-through and sell-flood kills require real-time
    // wallet flow not saved alongside this reserve sample, so are omitted.
    const liquidityDrop=100*(1-r.pool_xrp_reserve/c.quote.pool_xrp_reserve);
    let exitReason=null;
    if(liquidityDrop>prof.killSwitches.liqDropPct)
      exitReason='observed_liquidity_drop';
    else if(prof.timeStopMs && age>=prof.timeStopMs &&
      !(state.tp1&&prof.disableTimeStopAfterTp1))
      exitReason='observed_time_stop';
    else if(pct<=-prof.stopLossPct)
      exitReason='observed_stop_loss';
    if(exitReason){
      if(!sellFraction(state,r,state.remainingTokens/state.originalTokens,exitReason)){
        state.status='UNQUOTABLE_EXIT';state.reason=exitReason;break;
      }
      state.status='CLOSED';state.reason=exitReason;break;
    }
    // Price target is evaluated at observed sample; NOT assumed to trade
    // at the exact crossing threshold.
    if(!state.tp1 && pct>=prof.tp1Pct && state.remainingTokens>0){
      if(!sellFraction(state,r,prof.tp1SellPct/100,'observed_TP1')){
        state.status='UNQUOTABLE_EXIT';state.reason='observed_TP1';break;
      }
      state.tp1=true;
    }
    if(!state.tp2 && pct>=prof.tp2Pct && state.remainingTokens>0){
      if(!sellFraction(state,r,prof.tp2SellPct/100,'observed_TP2')){
        state.status='UNQUOTABLE_EXIT';state.reason='observed_TP2';break;
      }
      state.tp2=true;
    }
    if(!state.trailActive && pct>=prof.trailActivationPct)
      state.trailActive=true;
    if(state.trailActive && state.remainingTokens>0 &&
       spot<=state.bestSpot*(1-prof.trailDistancePct/100)){
      if(!sellFraction(state,r,state.remainingTokens/state.originalTokens,
        'observed_trailing_stop')){
        state.status='UNQUOTABLE_EXIT';state.reason='observed_trailing_stop';break;
      }
      state.status='CLOSED';state.reason='observed_trailing_stop';break;
    }
    if(state.remainingTokens<=0){
      state.status='CLOSED';state.reason='all_targets';break;
    }
  }
  // For a still-open sample, an available last mark is NOT realized profit.
  const mark=last?markRemaining(state,last):null;
  return {
    status:state.status,profileName,reason:state.reason,
    observations,maximumGapMins,largestObservedFallPct,
    firstSampleAt:samples.find(r=>validSample(r)&&r.observed_at>c.time)?.observed_at??null,
    lastSampleAt:last?.observed_at??null,
    tp1:state.tp1,tp2:state.tp2,
    legs:state.legs,
    returnedXRP:state.returnedXRP,
    unsoldPercent:100*state.remainingTokens/state.originalTokens,
    realizedOnlyXRP:state.returnedXRP-state.costXRP,
    closedNetXRP:state.status==='CLOSED'?state.returnedXRP-state.costXRP:null,
    markedNetXRP:mark===null?null:state.returnedXRP+mark-state.costXRP,
    costXRP:state.costXRP
  };
}
function scan(db,c,maxMinutes=MAX_MINUTES) {
  return db.prepare('SELECT * FROM paper_amm_reserve_evidence WHERE '+
    'raw_currency=? AND token_issuer=? AND observed_at>? AND observed_at<=? '+
    'ORDER BY observed_at ASC').all(c.raw,c.issuer,
       c.time,c.time+maxMinutes*60000);
}
function groupReport(db,opts,focusIssuer=null,now=Date.now()) {
  const dataset=abc.makeCandidates(db,opts,now);
  if(dataset.fatal)return {dataset,results:[]};
  const selected=dataset.candidates.filter(c=>b2.earlyDecision(c).ok &&
    (!focusIssuer||c.issuer===focusIssuer));
  const results=selected.map(c=>{
    const samples=scan(db,c);
    return {c,samples:samples.length,
      profiles:Object.fromEntries(PROFILE_NAMES.map(p=>[p,replay(c,samples,p)]))};
  });
  return {dataset,results};
}
function stats(results,profile) {
  const items=results.map(r=>r.profiles[profile]);
  const closed=items.filter(r=>r.status==='CLOSED');
  const net=closed.reduce((a,r)=>a+r.closedNetXRP,0);
  const wins=closed.filter(r=>r.closedNetXRP>0).length;
  return {selected:items.length,closed:closed.length,open:items.filter(r=>r.status==='OPEN').length,
    unquotable:items.filter(r=>r.status==='UNQUOTABLE_EXIT'||r.status==='ENTRY_UNQUOTABLE').length,
    noQuotes:items.filter(r=>!r.observations).length,
    sparseGaps:items.filter(r=>r.maximumGapMins>2).length,
    netXRPClosedOnly:net,meanPerClosed:closed.length?net/closed.length:null,
    wins,winRate:closed.length?100*wins/closed.length:null};
}
const fmt=x=>typeof x==='number'&&Number.isFinite(x)?x.toFixed(4):'n/a';
function cli(args,now=Date.now()){
  const {opts,focusIssuer}=readArguments(args);
  if(!fs.existsSync(opts.path)||!fs.statSync(opts.path).isFile())
    throw Error('Expected existing PAPER epoch SQLite file');
  const db=new SQLite(opts.path,{readonly:true,fileMustExist:true});
  try{
    db.pragma('query_only = ON');
    const x=groupReport(db,opts,focusIssuer,now);
    console.log('=== HUNTERIX OBSERVED-RESERVE EXIT REPLAY (READ-ONLY) ===');
    console.log('Period:',new Date(opts.fromMs??now-opts.hours*3600000).toISOString(),
      'to',new Date(opts.toMs??now).toISOString(),
      'focus_issuer:',focusIssuer||'all B2');
    console.log('A-proxy anchors:',x.dataset.candidates.length,
      'B2 selected:',x.results.length,
      'minimum observation frequency: NOT guaranteed');
    console.log('Only price, liquidity, time, TP1/TP2 and trailing rules; no buy/sell-flow kill switches, no learned TP overrides.');
    console.log('Both BURST_SCALP and NEW_LAUNCH are hypotheses; actual profile is NOT known from B2 event.');
    if(x.dataset.fatal){console.log('MISSING EVIDENCE TABLE; blocked');return x;}
    for(const p of PROFILE_NAMES) {
      const st=stats(x.results,p);
      console.log(p+': selected='+st.selected+' CLOSED='+st.closed+
        ' OPEN='+st.open+' UNQUOTABLE='+st.unquotable+
        ' no_future_samples='+st.noQuotes+' gap_over_2m='+st.sparseGaps+
        ' net_CLOSED_only='+fmt(st.netXRPClosedOnly)+' XRP'+
        ' win_rate_closed='+fmt(st.winRate)+'%');
    }
    for(const row of x.results.filter(r=>focusIssuer).slice(0,10)){
      console.log('\nISSUE '+row.c.label+' '+row.c.raw+':'+row.c.issuer+
        ' first_signal='+new Date(row.c.time).toISOString()+
        ' recorded_samples='+row.samples+
        ' entry_XRP_reserve='+fmt(row.c.quote.pool_xrp_reserve));
      for(const p of PROFILE_NAMES){
        const q=row.profiles[p];
        console.log(' '+p+' status='+q.status+' reason='+q.reason+
          ' closed_net='+fmt(q.closedNetXRP)+' XRP'+
          ' marked_only='+fmt(q.markedNetXRP)+' XRP'+
          ' unsold='+fmt(q.unsoldPercent)+'%'+
          ' largest_sample_gap='+fmt(q.maximumGapMins)+'m'+
          ' largest_sample_to_sample_drop='+fmt(q.largestObservedFallPct)+'%');
        for(const leg of q.legs){
          console.log('   '+leg.reason+' at '+fmt(leg.minutes)+'min'+
            ' move='+fmt(leg.spotChangePct)+'% sell_frac='+fmt(leg.fracOfOriginal*100)+'%'+
            ' net_proceeds='+fmt(leg.netXRP)+' XRP');
        }
      }
    }
    if(!focusIssuer){
      const profile='BURST_SCALP';
      const lows=x.results.filter(row=>row.profiles[profile].status==='CLOSED')
        .sort((a,b)=>a.profiles[profile].closedNetXRP-b.profiles[profile].closedNetXRP);
      console.log('Worst 8 closed estimated BURST outcomes:');
      for(const row of lows.slice(0,8)){
        const q=row.profiles[profile];
        console.log('  '+row.c.label+' '+row.c.raw+':'+row.c.issuer+
          ' net='+fmt(q.closedNetXRP)+' XRP exit='+q.reason+
          ' sample_gap='+fmt(q.maximumGapMins)+'m');
      }
    }
    console.log('\nLIMITATIONS: 5m-bucket reserve samples may MISS the actual TP/stop timing.');
    console.log('A threshold crossed between samples is NOT an executable fill.');
    console.log('Flow kills, wallet re-entry, token eligibility/risk changes, cache delays and');
    console.log('real-time fills are unobserved. Unclosed positions never count as zero P&L.');
    console.log('No provider requests, PM2 actions, db writes, trading or unfreeze.');
    return x;
  }finally{db.close();}
}
if(require.main===module)try{cli(process.argv.slice(2));}
catch(e){console.error('EXIT OBSERVATION REPLAY BLOCKED:',e.message);process.exitCode=2;}
module.exports={readArguments,validSample,buildEntry,sellFraction,replay,scan,groupReport,stats,cli};
