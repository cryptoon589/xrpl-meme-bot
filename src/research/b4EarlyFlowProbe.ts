/**
 * B4 research-only, event-driven early-flow candidate. NOT a trading strategy.
 * NOT imported or called by the deployed bot, TradeDecisionEngine or PM2.
 *
 * The existing compact DB CANNOT replay this experiment: validated AMM
 * events are deduplicated into 15-minute buckets. This module consumes
 * prospective, individual validated AMM-flow observations with hashes.
 *
 * Tx hashes establish distinct validated transactions, NOT distinct wallets
 * or organic buyers. Source caller MUST already have verified token/AMM
 * metadata via classifyValidatedAmmFlow.
 */
import type { ValidatedAmmFlow } from '../diagnostics/xrplAmmFlowEvidence';

export const B4_RULES = Object.freeze({
  minObserveMs: 30000,
  maxObserveMs: 90000,
  quoteMaxAgeMs: 15000,
  minDistinctInflowTxs: 2,
  minInflowsXRP: 30,
  minNetInflowXRP: 20,
  maxOutflowFractionOfInflows: 0.25,
  minXrpReserve: 900,
  minReserveRetention: 0.85,
  minPriceMovePct: -12,
  maxPriceMovePct: 35,
  sizeXRP: 5,
});

export type B4Quote = {
  source: 'amm' | 'orderbook';
  observedAtMs: number;
  poolXRP: number;
  poolTokens: number;
  tradingFeeUnits: number;
};

export type B4Signal = {
  rawCurrency: string;
  issuer: string;
  signalAtMs: number;
  signalQuote: B4Quote;
  source: 'burst_seen' | 'momentum_seen';
};

export type B4Outcome = {
  status: 'pending' | 'rejected' | 'eligible';
  reason: string;
  atMs: number;
  distinctInflowTransactions: number;
  inflowXRP: number;
  outflowXRP: number;
  lastInflowAtMs: number | null;
  spotMovePct: number | null;
};

type B4FlowEvent = { hash: string; side: 'xrp_inflow' | 'xrp_outflow';
  atMs: number; xrp: number };

function validQuote(q: B4Quote | null | undefined): q is B4Quote {
  return !!q && q.source==='amm' &&
    Number.isSafeInteger(q.observedAtMs) &&
    Number.isFinite(q.poolXRP) && q.poolXRP>0 &&
    Number.isFinite(q.poolTokens) && q.poolTokens>0 &&
    Number.isInteger(q.tradingFeeUnits) &&
    q.tradingFeeUnits>=0 && q.tradingFeeUnits<=1000;
}

export class B4EarlyFlowProbe {
  private readonly events: B4FlowEvent[]=[];
  private readonly hashes=new Set<string>();
  private decided: B4Outcome | null=null;
  private lastAt: number;
  constructor(private readonly signal: B4Signal, private readonly smallPool=false) {
    if (!signal.rawCurrency || !signal.issuer ||
        !['burst_seen','momentum_seen'].includes(signal.source) ||
        !Number.isSafeInteger(signal.signalAtMs) || signal.signalAtMs<=0 ||
        !validQuote(signal.signalQuote) ||
        signal.signalQuote.observedAtMs>signal.signalAtMs ||
        signal.signalAtMs-signal.signalQuote.observedAtMs>90000)
      throw Error('B4 invalid exact-issuer signal or stale/unverified source AMM');
    this.lastAt=signal.signalAtMs;
  }

  observeValidatedFlow(flow: ValidatedAmmFlow, atMs: number): boolean {
    if (this.decided ||
        flow.rawCurrency!==this.signal.rawCurrency ||
        flow.issuer!==this.signal.issuer ||
        !['xrp_inflow','xrp_outflow'].includes(flow.side) ||
        !Number.isSafeInteger(atMs) || atMs<this.signal.signalAtMs ||
        atMs<this.lastAt || atMs>this.signal.signalAtMs+B4_RULES.maxObserveMs ||
        !Number.isFinite(flow.volumeXRP) || flow.volumeXRP<=0 ||
        !flow.txHash || !/^[A-Fa-f0-9]{64}$/.test(flow.txHash))return false;
    const hash=flow.txHash.toUpperCase();
    if(this.hashes.has(hash))return false;
    this.lastAt=atMs;
    this.hashes.add(hash);
    this.events.push({hash,side:flow.side,atMs,xrp:flow.volumeXRP});
    return true;
  }

