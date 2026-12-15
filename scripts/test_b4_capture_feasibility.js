#!/usr/bin/env node
/** Offline B4 archive feasibility: bucket markers are NEVER transaction events. */
'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const cp=require('node:child_process');
const SQLite=require('better-sqlite3');
const audit=require('./audit_b4_capture_feasibility');
const abc=require('./audit_abc_shadow_edge');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hunterix-b4-capture-'));
const file=path.join(dir,'fixture.db');
const start=Date.parse('2026-12-10T02:00:00Z');
let db;
const raw='5445535445450000000000000000000000000000';
function token(issuer){db.prepare('INSERT INTO tokens VALUES(?,?,?)').run('TESTEE',issuer,raw);}
function event(issuer,at,type){
  db.prepare('INSERT INTO paper_opportunity_events VALUES(?,?,?,?,?)')
    .run(raw,issuer,'TESTEE',at,type);
}
function reserve(issuer,at){
  db.prepare('INSERT INTO paper_amm_reserve_evidence VALUES(?,?,?,?,?,?,?,?)')
    .run(raw,issuer,'TESTEE',at,1500,100000,100,'amm');
}
function snap(issuer,at){
  db.prepare('INSERT INTO market_snapshots VALUES(?,?,?)').run('TESTEE',issuer,at);
}
function signal(issuer,at){
  event(issuer,at,'burst_seen');
  event(issuer,at-120000,'meme_evidence_refreshed');
  reserve(issuer,at-30000);
  snap(issuer,at-15000);
}
try{
  db=new SQLite(file);
  db.exec('CREATE TABLE tokens(currency TEXT,issuer TEXT,raw_currency TEXT);'+
    'CREATE TABLE paper_amm_reserve_evidence(raw_currency TEXT,token_issuer TEXT,'+
      'token_currency TEXT,observed_at INTEGER,pool_xrp_reserve REAL,'+
      'pool_token_reserve REAL,trading_fee_units INTEGER,source TEXT);'+
    'CREATE TABLE market_snapshots(token_currency TEXT,token_issuer TEXT,timestamp INTEGER);'+
    'CREATE TABLE paper_opportunity_events(raw_currency TEXT,token_issuer TEXT,'+
      'token_currency TEXT,observed_at INTEGER,event_type TEXT);');
  token('rIssuerOne');token('rIssuerTwo');
  signal('rIssuerOne',start);
  signal('rIssuerTwo',start+10*60000);
  // Coarse +30..90s matches are not exact transaction samples.
  event('rIssuerOne',start+31000,'amm_xrp_inflow');
  event('rIssuerOne',start+32000,'amm_pressure_compare');
  reserve('rIssuerOne',start+45000);
  snap('rIssuerOne',start+55000);
  event('rIssuerTwo',start+10*60000+40000,'amm_xrp_outflow');
  // Another eligible event on SAME exact issuer on same UTC day:
  // the 70-min A cooldown allows it, but B4 one/day forbids it.
  signal('rIssuerOne',start+80*60000);
  const opts=abc.readOptions([file,'--cohort=signals',
    '--from=2026-12-10T00:00:00Z','--to=2026-12-11T00:00:00Z','--limit=1000']);
  const x=audit.summarize(db,opts,Date.parse('2026-12-15T00:00:00Z'));
  assert.equal(x.base.candidates.length,3);
  assert.equal(x.summary.firstB2SignalIssueDay,2);
  assert.equal(x.summary.distinctIssues,2);
  assert.equal(x.summary.withInflowMarker,1);
  assert.equal(x.summary.withAnyFlowMarker,2);
  assert.equal(x.summary.withReserveMarker,1);
  assert.equal(x.summary.withMarketSnapshot,1);
  assert.equal(x.summary.withAllThreeCoarseMarkers,1);
  assert.equal(x.summary.eventTableHasTxHash,false);
  assert.equal(x.summary.eventTableHasWallet,false);
  assert.equal(x.summary.feasibleHistoricalB4TxLevelValidation,false);
  assert.throws(()=>audit.summarize(db,{...opts,cohort:'scans'}),/requires tagged/);
  db.close();db=null;
  const before=fs.readFileSync(file);
  const output=cp.execFileSync(process.execPath,
    [path.join(__dirname,'audit_b4_capture_feasibility.js'),file,
      '--cohort=signals','--from=2026-12-10T00:00:00Z',
      '--to=2026-12-11T00:00:00Z','--limit=1000'],
    {cwd:dir,encoding:'utf8'});
  assert(output.includes('Historical B4 event-level validation possible: false'),output);
  assert(output.includes('NO B4 P&L calculated'),output);
  assert.deepEqual(fs.readFileSync(file),before,'read-only SQLite MUST be immutable');
  console.log('PASS B4 archive audit: first issue/day, issuer-exact coarse markers, no 15m-to-tx false inference, no B4 fabricated P&L and SQLite immutable');
}finally{
  if(db)db.close();
  fs.rmSync(dir,{recursive:true,force:true});
}
