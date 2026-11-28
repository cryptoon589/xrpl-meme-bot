#!/usr/bin/env node
/** Synthetic early-source B2/C2 comparison regression. No VPS, network, or DB. */
'use strict';
const assert=require('node:assert/strict');
const {earlyDecision,earlySize,computeMetrics,compareWithEarly}=require('./audit_early_burst_shadow');
function candidate(source,liq=2000,quality='missing'){
  const q={source,quote:{source:'amm',pool_xrp_reserve:liq,
    pool_token_reserve:1000000,trading_fee_units:200},
    issuer:'rSynthetic',raw:'4142430000000000000000000000000000000000',
    time:1800000000000,label:'ABC'};
  if(quality==='pass')q.features={buy_count_5m:5,unique_buyers_5m:3,
    buy_volume_5m:25,sell_volume_5m:8,price_change_5m:null,price_change_15m:null};
  else if(quality==='weak')q.features={buy_count_5m:1,unique_buyers_5m:1,
    buy_volume_5m:1,sell_volume_5m:20,price_change_5m:5,price_change_15m:10};
  else q.features={buy_count_5m:0,unique_buyers_5m:0,
    buy_volume_5m:0,sell_volume_5m:0,price_change_5m:null,price_change_15m:null};
  return q;
}
assert(earlyDecision(candidate('burst_seen',1100)).ok,
  'valid native BURST should not need 15-minute price history');
assert(earlyDecision(candidate('momentum_seen',1100,'pass')).ok,
  'prior wallet breadth is sufficient without 5/15m candles');
assert(!earlyDecision(candidate('momentum_seen',1100,'weak')).ok,
  'weak wallet flow must still be rejected');
assert(!earlyDecision(candidate('scanner_price_sample',1100,'pass')).ok,
  'random scanner tick is not an early source');
assert.equal(earlySize(candidate('burst_seen',600)),1);
assert.equal(earlySize(candidate('burst_seen',1500)),2);
assert.equal(earlySize(candidate('burst_seen',5000)),5);
const sources=[
 candidate('burst_seen',4000),
 candidate('momentum_seen',1500,'pass'),
 candidate('momentum_seen',1000,'weak'),
 candidate('burst_seen',600),
];
const exit=[ 
 {source:'amm',pool_xrp_reserve:5400,pool_token_reserve:900000,trading_fee_units:200},
 {source:'amm',pool_xrp_reserve:1850,pool_token_reserve:850000,trading_fee_units:200},
 {source:'amm',pool_xrp_reserve:900,pool_token_reserve:1200000,trading_fee_units:200},
 {source:'amm',pool_xrp_reserve:740,pool_token_reserve:950000,trading_fee_units:200},
];
const fake={arms:{60:{status:{complete:4},completed:sources.map((c,i)=>({
 candidate:c,exit:exit[i],
 A:require('./audit_abc_shadow_edge').scenario(5,c.quote,exit[i]),
 B:null,C:null,
}))}}};
const m=compareWithEarly(fake,60);
assert.equal(m.A.n,4);
assert.equal(m.B1.n,0);
assert.equal(m.B2.n,3);
assert.equal(m.C2.n,3);
assert.equal(m.accepted.length,3);
assert.equal(m.rejected.length,1);
assert.equal(m.retainedWinners,
 m.accepted.filter(x=>x.A.pnlXRP>0).length);
assert.equal(m.accepted[0].C2.sizeXRP,5);
assert.equal(m.accepted[1].C2.sizeXRP,2);
assert.equal(m.accepted[2].C2.sizeXRP,1);
assert.equal(m.classes.weak_pre_entry_wallet_pressure,1);
assert(m.rejectedA.netXRP<0,'constructed weak-pressure loser excluded');
assert(m.B2.netXRP>m.A.netXRP,'constructed loser exclusion improves gross XRP PnL');
assert(Number.isFinite(m.C2.returnOnCommittedPct));
assert.deepEqual(computeMetrics([]).n,0);
console.log('PASS B2 early burst ignores immature candles, momentum uses prior breadth, C2 size ladder, win retention and same-source AMM comparison');
