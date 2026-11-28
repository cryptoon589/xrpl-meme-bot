#!/usr/bin/env node
/** Offline prospective holdout / missing-outcome / issuer-concentration regression. */
'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const SQLite=require('better-sqlite3');
const study=require('./audit_b2_robustness');
const forward=require('./audit_abc_shadow_edge');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hunterix-b2-holdout-'));
const file=path.join(dir,'test.paper.db');
const enc=s=>Buffer.from(s,'ascii').toString('hex').toUpperCase().padEnd(40,'0');
const day=86_400_000,minute=60_000;
const t=Date.parse('2026-11-30T02:00:00.000Z');
const NOW=Date.parse('2026-12-08T12:00:00Z');
let db;
const qreserve=db=>db.prepare('INSERT INTO paper_amm_reserve_evidence VALUES(?,?,?,?,?,?,?,?)');
function insert(name,issuer,at,xrpOutcome,xrpAtHorizon){
  const raw=enc(name),sample=at-20_000,quote=at-35_000;
  db.prepare('INSERT INTO tokens VALUES(?,?,?)').run(name,issuer,raw);
  const event=db.prepare('INSERT INTO paper_opportunity_events VALUES(?,?,?,?,?)');
  event.run(raw,issuer,name,at,'burst_seen');
  event.run(raw,issuer,name,at-100_000,'meme_evidence_refreshed');
  db.prepare('INSERT INTO market_snapshots VALUES(?,?,?,?)').run(name,issuer,sample,null);
  qreserve(db).run(raw,issuer,name,quote,2000,100000,100,'amm');
  for(const mins of xrpAtHorizon){
    qreserve(db).run(raw,issuer,name,at+(mins+1)*minute,xrpOutcome,100000,100,'amm');
  }
}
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
  insert('WIN','rIssuer1',t,2500,[10,30,60]);
  insert('LOSS','rIssuer2',t+day,1500,[10]);
  insert('OLD','rIssuer3',t-3*day,2700,[10,30,60]);
  const opts=forward.readOptions([file,'--from=2026-11-29T00:00:00.000Z',
    '--to=2026-12-02T00:00:00.000Z','--cohort=signals','--limit=100']);
  const result=study.analyze(db,opts,NOW);
  assert.equal(result.base.data.anchors,2,'strict fixed event window should exclude OLD');
  assert.equal(result.base.data.candidates.length,2);
  assert.equal(result.selected,2);
  assert.equal(result.selectedUniqueIssues,2);
  assert.equal(result.horizons[10].metrics.n,2);
  assert.equal(result.horizons[10].positiveIssues,1);
  assert.equal(result.horizons[10].negativeIssues,1);
  assert.equal(result.horizons[10].uniqueQuoteIssues,2);
  assert.equal(result.horizons[30].metrics.n,1);
  assert.equal(result.horizons[30].status.selected_unresolved,1);
  assert.equal(result.horizons[30].status.selected_quote_missing,1);
  assert.equal(result.horizons[60].status.selected_quote_missing,1);
  assert(result.horizons[10].biggest.key.includes('rIssuer1'));
  assert(study.PERIOD_START.includes('2026-11-29'));
  assert.throws(()=>forward.readOptions([file,'--from=not-a-date']),/from\/to/);
  assert.throws(()=>forward.readOptions([file,'--from=2026-12-02T00:00:00Z',
    '--to=2026-12-02T00:00:00Z']),/from\/to/);
  assert.throws(()=>forward.readOptions([file,'--cohort=unknown']),/cohort/);
  db.close();db=null;
  const before=fs.readFileSync(file);
  const later=require('node:child_process').execFileSync(process.execPath,
    [path.join(__dirname,'audit_b2_robustness.js'),file,
      '--from=2026-11-29T00:00:00Z',
      '--to=2026-12-02T00:00:00Z','--cohort=signals','--limit=100'],
    {cwd:dir,encoding:'utf8'});
  assert(later.includes('HUNTERIX B2 ROBUSTNESS'),later);
  assert(later.includes('FORWARD PERIOD'),later);
  assert(later.includes('unresolved='),later);
  assert.deepEqual(fs.readFileSync(file),before,'immutable read-only SQLite');
  console.log('PASS forward date bounds, no 5/15m candle requirement for BURST, missing future quotes, exact-issue concentration and read-only SQLite');
}finally{
  if(db)db.close();
  fs.rmSync(dir,{recursive:true,force:true});
}
