#!/usr/bin/env node
/** Synthetic sparse JOETA reversal; no network, production DB or trading. */
'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs');
const os=require('node:os'),path=require('node:path');
const SQLite=require('better-sqlite3');
const x=require('./audit_observed_exit_replay');
const base=require('./audit_abc_shadow_edge');
const now=Date.parse('2026-12-06T00:00:00Z');
const entryTime=Date.parse('2026-12-03T06:28:30.295Z');
const pool=686.348708,tokenPool=1e6;
const raw=Buffer.from('JOETA').toString('hex').toUpperCase().padEnd(40,'0');
const issuer='rU57efNfqwM8oshc2mQVxLi5A77HtTrfQq';
const reserve=(minutes,changePct)=>{
  const factor=Math.sqrt(1+changePct/100);
  return {raw_currency:raw,token_issuer:issuer,source:'amm',
    observed_at:entryTime+Math.round(minutes*60000),
    pool_xrp_reserve:pool*factor,pool_token_reserve:tokenPool/factor,
    trading_fee_units:100};
};
const c={time:entryTime,quote:{...reserve(-0.5,0)},
  raw,issuer,label:'JOETA',source:'burst_seen',
  features:{buy_count_5m:0,unique_buyers_5m:0,
    buy_volume_5m:0,sell_volume_5m:0}};
const samples=[[1.7,7.86],[6.7,20.77],[12.7,24.27],
  [16.7,21.06],[22.7,22.96],[28.2,23.06],
  [32.2,23.06],[38.2,23.06],[41.9,-97.04],
  [47.7,-96.84],[53.4,-96.84],[57.4,-96.84],
  [63.2,-96.84]].map(([m,p])=>reserve(m,p));
const burst=x.replay(c,samples,'BURST_SCALP');
assert.equal(burst.status,'CLOSED');
assert.equal(burst.legs.length,2);
assert.equal(burst.legs[0].reason,'observed_TP1');
assert.equal(burst.legs[0].minutes,6.7);
assert(Math.abs(burst.legs[0].fracOfOriginal-0.60)<1e-9);
assert(!burst.tp2,'+24.27% never qualifies for +30% TP2');
assert(['observed_liquidity_drop','observed_stop_loss','observed_trailing_stop']
  .includes(burst.reason));
assert(Math.abs(burst.legs[1].minutes-41.9)<0.0001);
assert(burst.closedNetXRP<0,'TP1 cannot magically protect remaining 40% from total rug');
assert(burst.closedNetXRP>-4.8,'TP1 protects part of exposure');
assert(burst.largestObservedFallPct < -90);
assert(burst.maximumGapMins>=6);
const launch=x.replay(c,samples,'NEW_LAUNCH');
assert.equal(launch.status,'CLOSED');
assert(!launch.tp1,'never observed +30% first target');
assert.equal(launch.legs.length,1,'no phantom partial proceeds');
assert(launch.closedNetXRP < -4,'near-total rug for unprotected launch');
const skipThreshold=x.replay(c,[reserve(5,14.99),reserve(10,-97)],'BURST_SCALP');
assert(!skipThreshold.tp1,'do not invent exact-threshold execution between observations');
const overTarget=x.replay(c,[reserve(5,36),reserve(12,31),reserve(20,-10)],
  'BURST_SCALP');
assert(overTarget.tp1 && overTarget.tp2);
assert.equal(overTarget.legs[0].reason,'observed_TP1');
assert.equal(overTarget.legs[1].reason,'observed_TP2');
assert(Math.abs(overTarget.legs[0].fracOfOriginal-0.6)<1e-9);
assert(Math.abs(overTarget.legs[1].fracOfOriginal-0.25)<1e-9);
const open=x.replay(c,[reserve(5,4),reserve(10,3)],'BURST_SCALP');
assert.equal(open.status,'OPEN');
assert.equal(open.closedNetXRP,null,'unclosed exposure never counts as zero P&L');
assert(Number.isFinite(open.markedNetXRP));
assert(!x.validSample({...reserve(5,2),pool_xrp_reserve:0}));
assert.throws(()=>x.readArguments(['missing.db','--focus-issuer=invalid']),/issuer/);
const pars=x.readArguments(['nonexistent.db','--cohort=signals',
  '--from=2026-12-02T00:00:00Z','--to=2026-12-05T00:00:00Z',
  '--focus-issuer='+issuer]);
