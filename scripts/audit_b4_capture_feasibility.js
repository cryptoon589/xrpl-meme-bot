#!/usr/bin/env node
/**
 * B4 30-90s evidence feasibility audit, READ-ONLY.
 *
 * Existing paper_opportunity_events records ONE event/type/issue/15m bucket;
 * market_snapshots are throttled (120s compact PAPER); reserve evidence is
 * one observation/issue/5m bucket. These are NOT raw individual validated
 * transactions and cannot reconstruct early AMM flow or wallet identity.
 *
 * This script quantifies proximity of these coarse breadcrumbs only.
 * It deliberately computes NO trade P&L or B4 "eligible" classifications.
 */
'use strict';
const fs=require('node:fs'),SQLite=require('better-sqlite3');
const abc=require('./audit_abc_shadow_edge');
const early=require('./audit_early_burst_shadow');

const START_UTC='2026-12-15';
const FORWARD_UTC='2026-12-16T00:00:00.000Z';
const MIN=30000,MAX=90000;
const TYPES=['amm_xrp_inflow','amm_xrp_outflow','amm_pressure_compare'];
function key(c){return c.raw+':'+c.issuer;}
function day(c){return key(c)+':'+new Date(c.time).toISOString().slice(0,10);}
function hasTable(db,table){
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
}
function columns(db,table){
  if(!hasTable(db,table))return new Set();
  return new Set(db.pragma('table_info('+table+')').map(x=>x.name));
}
function summarize(db,opt,now=Date.now()){
  if(opt.cohort!=='signals' || opt.includeUntagged ||
     opt.fromMs===null || opt.toMs===null)
    throw Error('B4 audit requires tagged --cohort=signals and --from/--to');
  const base=abc.makeCandidates(db,opt,now);
  if(base.fatal)return {base,records:[],summary:{fatal:true}};
  const hasTokens=hasTable(db,'tokens'),seen=new Set(),records=[];
  const getEvents=db.prepare(
    "SELECT observed_at,event_type FROM paper_opportunity_events "+
    "WHERE raw_currency=? AND token_issuer=? AND observed_at>=? "+
    "AND observed_at<=? AND event_type IN ('amm_xrp_inflow','amm_xrp_outflow','amm_pressure_compare') "+
    "ORDER BY observed_at ASC");
  const getReserve=db.prepare(
    "SELECT observed_at FROM paper_amm_reserve_evidence "+
    "WHERE raw_currency=? AND token_issuer=? AND observed_at>=? "+
    "AND observed_at<=? ORDER BY observed_at ASC LIMIT 1");
  for(const c of base.candidates){
    if(!early.earlyDecision(c).ok)continue;
    const id=day(c);if(seen.has(id))continue;seen.add(id);
    const lo=c.time+MIN,hi=c.time+MAX;
    const markers=getEvents.all(c.raw,c.issuer,lo,hi);
    const reserve=getReserve.get(c.raw,c.issuer,lo,hi);
    const aliases=abc.safeAliases(db,c.raw,c.issuer,hasTokens);
    let snap=null;
    if(aliases.length){
      snap=db.prepare('SELECT timestamp FROM market_snapshots WHERE '+
        'token_issuer=? AND token_currency IN ('+aliases.map(()=>'?').join(',')+') '+
        'AND timestamp>=? AND timestamp<=? ORDER BY timestamp ASC LIMIT 1')
        .get(c.issuer,...aliases,lo,hi);
    }
    const names=new Set(markers.map(x=>x.event_type));
    records.push({label:c.label,issuer:c.issuer,raw:c.raw,at:c.time,
      flowMarkerCount:markers.length,
      inflowMarker:names.has('amm_xrp_inflow'),
      outflowMarker:names.has('amm_xrp_outflow'),
      fiveMinuteAggregate:names.has('amm_pressure_compare'),
      reserveMarkerAt:reserve?.observed_at??null,
      snapshotMarkerAt:snap?.timestamp??null});
  }
  const sum={
    signalCandidates:base.candidates.length,firstB2SignalIssueDay:records.length,
    distinctIssues:new Set(records.map(x=>x.raw+':'+x.issuer)).size,
    withInflowMarker:records.filter(x=>x.inflowMarker).length,
    withAnyFlowMarker:records.filter(x=>x.flowMarkerCount>0).length,
    withReserveMarker:records.filter(x=>x.reserveMarkerAt!==null).length,
    withMarketSnapshot:records.filter(x=>x.snapshotMarkerAt!==null).length,
    withInflowAndReserve:records.filter(x=>x.inflowMarker&&x.reserveMarkerAt!==null).length,
    withAllThreeCoarseMarkers:records.filter(x=>x.inflowMarker &&
      x.reserveMarkerAt!==null&&x.snapshotMarkerAt!==null).length,
    eventTableHasTxHash:columns(db,'paper_opportunity_events').has('tx_hash'),
    eventTableHasWallet:columns(db,'paper_opportunity_events').has('wallet'),
    reserveTableHasTxHash:columns(db,'paper_amm_reserve_evidence').has('tx_hash'),
    feasibleHistoricalB4TxLevelValidation:false
  };
  return {base,records,summary:sum};
}
function cli(args,now=Date.now()){
  const opt=abc.readOptions(args);
  if(!fs.existsSync(opt.path)||!fs.statSync(opt.path).isFile())
    throw Error('Required existing DB not present');
  const db=new SQLite(opt.path,{readonly:true,fileMustExist:true});
  try{
    db.pragma('query_only = ON');
    const result=summarize(db,opt,now),s=result.summary;
    console.log('=== B4 EARLY-FLOW RECORDING FEASIBILITY — READ ONLY ===');
    console.log('Date bounds:',new Date(opt.fromMs).toISOString(),
      'to',new Date(opt.toMs).toISOString());
    console.log('Research design registered:',START_UTC,
      'future untouched event window:',FORWARD_UTC);
    if(s.fatal){console.log('MISSING REQUIRED TABLES — BLOCKED');return result;}
    console.log('A proxy candidates:',s.signalCandidates,
      'first B2 candidate/issuer/day:',s.firstB2SignalIssueDay,
      'distinct exact issues:',s.distinctIssues);
    console.log('Coarse +30s to +90s proximity ONLY:');
    console.log('  first flow marker present:',s.withAnyFlowMarker);
    console.log('  inflow marker present:',s.withInflowMarker);
    console.log('  reserve-bucket sample present:',s.withReserveMarker);
    console.log('  scanner market-snapshot present:',s.withMarketSnapshot);
    console.log('  inflow+reserve markers:',s.withInflowAndReserve);
    console.log('  inflow+reserve+snapshot markers:',s.withAllThreeCoarseMarkers);
    console.log('Schema has individual tx hashes:',s.eventTableHasTxHash,
      'or buyer wallets:',s.eventTableHasWallet);
    console.log('Historical B4 event-level validation possible:',
      s.feasibleHistoricalB4TxLevelValidation);
    console.log('WHY: opportunity/flow breadcrumbs dedup per 15m; full AMM reserve per 5m bucket; scanner snapshot throttled.');
    console.log('A flow marker is NOT two independent transactions and cannot prove buyer identity, wallet novelty, or a continuous 90s sequence.');
    console.log('Cannot price the first qualified B4 event or quote its execution with past aggregate data. NO B4 P&L calculated.');
    console.log('To evaluate prospective B4: first collect per-validated-tx hash/time, exact issuer, flow direction/XRP amount, signal time, and separately timestamped full AMM quote; record rejected/no-quote attempts too.');
    console.log('No order submission, bot service, RPC requests, sqlite writes, or entry freeze changes.');
    return result;
  }finally{db.close();}
}
if(require.main===module)try{cli(process.argv.slice(2));}
catch(e){console.error('B4 FEASIBILITY BLOCKED:',e.message);process.exitCode=2;}
module.exports={START_UTC,FORWARD_UTC,TYPES,key,day,hasTable,columns,summarize,cli};
