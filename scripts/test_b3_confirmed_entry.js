#!/usr/bin/env node
/** B3 deterministic synthetic SQLite test, no provider/PM2/real PAPER DB. */
'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const cp=require('node:child_process');
const SQLite=require('better-sqlite3');
const b3=require('./audit_b3_confirmed_entry');
const abc=require('./audit_abc_shadow_edge');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hunterix-b3-'));
const file=path.join(dir,'fixture.db');
const start=Date.parse('2026-12-10T02:00:00.000Z'),NOW=Date.parse('2026-12-15T00:00:00Z');
const min=60000;
const enc=s=>Buffer.from(s,'ascii').toString('hex').toUpperCase().padEnd(40,'0');
let db;
function reserve(raw,issuer,label,ts,xrp=2000,tokens=100000){
  db.prepare('INSERT INTO paper_amm_reserve_evidence VALUES(?,?,?,?,?,?,?,?)')
    .run(raw,issuer,label,ts,xrp,tokens,100,'amm');
}
function feature(label,issuer,ts,buys=4,unique=4,volume=35,sells=7){
  db.prepare('INSERT INTO market_snapshots VALUES(?,?,?,?,?,?,?)')
    .run(label,issuer,ts,buys,unique,volume,sells);
}
function event(raw,issuer,label,ts,type){
  db.prepare('INSERT INTO paper_opportunity_events VALUES(?,?,?,?,?)')
    .run(raw,issuer,label,ts,type);
}
function candidate(label,issuer,offsetMs,kind='pass'){
  const ts=start+offsetMs,raw=enc(label);
  db.prepare('INSERT INTO tokens VALUES(?,?,?)').run(label,issuer,raw);
  event(raw,issuer,label,ts,'burst_seen');
  event(raw,issuer,label,ts-90000,'meme_evidence_refreshed');
  reserve(raw,issuer,label,ts-30000);
  feature(label,issuer,ts-15000);
  if(kind==='pass'||kind==='weak'||kind==='dump'||kind==='postfuture'||kind==='second'){
    if(kind==='second'){
      reserve(raw,issuer,label,ts+3*min,400,100000);
      reserve(raw,issuer,label,ts+5*min,2200,105000);
    }else if(kind==='dump'){
      reserve(raw,issuer,label,ts+3*min,1700,500000);
    }else {
      reserve(raw,issuer,label,ts+3*min,2200,105000);
    }
    if(kind!=='postfuture'){
      feature(label,issuer,ts+2*min,
        kind==='weak'?1:5,kind==='weak'?1:4,
        kind==='weak'?2:35,kind==='weak'?40:5);
    }else {
      // FUTURE wallet data must NEVER be used to admit trade at +3m.
      feature(label,issuer,ts+4*min,100,90,1000,0);
    }
  }
  if(kind==='late'){
    reserve(raw,issuer,label,ts+9*min,2400,105000);
    feature(label,issuer,ts+8*min,5,4,50,5);
  }
  // Future exit observations (not used for B3 selection).
  for(const dt of [14,34,64])
    reserve(raw,issuer,label,ts+dt*min,
      kind==='weak'||kind==='dump'?1100:2900,
      kind==='weak'||kind==='dump'?180000:95000);
  return {raw,ts,issuer};
}
try {
  db=new SQLite(file);
  db.exec(
    'CREATE TABLE tokens(currency TEXT,issuer TEXT,raw_currency TEXT);'+
    'CREATE TABLE market_snapshots(token_currency TEXT,token_issuer TEXT,'+
      'timestamp INTEGER,buy_count_5m INTEGER,unique_buyers_5m INTEGER,'+
      'buy_volume_5m REAL,sell_volume_5m REAL);'+
    'CREATE TABLE paper_opportunity_events(raw_currency TEXT,token_issuer TEXT,'+
      'token_currency TEXT,observed_at INTEGER,event_type TEXT);'+
    'CREATE TABLE paper_amm_reserve_evidence(raw_currency TEXT,token_issuer TEXT,'+
      'token_currency TEXT,observed_at INTEGER,pool_xrp_reserve REAL,'+
      'pool_token_reserve REAL,trading_fee_units INTEGER,source TEXT);'
  );
  candidate('GOOD','rIssuerGood',0);
  candidate('WEAK','rIssuerWeak',80*min,'weak');
  candidate('DUMP','rIssuerDump',160*min,'dump');
  candidate('POST','rIssuerFuture',240*min,'postfuture');
  candidate('MISS','rIssuerMissing',320*min,'missing');
  candidate('LATE','rIssuerLate',400*min,'late');
  candidate('GOOD','rIssuerOther',480*min); // same ticker, distinct issuer
  candidate('FIRST','rIssuerSecond',560*min,'second');
  // Same issue, later day episode: must not be reselected within same day.
  const dupeRaw=enc('GOOD'),dupeAt=start+120*min;
  event(dupeRaw,'rIssuerGood','GOOD',dupeAt,'burst_seen');
  event(dupeRaw,'rIssuerGood','GOOD',dupeAt-90000,'meme_evidence_refreshed');
  reserve(dupeRaw,'rIssuerGood','GOOD',dupeAt-30000);
  feature('GOOD','rIssuerGood',dupeAt-15000);
  reserve(dupeRaw,'rIssuerGood','GOOD',dupeAt+3*min,2100,102000);
  feature('GOOD','rIssuerGood',dupeAt+2*min,5,4,40,4);

  const opts=abc.readOptions([file,'--cohort=signals',
    '--from=2026-12-10T00:00:00Z','--to=2026-12-11T00:00:00Z',
    '--limit=1000']);
  const x=b3.analyze(db,opts,NOW);
  assert.equal(x.records.length,8);
  assert.equal(x.selection.same_issue_day_suppressed,1);
  assert.equal(x.selection.B3_accepted,2);
  assert.equal(x.selection.B3_rejected,2);
  assert.equal(x.selection.missing_post_signal_feature,1);
  assert.equal(x.selection.missing_confirmation_quote,2);
  assert.equal(x.selection.confirmation_amm_gate_reject,1);
  assert.equal(x.selection.distinctIssues,8);
  const recordsByIssuer=new Map(x.records.map(x=>[x.c.issuer,x]));
  const good=recordsByIssuer.get('rIssuerGood');
  assert.equal(good.conf.status,'paired');
  assert(good.conf.decision.ok);
  assert.equal(good.conf.confirmedAt,good.c.time+3*min);
  assert(good.conf.feature.timestamp<=good.conf.confirmedAt);
  assert(good.conf.feature.timestamp>=good.c.time+min);
  assert.equal(recordsByIssuer.get('rIssuerWeak').conf.decision.reason,
    'weak_confirmation_breadth');
  assert.equal(recordsByIssuer.get('rIssuerDump').conf.decision.reason,
    'dump_or_already_chasing');
  assert.equal(recordsByIssuer.get('rIssuerFuture').conf.status,
    'missing_post_signal_feature');
  assert.equal(recordsByIssuer.get('rIssuerSecond').conf.status,
    'confirmation_amm_gate_reject',
    'first bad quote must not skip ahead to a better later quote');
  assert.equal(recordsByIssuer.get('rIssuerLate').conf.status,
    'missing_confirmation_quote');
  assert.equal(b3.decision(good.c,good.conf.quote,{
    buy_count_5m:5,unique_buyers_5m:4,buy_volume_5m:30,
    sell_volume_5m:10,price_change_5m:null}).ok,true,
    'B3 does NOT require mature 5m price candles');
  assert.equal(b3.dayKey(good.c).split(':').at(-1),'2026-12-10');
  assert.equal(x.horizons[10].B3.selected,2);
  assert.equal(x.horizons[10].delayed.selected,4);
  assert.equal(x.horizons[10].rejected.selected,2);
  assert.equal(x.horizons[10].B2.selected,8);
  assert.equal(x.horizons[10].B3.metrics.n,2);
  assert.equal(x.horizons[10].B3.distinctQuotedIssues,2);
  assert(x.horizons[10].B3.quoted.every(v=>
    v.c.time===v.c.quote.observed_at),'B3 exit clock starts at confirmed quote');
  assert(x.horizons[30].B3.metrics.n<=2);
  assert(x.horizons[10].rejected.metrics.n>0,
    'rejected eligible confirmation cohort must expose potentially missed winners');
  assert.equal(b3.PRE_REGISTERED_UTC,'2026-12-15');
  assert.equal(b3.HOLDOUT_START_UTC,'2026-12-16T00:00:00.000Z');
  assert.throws(()=>b3.select(db,{...opts,includeUntagged:true},NOW),/tagged/);
  assert.throws(()=>b3.select(db,{...opts,cohort:'scans'},NOW),/tagged/);
  db.close();db=null;
  const before=fs.readFileSync(file);
  const output=cp.execFileSync(process.execPath,
    [path.join(__dirname,'audit_b3_confirmed_entry.js'),file,
      '--cohort=signals','--from=2026-12-10T00:00:00Z',
      '--to=2026-12-11T00:00:00Z','--limit=1000'],
    {cwd:dir,encoding:'utf8'});
  assert(output.includes('HISTORICAL DEVELOPMENT DATA'),output);
  assert(output.includes('B3=post-signal quality-gated subset'),output);
  assert(output.includes('No trading, provider/RPC, DB writes'),output);
  assert.deepEqual(fs.readFileSync(file),before,
    'read-only analysis must not modify DB bytes');
  console.log('PASS B3 causal delay, first confirmation quote, feature timestamps, wallet quality, issuer/day dedup, loss/rejected cohort, unfakeable late exit and immutable SQLite');
} finally {
  if(db)db.close();
  fs.rmSync(dir,{recursive:true,force:true});
}
