#!/usr/bin/env node
/**
 * B4 pure offline research regression. No ledger, provider, bot runtime,
 * wallet, PM2, trade simulation or real SQLite writes.
 */
'use strict';
const assert=require('node:assert/strict');
const {B4_RULES,B4EarlyFlowProbe,B4FirstSignalPerIssueDay}=
  require('../dist/research/b4EarlyFlowProbe');

const t=Date.parse('2026-12-15T12:00:00.000Z');
const raw='5349474E414C0000000000000000000000000000';
const quote=(atMs,xrp=2000,tokens=100000,source='amm')=>({
  source,observedAtMs:atMs,poolXRP:xrp,poolTokens:tokens,tradingFeeUnits:100
});
const signal=(issuer='rSyntheticIssuerOne',signalAtMs=t)=>({
  rawCurrency:raw,issuer,source:'burst_seen',signalAtMs,
  signalQuote:quote(signalAtMs-10000)
});
const tx=(num,side='xrp_inflow',issuer='rSyntheticIssuerOne',xrp=20)=>({
  rawCurrency:raw,issuer,side,volumeXRP:xrp,
  txHash:num.toString(16).toUpperCase().padStart(64,'0')
});
function newProbe(){return new B4EarlyFlowProbe(signal())}

assert.equal(B4_RULES.minObserveMs,30000);
assert.equal(B4_RULES.maxObserveMs,90000);
assert.throws(()=>new B4EarlyFlowProbe({...signal(),
  signalQuote:quote(t+1000)}),/invalid exact-issuer/);
assert.throws(()=>new B4EarlyFlowProbe({...signal(),
  signalQuote:quote(t-100000)}),/invalid exact-issuer/);
assert.throws(()=>new B4EarlyFlowProbe({...signal(),
  signalQuote:quote(t-10000,2000,100000,'orderbook')}),/invalid exact-issuer/);

{
  const p=newProbe();
  assert.equal(p.observeValidatedFlow(tx(1),t+12000),true);
  assert.equal(p.observeValidatedFlow(tx(1),t+15000),false,
    'a repeated XRPL hash must not manufacture another buyer');
  assert.equal(p.observeValidatedFlow({...tx(2),txHash:undefined},t+17000),false,
    'unverifiable transaction hash cannot be counted');
  assert.equal(p.observeValidatedFlow(tx(2,'xrp_inflow','rWrongIssuer'),t+17000),false);
  assert.equal(p.observeValidatedFlow(tx(2,'xrp_inflow','rSyntheticIssuerOne',-5),t+17000),false);
  assert.equal(p.observeValidatedFlow(tx(2),t+11000),false,
    'out-of-order event time must fail closed');
  assert.equal(p.evaluate(t+20000,quote(t+19000)).status,'pending');
  assert.equal(p.observeValidatedFlow(tx(2),t+31000),true);
  let r=p.evaluate(t+32000,quote(t+10000));
  assert.equal(r.reason,'waiting_for_fresh_post_flow_amm_quote',
    'never accept a quote fetched BEFORE validating the flow');
  r=p.evaluate(t+35000,quote(t+35000,2100));
  assert.equal(r.status,'eligible');
  assert.equal(r.distinctInflowTransactions,2);
  assert.equal(r.inflowXRP,40);
  assert.equal(r.reason,'validated_early_amm_flow_research_only');
  assert.equal(p.observeValidatedFlow(tx(3),t+40000),false,
    'a decided attempt cannot be tuned with later evidence');
  assert.equal(p.evaluate(t+40000,quote(t+40000,5000)).spotMovePct,
    r.spotMovePct,'first valid attempt is final; no cherry-picking');
}
{
  const p=newProbe();
  p.observeValidatedFlow(tx(3),t+10000);
  p.observeValidatedFlow(tx(4,'xrp_outflow','rSyntheticIssuerOne',15),t+20000);
  p.observeValidatedFlow(tx(5),t+32000);
  assert.equal(p.evaluate(t+36000,quote(t+36000,2100)).reason,
    'insufficient_validated_amm_inflow',
    'outflows exceeding 25% of inflow must fail the quality screen');
  assert.equal(p.evaluate(t+90001,quote(t+90001,2100)).reason,
    'no_valid_confirmation_within_90s');
}
{
  const p=newProbe();
  p.observeValidatedFlow(tx(7,'xrp_inflow','rSyntheticIssuerOne',40),t+40000);
  assert.equal(p.evaluate(t+41000,quote(t+41000,2000)).status,'pending',
    'one transaction is NOT two distinct buying wallets or transactions');
}
{
  const p=newProbe();
  p.observeValidatedFlow(tx(8),t+10000);
  p.observeValidatedFlow(tx(9),t+35000);
  let r=p.evaluate(t+37000,quote(t+37000,1100,110000));
  assert.equal(r.status,'rejected');
  assert.equal(r.reason,'depth_or_liquidity_retention_failed');
  assert.equal(p.evaluate(t+65000,quote(t+65000,2500)).reason,
    'depth_or_liquidity_retention_failed',
    'cannot bypass first real quote by waiting for a better one');
}
{
  const p=newProbe();
  p.observeValidatedFlow(tx(10),t+10000);
  p.observeValidatedFlow(tx(11),t+35000);
  const r=p.evaluate(t+37000,quote(t+37000,2450,90000));
  assert.equal(r.status,'rejected');
  assert.equal(r.reason,'dump_or_price_chasing');
}
{
  const p=newProbe();
  p.observeValidatedFlow(tx(12),t+10000);
  p.observeValidatedFlow(tx(13),t+35000);
  let r=p.evaluate(t+37000,quote(t+37000,2000,100000,'orderbook'));
  assert.equal(r.status,'pending');
  assert.equal(r.reason,'waiting_for_fresh_post_flow_amm_quote');
  r=p.evaluate(t+93000,quote(t+93000));
  assert.equal(r.status,'rejected','no delayed price may revive a 90s signal');
  assert.equal(p.observeValidatedFlow(tx(14),t+40000),false);
}
{
  const reg=new B4FirstSignalPerIssueDay();
  assert(reg.register(signal()));
  assert.equal(reg.register({...signal(),signalAtMs:t+60*60000}),null,
    'same issuer and UTC day cannot retry a rejected signal');
  assert(reg.register(signal('rSyntheticIssuerTwo')),
    'different issuer with same name is different security');
  assert(reg.register(signal('rSyntheticIssuerOne',t+24*3600000)),
    'new UTC day can be a new research episode');
}
{
  const p=newProbe();
  assert.equal(p.observeValidatedFlow(tx(15),t+20000),true);
  assert.equal(p.observeValidatedFlow(tx(16),t+95000),false);
  assert.throws(()=>p.evaluate(t-1,null),/cannot predate signal/);
}
console.log('PASS B4 30–90s event-driven candidate: exact issue, independent hashes NOT wallet claims, no lookahead or out-of-order flows, outflow control, first quote final, <=15s quote age, first issuer/day, and fail-closed missing evidence');