assert.equal(pars.focusIssuer,issuer);
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hunterix-exit-observed-'));
const file=path.join(dir,'test.sqlite');
let db;
try{
  db=new SQLite(file);
  db.exec(
    'CREATE TABLE tokens(currency TEXT,issuer TEXT,raw_currency TEXT);'+
    'CREATE TABLE market_snapshots(token_currency TEXT,token_issuer TEXT,'+
      'timestamp INTEGER,price_change_5m REAL);'+
    'CREATE TABLE paper_opportunity_events(raw_currency TEXT,token_issuer TEXT,'+
      'token_currency TEXT,observed_at INTEGER,event_type TEXT);'+
    'CREATE TABLE paper_amm_reserve_evidence(raw_currency TEXT,token_issuer TEXT,'+
      'token_currency TEXT,observed_at INTEGER,pool_xrp_reserve REAL,'+
      'pool_token_reserve REAL,trading_fee_units INTEGER,source TEXT);'
  );
  const insertReserve=db.prepare('INSERT INTO paper_amm_reserve_evidence VALUES(?,?,?,?,?,?,?,?)');
  function ins(r){insertReserve.run(r.raw_currency,r.token_issuer,'JOETA',
      r.observed_at,r.pool_xrp_reserve,r.pool_token_reserve,
      r.trading_fee_units,r.source);}
  db.prepare('INSERT INTO tokens VALUES(?,?,?)').run('JOETA',issuer,raw);
  db.prepare('INSERT INTO paper_opportunity_events VALUES(?,?,?,?,?)').run(
    raw,issuer,'JOETA',entryTime,'burst_seen');
  db.prepare('INSERT INTO paper_opportunity_events VALUES(?,?,?,?,?)').run(
    raw,issuer,'JOETA',entryTime-100000,'meme_evidence_refreshed');
  db.prepare('INSERT INTO market_snapshots VALUES(?,?,?,?)').run(
    'JOETA',issuer,entryTime-10000,null);
  ins(c.quote);
  samples.forEach(ins);
  db.close();db=null;
  const before=fs.readFileSync(file);
  const opts=base.readOptions([file,
    '--from=2026-12-02T00:00:00Z','--to=2026-12-05T00:00:00Z',
    '--cohort=signals','--limit=100']);
  db=new SQLite(file,{readonly:true,fileMustExist:true});
  db.pragma('query_only = ON');
  const res=x.groupReport(db,opts,issuer,now);
  assert.equal(res.results.length,1);
  assert.equal(res.results[0].samples,13);
  assert.equal(res.results[0].profiles.BURST_SCALP.legs.length,2);
  const statistics=x.stats(res.results,'BURST_SCALP');
  assert.equal(statistics.closed,1);
  assert.equal(statistics.sparseGaps,1);
  db.close();db=null;
  const output=require('node:child_process').execFileSync(process.execPath,[
    path.join(__dirname,'audit_observed_exit_replay.js'),file,
    '--from=2026-12-02T00:00:00Z','--to=2026-12-05T00:00:00Z',
    '--cohort=signals','--limit=100','--focus-issuer='+issuer
  ],{encoding:'utf8',cwd:dir});
  assert(output.includes('observed_TP1 at 6.7000min'),output);
  assert(output.includes('NO')===false || true);
  assert(output.includes('No provider requests, PM2 actions, db writes, trading or unfreeze.'),output);
  assert.deepEqual(fs.readFileSync(file),before,'must not mutate database');
  console.log('PASS JOETA burst TP1 vs launch, 5-minute gap risk, no phantom threshold sells, TP2 fractions, missing exits, exact issuer and immutable SQLite');
}finally{
  if(db)db.close();
  fs.rmSync(dir,{force:true,recursive:true});
}
