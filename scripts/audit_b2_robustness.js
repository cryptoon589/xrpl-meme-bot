#!/usr/bin/env node
/**
 * Read-only B2 concentration / unquoted opportunity / prospective holdout.
 *
 * Uses EXACT frozen B2 from audit_early_burst_shadow.js, which was developed
 * after inspecting a failed B1. The initial Nov 25-28 sample is in-sample.
 * Supply --from and --to to obtain disjoint forward event-time cohorts.
 *
 * No PM2 control, no entry permission, no external requests, no SQLite writes.
 */
'use strict';
const fs=require('node:fs'),SQLite=require('better-sqlite3');
const research=require('./audit_abc_shadow_edge');
const early=require('./audit_early_burst_shadow');

const PERIOD_START='2026-11-29T00:00:00.000Z';
function sortedIssuers(items){
  const aggregated=new Map();
  for(const row of items){
    const id=row.c.raw+':'+row.c.issuer;
    const x=aggregated.get(id) || {key:id,label:row.c.label,count:0,netXRP:0};
    x.count++;x.netXRP+=row.B2.pnlXRP;aggregated.set(id,x);
  }
  return [...aggregated.values()].sort((a,b)=>b.netXRP-a.netXRP);
}
function analyze(db,opt,now=Date.now()){
  const base=research.audit(db,opt,now),period={from:opt.fromMs,to:opt.toMs};
  if(base.data.fatal)return {base,period,horizons:{}};
  const total=base.data.candidates.filter(c=>early.earlyDecision(c).ok);
  const selectedUniqueIssues=new Set(total.map(c=>c.raw+':'+c.issuer)).size;
  const horizons={};
  for(const mins of [10,30,60]){
    const status={all:0,selected:0,selected_unresolved:0,
      selected_not_mature:0,selected_quote_missing:0,selected_unquotable:0};
    const selectedQuotes=[];
    for(const c of base.data.candidates){
      status.all++;
      if(!early.earlyDecision(c).ok)continue;
      status.selected++;
      const out=research.outcomeForCandidate(db,c,mins,now);
      if(out.status==='complete'){
        const b2=research.scenario(5,c.quote,out.exit);
        if(b2)selectedQuotes.push({c,B2:b2,exit:out.exit});
        else {status.selected_unresolved++;status.selected_unquotable++;}
      }else{
        status.selected_unresolved++;
        if(out.status==='not_mature')status.selected_not_mature++;
        else if(out.status==='no_future_full_reserve')status.selected_quote_missing++;
        else status.selected_unquotable++;
      }
    }
    const m=early.computeMetrics(selectedQuotes.map(x=>x.B2));
    const issuers=sortedIssuers(selectedQuotes);
    const positive=issuers.filter(x=>x.netXRP>0);
    const negative=issuers.filter(x=>x.netXRP<0);
    const biggest=positive[0]||null;
    const withoutTop=biggest?m.netXRP-biggest.netXRP:m.netXRP;
    const winners=selectedQuotes.filter(x=>x.B2.pnlXRP>0).length;
    const uniqueQuoteIssues=issuers.length;
    const topThreePositiveContribution=positive.slice(0,3)
      .reduce((acc,x)=>acc+x.netXRP,0);
    horizons[mins]={status,metrics:m,issuers,
      positiveIssues:positive.length,negativeIssues:negative.length,
      winners,withoutTop,topThreePositiveContribution,
      uniqueQuoteIssues,biggest};
  }
  return {base,period,horizons,selected:total.length,selectedUniqueIssues};
}
const fmt=x=>Number.isFinite(x)?x.toFixed(4):'n/a';
function cli(opt,now=Date.now()){
  if(!fs.existsSync(opt.path)||!fs.statSync(opt.path).isFile())
    throw Error('Expected existing SQLite PAPER epoch DB');
  if(opt.cohort!=='signals')
    throw Error('B2 robust analysis requires --cohort=signals');
  const db=new SQLite(opt.path,{readonly:true,fileMustExist:true});
  try{
    db.pragma('query_only = ON');
    const x=analyze(db,opt,now);
    console.log('=== HUNTERIX B2 ROBUSTNESS & FORWARD HOLDOUT (READ-ONLY) ===');
    console.log('From:',new Date(opt.fromMs??now-opt.hours*3600000).toISOString(),
      'to (exclusive):',new Date(opt.toMs??now).toISOString());
    console.log('Sample label:',(opt.fromMs??0)>=Date.parse(PERIOD_START)?
      'FORWARD PERIOD (after frozen B2 proposal)':'IN-SAMPLE / MIXED');
    console.log('B2 rules are held fixed: native BURST or pre-entry 5m wallet breadth and pressure. No 5/15m candle requirement.');
    console.log('A proxy candidates:',x.base.data.candidates.length,
      'B2 selected (including unresolved):',x.selected||0,
      'distinct B2 issues:',x.selectedUniqueIssues||0);
    console.log('Selection failures:',JSON.stringify(x.base.data.counters));
    if(x.base.data.fatal){
      console.log('REQUIRED TABLES MISSING; no conclusion.');return x;
    }
    for(const mins of [10,30,60]){
      const h=x.horizons[mins],m=h.metrics,s=h.status;
      console.log('\n+'+mins+'m B2: selected='+s.selected+
        ' quoted='+m.n+' unresolved='+s.selected_unresolved+
        ' (missing_reserves='+s.selected_quote_missing+
        ', not_mature='+s.selected_not_mature+
        ', unquotable='+s.selected_unquotable+')');
      console.log('  booked-equivalent hypothetical AMM net='+fmt(m.netXRP)+
        ' XRP / return_on_XRP_committed='+fmt(m.returnOnCommittedPct)+
        '% win='+fmt(m.winPct)+'% PF='+fmt(m.pf));
      console.log('  distinct quoted issues='+h.uniqueQuoteIssues+
        ' positive issues='+h.positiveIssues+
        ' negative issues='+h.negativeIssues);
      console.log('  net EXCLUDING the single highest-profit exact issue='+
        fmt(h.withoutTop)+' XRP; top-three-positive-issue total='+
        fmt(h.topThreePositiveContribution)+' XRP');
      for(const issuer of h.issuers.slice(0,6)){
        console.log('    '+issuer.label+' '+issuer.key+
          ' episodes='+issuer.count+' total_model_net='+fmt(issuer.netXRP)+' XRP');
      }
      if(m.n<100 || h.uniqueQuoteIssues<30)
        console.log('  NOT VALIDATED: fewer than 100 comparable selected quotes OR fewer than 30 distinct issues.');
      if(s.selected_unresolved)
        console.log('  SELECTION BIAS WARNING: unquoted selected candidates have UNKNOWN outcomes; zero profit cannot be assumed.');
    }
    console.log('\nSource AMM future reserves are observed without hypothetical trades.');
    console.log('This is NOT an executable backtest, full TDE replay, or a realized strategy P&L.');
    console.log('The holdout date does not erase correlated cohorts, hypothetical execution, or multiple testing.');
    console.log('No trades, permissions, VPS, provider calls, PM2 controls or database changes.');
    return x;
  }finally{db.close();}
}
if(require.main===module)try{
  const opt=research.readOptions(process.argv.slice(2));
  cli(opt);
}catch(e){
  console.error('B2 ROBUSTNESS BLOCKED:',e.message);process.exitCode=2;
}
module.exports={PERIOD_START,sortedIssuers,analyze,cli};
