#!/usr/bin/env node
/** Offline classification from synthetic B4 capture JSONL, NO trading. */
'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const audit=require('./audit_b4_recorded_events');
const t=Date.parse('2026-12-15T10:00:00Z');
const raw='52495A4C00000000000000000000000000000000';
const one='rpYYe5GQWX7hEPkyMGuDnaCvYM74BxtBLL';
const two='rPeUGJhb6DrrTSRA8WPnae8fv4x3P6G7HS';
const quote=(at,xrp=2000)=>({source:'amm',observedAtMs:at,
 poolXRP:xrp,poolTokens:100000,tradingFeeUnits:100});
const key=(issuer)=>raw+':'+issuer+':2026-12-15';
const signal=issuer=>({schema:1,type:'signal',atMs:t,
 signalId:key(issuer),rawCurrency:raw,issuer,signalAtMs:t,
 source:'burst_seen',signalQuote:quote(t-1000)});
const flow=(issuer,num,at)=>({schema:1,type:'validated_amm_flow',
 atMs:at,signalId:key(issuer),rawCurrency:raw,issuer,
 txHash:num.toString(16).padStart(64,'0').toUpperCase(),
 side:'xrp_inflow',volumeXRP:20,
 observationType:'validated_amm_swap_not_proven_organic_buyer'});
const complete=issuer=>({schema:1,type:'expired',atMs:t+92000,
 signalId:key(issuer),rawCurrency:raw,issuer,signalAtMs:t,
 reason:'missing_quote_in_90s',observedFlows:0,observedQuotes:0});
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hunterix-b4-journal-audit-'));
const file=path.join(dir,'2026-12-15.jsonl');
try{
 const rows=[
  signal(one),signal(two),
  flow(one,1,t+15000),
  flow(one,2,t+35000),
  {schema:1,type:'amm_quote_observed',atMs:t+40000,
   signalId:key(one),rawCurrency:raw,issuer:one,
   signalAtMs:t,quote:quote(t+40000,2090)},
  complete(one),
  complete(two),
  {schema:1,type:'signal_unquotable',atMs:t+44000,
   signalId:key(one)+'-invalid',reason:'missing_or_stale_initial_amm_quote'},
 ];
 fs.writeFileSync(file,rows.map(JSON.stringify).join('\n')+'\n');
 const before=fs.readFileSync(file);
 const got=audit.analyze(audit.load(file));
 assert.equal(got.signals,2);
 assert.equal(got.flows,2);
 assert.equal(got.usableFlowObservations,2);
 assert.equal(got.observedQuotes,1);
 assert.equal(got.eligible,1);
 assert.equal(got.rejected,1);
 assert.equal(got.noValidConfirmation,1);
 assert.equal(got.incomplete,0);
 assert.equal(got.unquotableSignals,1);
 assert.equal(got.reasons.validated_early_amm_flow_research_only,1);
 assert.equal(got.reasons.no_valid_confirmation_within_90s,1);
 const cp=require('node:child_process');
 const output=cp.execFileSync(process.execPath,
  [path.join(__dirname,'audit_b4_recorded_events.js'),file],
  {encoding:'utf8',cwd:dir});
 assert(output.includes('CLASSIFICATION ONLY'));
 assert(output.includes('No backtest P&L'));
 assert.deepEqual(fs.readFileSync(file),before,'read-only replay cannot modify archive');
 // A signal may begin at 23:59:59 UTC, but the 90s terminal expiration
 // is written into the next UTC day's file. Auditing both preserves the
 // missing-quote classification; reading only the first day stays incomplete.
 const late=Date.parse('2026-12-15T23:59:45Z');
 const three='rpYYe5GQWX7hEPkyMGuDnaCvYM74BxtBLM';
 const crossed=key(three);
 const nextFile=path.join(dir,'2026-12-16.jsonl');
 const firstDay=path.join(dir,'2026-12-15.jsonl');
 const justSignal={...signal(three),atMs:late,signalAtMs:late,signalId:crossed,
   signalQuote:quote(late-1000)};
 const nextExpired={schema:1,type:'expired',atMs:late+93000,
   signalId:crossed,rawCurrency:raw,issuer:three,signalAtMs:late,
   observedFlows:0,observedQuotes:0,reason:'missing_quote_in_90s'};
 fs.appendFileSync(firstDay,JSON.stringify(justSignal)+'\n');
 fs.writeFileSync(nextFile,JSON.stringify(nextExpired)+'\n');
 const beforeJoined=audit.analyze(audit.load(firstDay));
 assert.equal(beforeJoined.incomplete,1,
   'single-day audit cannot silently treat an expired-next-day episode as resolved');
 const joined=audit.analyze(audit.loadMany([nextFile,firstDay]));
 assert.equal(joined.signals,3);
 assert.equal(joined.incomplete,0);
 assert.equal(joined.noValidConfirmation,2,
   'cross-midnight missing quote must be counted when adjacent days are combined');
 assert.throws(()=>audit.loadMany([firstDay,firstDay]),/Duplicate B4/);
 const outputJoined=cp.execFileSync(process.execPath,
   [path.join(__dirname,'audit_b4_recorded_events.js'),firstDay,nextFile],
   {encoding:'utf8',cwd:dir});
 assert(outputJoined.includes('2026-12-16.jsonl'));
 assert(outputJoined.includes('No backtest P&L'));

 const bad=path.join(dir,'bad.jsonl');
 fs.writeFileSync(bad,'{"schema":1,"type":"signal"}\n');
 assert.throws(()=>audit.load(bad),/dated B4 JSONL/);
 console.log('PASS B4 prospective capture audit: exact synthetic hash+AMM-quote classification, expired missing quote including cross-midnight, incomplete-safe counts, immutable JSONL and no fabricated P&L');
}finally{fs.rmSync(dir,{force:true,recursive:true});}
