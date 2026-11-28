#!/usr/bin/env node
/**
 * Read-only follow-up to HUNTERIX A/B/C: an EARLY signal hypothesis.
 *
 * B1 (previous): demands a mature 5/15m price path + breadth and rejected
 * nearly all historical winners. Never use B1 as a trading gate.
 *
 * B2 (research ONLY): a verified burst_seen source (already >2 distinct
 * buying wallets and >30 XRP within a rolling 60s window in the running
 * detector) OR momentum_seen with non-stale, pre-entry pressure evidence
 * of >=2 buy wallets, >=2 buys, >=10 XRP in 5m, buys >= 1.25x sells.
 * No 5m / 15m price history requirement. Does NOT imply executable
 * approval, prevent wash trading across hours, or replace TDE.
 *
 * C2: exactly B2's opportunities at 1/2/5 XRP by contemporaneous AMM
 * XRP-side reserves; never changes signal universe or authorizes trades.
 *
 * Same exact issuer + entry time + future reserve as the preceding A/B/C.
 * This is NOT a strategy backtest, live fill, or proof of future profits.
 */
'use strict';
const research=require('./audit_abc_shadow_edge');
const fs=require('node:fs');
const SQLite=require('better-sqlite3');

function earlyDecision(c){
  if(c.source==='burst_seen'){
    return {ok:true,reason:'native_60s_burst_no_mature_candle_required'};
  }
  if(c.source!=='momentum_seen')
    return {ok:false,reason:'not_early_signal_source'};
  const s=c.features;
  if(!s || [s.buy_count_5m,s.unique_buyers_5m,
     s.buy_volume_5m,s.sell_volume_5m].some(v=>
       typeof v!=='number' || !Number.isFinite(v) || v<0))
    return {ok:false,reason:'missing_pre_entry_wallet_pressure'};
  if(s.buy_count_5m<2 || s.unique_buyers_5m<2 ||
     s.buy_volume_5m<10 ||
     s.buy_volume_5m<Math.max(1,s.sell_volume_5m)*1.25)
    return {ok:false,reason:'weak_pre_entry_wallet_pressure'};
  return {ok:true,reason:'pre_entry_wallet_breadth_and_buy_dominance'};
}
function earlySize(c){
  const pool=c.quote?.pool_xrp_reserve||0;
  if(pool>=3000)return 5;
  if(pool>=900)return 2;
  return 1;
}
function computeMetrics(values){
  let n=0,win=0,pnl=0,profit=0,loss=0,committed=0,maxDD=0,peak=0;
  for(const q of values){
    if(!q)continue;
    n++;pnl+=q.pnlXRP;committed+=q.sizeXRP*(1+0.003);
    if(q.pnlXRP>0){win++;profit+=q.pnlXRP;} else loss-=q.pnlXRP;
    peak=Math.max(peak,pnl);maxDD=Math.max(maxDD,peak-pnl);
  }
  return {n,win,netXRP:pnl,
    returnOnCommittedPct:committed?pnl/committed*100:null,
    meanPnl:n?pnl/n:null,avgSize:n?committed/n/(1+0.003):null,
    winPct:n?win/n*100:null,pf:loss?profit/loss:null,maxDD};
}
function compareWithEarly(result,horizon){
  const base=result.arms[horizon];
  if(!base)return {status:'missing_horizon'};
  const rows=[],classes={};
  for(const record of base.completed){
    const c=record.candidate;
    const decision=earlyDecision(c);
    const b2=decision.ok?research.scenario(5,c.quote,record.exit):null;
    const c2=decision.ok?research.scenario(earlySize(c),c.quote,record.exit):null;
    if(decision.ok && (!b2 || !c2))continue;
    classes[decision.reason]=(classes[decision.reason]||0)+1;
    rows.push({c,decision,A:record.A,B1:record.B,B2:b2,C2:c2});
  }
  const accepted=rows.filter(x=>x.B2);
  const rejected=rows.filter(x=>!x.B2);
  const baselineWinners=rows.filter(x=>x.A?.pnlXRP>0).length;
  const retainedWinners=accepted.filter(x=>x.A?.pnlXRP>0).length;
  return {rows,accepted,rejected,classes,baseCount:rows.length,
    baselineWinners,retainedWinners,
    A:computeMetrics(rows.map(x=>x.A)),
    B1:computeMetrics(rows.map(x=>x.B1)),
    B2:computeMetrics(rows.map(x=>x.B2)),
    C2:computeMetrics(rows.map(x=>x.C2)),
    rejectedA:computeMetrics(rejected.map(x=>x.A))};
}
function fmt(x){return x===null||x===undefined||!Number.isFinite(x)?'n/a':x.toFixed(4);}
function showMetrics(name,x){
  return name+': n='+x.n+' net='+fmt(x.netXRP)+' XRP'+
    ' return_on_committed='+fmt(x.returnOnCommittedPct)+'%'+
    ' avg_size='+fmt(x.avgSize)+' XRP win='+fmt(x.winPct)+'% PF='+
    fmt(x.pf)+' max_DD='+fmt(x.maxDD)+' XRP';
}
function cli(options,now=Date.now()){
  if(options.cohort!=='signals')
    throw Error('EARLY B2 requires event timestamps; use --cohort=signals, not random scanner observations');
  if(!fs.existsSync(options.path)||!fs.statSync(options.path).isFile())
    throw Error('Expected existing PAPER epoch DB');
  const db=new SQLite(options.path,{readonly:true,fileMustExist:true});
  try{
    db.pragma('query_only = ON');
    const base=research.audit(db,options,now);
    console.log('=== HUNTERIX EARLY BURST B2/C2 SHADOW, READ ONLY ===');
    console.log('Evidence anchors:',base.data.anchors||0,
      'A proxy candidates:',base.data.candidates.length);
    console.log('Selection failures:',JSON.stringify(base.data.counters));
    console.log('B1 was over-restrictive: B2 does not require 5/15m price momentum.');
    console.log('B2: native 60s burst or pre-entry unique-wallet momentum; C2: B2 entries with depth-sized 1/2/5 XRP.');
    console.log('A is a simplified 5 XRP AMM reference, not deployed TDE; B2/C2 do NOT operate the bot.');
    const out={};
    for(const mins of [10,30,60]){
      const x=compareWithEarly(base,mins);
      out[mins]=x;
      const coverage=base.arms[mins].status;
      console.log('\n+'+mins+'m quote-covered='+x.baseCount+' (other/maturing: '+JSON.stringify(coverage)+')');
      console.log(showMetrics('A same matched opportunities',x.A));
      console.log(showMetrics('Old B1 (rejected most)',x.B1));
      console.log(showMetrics('New B2 early source',x.B2));
      console.log(showMetrics('New C2 adaptive size',x.C2));
      console.log('A winners retained by B2:',x.retainedWinners+'/'+x.baselineWinners,
        '| B2 signals:',x.accepted.length+'/'+x.baseCount);
      console.log('A outcomes excluded by B2:',showMetrics('excluded',x.rejectedA));
      console.log('Early decision counts:',JSON.stringify(x.classes));
      if(x.accepted.length<30)
        console.log('INSUFFICIENT ACCEPTED SAMPLE: cannot infer B2 edge or profitability.');
      for(const row of x.accepted.slice(0,8)){
        console.log('  '+new Date(row.c.time).toISOString()+' '+row.c.label+' '+
          row.c.raw+':'+row.c.issuer+' src='+row.c.source+
          ' B2='+fmt(row.B2.pnlXRP)+' XRP C2('+earlySize(row.c)+' XRP)='+
          fmt(row.C2.pnlXRP)+' XRP');
      }
    }
    console.log('\nIMPORTANT: model does NOT use actual stop/trailing exits, transfer fee, trustline or rival liquidity.');
    console.log('Provider meme tag evidence is not operator approval; avoid cross-cohort signal vs scanner performance claims.');
    console.log('Recorded future AMM reserves exclude hypothetical own trade. These are indicative only.');
    console.log('Do not deploy/unfreeze/change position sizing based on in-sample comparisons.');
    return out;
  }finally{db.close();}
}
if(require.main===module){
  try{cli(research.readOptions(process.argv.slice(2)));}
  catch(e){console.error('EARLY-BURST AUDIT BLOCKED:',e.message);process.exitCode=2;}
}
module.exports={earlyDecision,earlySize,computeMetrics,compareWithEarly,cli};