  private snapshot(atMs: number) {
    const events=this.events.filter(e=>e.atMs<=atMs);
    const inflows=events.filter(e=>e.side==='xrp_inflow');
    const outflows=events.filter(e=>e.side==='xrp_outflow');
    return {
      n:inflows.length,
      buy:inflows.reduce((a,b)=>a+b.xrp,0),
      sell:outflows.reduce((a,b)=>a+b.xrp,0),
      latest:inflows.length ? inflows[inflows.length-1].atMs : null,
    };
  }

  /**
   * The first qualifying event-driven attempt is final once a usable AMM
   * quote exists. No skipping a bad quote to cherry-pick a later one.
   * A missing/stale quote remains pending, never generates a PAPER fill.
   */
  evaluate(atMs: number, quote: B4Quote | null): B4Outcome {
    if(this.decided)return this.decided;
    const s=this.snapshot(atMs);
    const result=(status:B4Outcome['status'],reason:string,move:number|null=null):B4Outcome=>({
      status,reason,atMs,distinctInflowTransactions:s.n,
      inflowXRP:s.buy,outflowXRP:s.sell,lastInflowAtMs:s.latest,
      spotMovePct:move,
    });
    if(!Number.isSafeInteger(atMs)||atMs<this.signal.signalAtMs)
      throw Error('B4 evaluation timestamp cannot predate signal');
    const age=atMs-this.signal.signalAtMs;
    if(age>B4_RULES.maxObserveMs)
      return this.decided=result('rejected','no_valid_confirmation_within_90s');
    if(age<B4_RULES.minObserveMs)
      return result('pending','waiting_for_30s_window');
    // Only the separate B5.3 small-pool study opts into relative pressure.
    const minGross=this.smallPool?10:B4_RULES.minInflowsXRP;
    const minNet=this.smallPool?Math.max(8,0.01*this.signal.signalQuote.poolXRP):B4_RULES.minNetInflowXRP;
    if(s.n<B4_RULES.minDistinctInflowTxs ||
       s.buy<minGross ||
       s.buy-s.sell<minNet ||
       s.sell>B4_RULES.maxOutflowFractionOfInflows*s.buy)
      return result('pending','insufficient_validated_amm_inflow');
    if(!validQuote(quote) || quote.observedAtMs>atMs ||
       atMs-quote.observedAtMs>B4_RULES.quoteMaxAgeMs ||
       s.latest===null || quote.observedAtMs<s.latest)
      return result('pending','waiting_for_fresh_post_flow_amm_quote');

    const base=this.signal.signalQuote;
    const move=100*((quote.poolXRP/quote.poolTokens)/
      (base.poolXRP/base.poolTokens)-1);
    if(quote.poolXRP<(this.smallPool?100:B4_RULES.minXrpReserve) ||
       quote.poolXRP/base.poolXRP<B4_RULES.minReserveRetention)
      return this.decided=result('rejected','depth_or_liquidity_retention_failed',move);
    if(!Number.isFinite(move)||move<B4_RULES.minPriceMovePct ||
       move>B4_RULES.maxPriceMovePct)
      return this.decided=result('rejected','dump_or_price_chasing',move);
    // Decision is an offline research classification. Nothing executes.
    return this.decided=result('eligible','validated_early_amm_flow_research_only',move);
  }
}

export class B4FirstSignalPerIssueDay {
  private readonly seen=new Set<string>();
  register(signal:B4Signal):B4EarlyFlowProbe|null {
    const key=signal.rawCurrency+':'+signal.issuer+':'+
      new Date(signal.signalAtMs).toISOString().slice(0,10);
    if(this.seen.has(key))return null;
    // First attempt is consumed even when its quote/flow later fails.
    const probe=new B4EarlyFlowProbe(signal);
    this.seen.add(key);
    return probe;
  }
}

