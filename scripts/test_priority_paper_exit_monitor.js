#!/usr/bin/env node
/**
 * PAPER priority-exit scheduler invariants. No network, no actual DB,
 * no PM2, no live trades. Exercises flat/no-RPC, non-overlap, cache
 * cadence guard, callback errors and stop without touching operator freeze.
 */
'use strict';
const assert=require('node:assert/strict');
const {PriorityPaperExitMonitor}=require('../dist/paper/priorityPaperExitMonitor');

async function main(){
  let t=0,open=0,calls=0,handled=0,active=true,completion=[],failure=[];
  let resolvePending=()=>{};
  const pending=new Promise(resolve=>{resolvePending=resolve;});
  const monitor=new PriorityPaperExitMonitor({
    active:()=>active,openCount:()=>open,now:()=>t,
    sweep:async()=>{calls++;await pending;return {
      events:[{tokenCurrency:'JOETA',tokenIssuer:'rSyntheticIssuer',
        status:'partial',remainingPosition:40}],missingQuotes:0};},
    onExit:()=>{handled++},
    onCompleted:s=>completion.push(s),
    onFailure:e=>failure.push(e)
  },15000);
  await monitor.tick();
  assert.equal(calls,0,'flat PAPER must not add RPC');
  open=1;
  const first=monitor.tick();
  await Promise.resolve();
  assert.equal(calls,1);
  const second=monitor.tick();
  await second;
  assert.equal(calls,1,'must not overlap while a quote is pending');
  t=16000;
  const third=monitor.tick();
  await third;
  assert.equal(calls,1,'even later ticks do not overlap pending first');
  t=22000;
  resolvePending();
  await first;
  assert.equal(handled,1);
  assert.equal(completion.length,1);
  assert.equal(completion[0].skippedBusy,2);
  assert.equal(completion[0].events,1);
  assert.equal(completion[0].completedSweeps,1);
  assert.equal(completion[0].failures,0);
  await monitor.tick();
  assert.equal(calls,2);
  assert.equal(handled,2);
  assert.equal(completion[1].completionGapMs,0);
  t=23000;
  await monitor.tick();
  assert.equal(calls,2,'minimum interval must throttle repeated manual ticks');
  t=37000;
  await monitor.tick();
  assert.equal(calls,3);
  active=false;
  t=52000;
  await monitor.tick();
  assert.equal(calls,3,'must stop when runtime stops');
  assert.deepEqual(failure,[]);
  monitor.stop();

  let errors=0,tries=0,clock=0;
  const broken=new PriorityPaperExitMonitor({
    active:()=>true,openCount:()=>1,now:()=>clock,
    sweep:async()=>{tries++;if(tries===1)throw Error('RPC backoff');
      return {events:[],missingQuotes:1}},
    onExit:()=>{throw Error('no event expected')},
    onFailure:()=>errors++
  },15000);
  await broken.tick();
  assert.equal(errors,1,'failed request must not poison next sweep');
  clock=15000;
  await broken.tick();
  assert.equal(tries,2);
  broken.stop();
  assert.throws(()=>new PriorityPaperExitMonitor({active:()=>true,
    openCount:()=>0,sweep:async()=>({events:[],missingQuotes:0}),
    onExit:()=>{}},9999),/at least 10 seconds/);

  const fs=require('node:fs');
  const path=require('node:path');
  const source=fs.readFileSync(path.join(__dirname,'../src/index.ts'),'utf8');
  assert(source.includes("process.env.BOT_PAPER_PRIORITY_EXIT_MONITOR==='1'"));
  assert(source.includes("process.env.LIVE_TRADING==='false'"));
  assert(source.includes("if (!priorityPaperExits && paperTrader && paperTrader.getOpenPositions().length > 0)"));
  assert(source.includes("if (priorityExitMonitor) priorityExitMonitor.stop()"));
  assert(source.includes('getPrice(currency,issuer,rawCurrency,true,false)'));
  console.log('PASS priority PAPER exits opt-in only, flat zero RPC, 15s bounded cadence, no overlapping fetches, recovered errors, shutdown cleanup, and shared cached fresh AMM quotes');
}
main().catch(e=>{console.error(e);process.exitCode=1});
