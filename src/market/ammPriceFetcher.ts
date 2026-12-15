/**
 * AMM Price Fetcher
 *
 * Fetches real price and liquidity directly from AMM pools via amm_info.
 * This is the authoritative price source for XRPL meme tokens - most
 * liquidity lives in AMM pools, not the DEX order book.
 *
 * Falls back to book_offers if no AMM pool exists.
 */

import { XRPLClient } from '../xrpl/client';
import { normalizeIssuedCurrency } from '../xrpl/currencyCode';
import { parseXrpIssuedAmm } from './parseIssuedAmm';
import { XRP_ARMY } from './priorityIssues';
import { debug, warn } from '../utils/logger';

export interface TokenPrice {
  priceXRP: number;
  liquidityXRP: number;       // total XRP in the pool * 2 (both sides)
  poolXRP: number;             // actual XRP side of pool
  poolTokens: number;          // token side of pool
  tradingFee: number;          // AMM fee in basis points
  source: 'amm' | 'orderbook';
  /** Time this source was actually fetched; cached prices retain original timestamp. */
  observedAtMs?: number;
  poolAge?: number;            // ms since pool created (if available)
}

export class AMMPriceFetcher {
  // Passive, optional observation of newly fetched AMM quotes only.
  // No new requests, cache bypasses, or change to the returned price.
  public onFreshAmmQuote?: (rawCurrency:string,issuer:string,quote:TokenPrice)=>void;
  private xrplClient: XRPLClient;
  // Cache: key = "currency:issuer", value = { price, fetchedAt }
  private cache: Map<string, { price: TokenPrice; fetchedAt: number }> = new Map();
  // Null cache: tokens confirmed to have no price source - skip retrying for 5 min
  private nullCache: Map<string, number> = new Map();
  // A server-wide disconnect/rate limit is NOT proof that a token has no AMM.
  // One failing request should temporarily protect *all* quote lookups from
  // hammering the same server, including order-book fallback requests.
  private rpcUnavailableUntilMs = 0;
  private readonly RPC_UNAVAILABLE_BACKOFF_MS = 120_000;
  // FIX #33: tiered price cache TTLs.
  // Open positions need fresh exit prices - 90s stale price on a dumping meme = missed stop.
  // Non-position scanning can tolerate 90s (reduces AMM hammering during discovery).
  private readonly CACHE_TTL_MS = 90_000;           // 90s for non-position scanning
  private readonly OPEN_POS_CACHE_TTL_MS = 15_000;  // 15s for tokens with open positions
  private readonly NULL_CACHE_TTL_MS = 300_000;     // 5 min null cache - don't retry no-price tokens
  // Open position tracking: bypass null cache for tokens with open trades
  private openPositionKeys: Set<string> = new Set();

  constructor(xrplClient: XRPLClient) {
    this.xrplClient = xrplClient;
  }

  /** Register an open position - bypasses null cache so exit checks always get a live price */
  registerOpenPosition(currency: string, issuer: string): void {
    this.openPositionKeys.add(`${currency}:${issuer}`);
  }

  /** Unregister when position closes */
  unregisterOpenPosition(currency: string, issuer: string): void {
    const key = `${currency}:${issuer}`;
    this.openPositionKeys.delete(key);
    // Also clear the null cache entry so next scan gets a fresh attempt
    this.nullCache.delete(key);
  }

  /**
   * Get the current price of a token in XRP.
   * Tries AMM first, falls back to order book.
   * bypassNullCache: force a live fetch even if token is null-cached (used for open positions).
   */
  async getPrice(currency: string, issuer: string, rawCurrency?: string, bypassNullCache = false, forceFresh = false): Promise<TokenPrice | null> {
    const key = `${currency}:${issuer}`;
    const now = Date.now();
    if (now < this.rpcUnavailableUntilMs) {
      // Even forceFresh must not bypass a documented server throttle.
      return null;
    }
    // Open positions always bypass null cache - we need a price to manage exit
    const isOpen = this.openPositionKeys.has(key);
    const effectiveBypass = bypassNullCache || isOpen;

    // FIX #33: use shorter TTL for open positions — exit accuracy matters more than scan efficiency.
    const cacheTtl = isOpen ? this.OPEN_POS_CACHE_TTL_MS : this.CACHE_TTL_MS;
    const cached = this.cache.get(key);
    if (!forceFresh && cached && now - cached.fetchedAt < cacheTtl) {
      return cached.price;
    }

    // Skip tokens that previously returned no price - avoid hammering the network
    // Exception: open positions bypass the null cache so exit checks always fire
    const nullTs = this.nullCache.get(key);
    // A priority monitored issue or recently recovered missing price needs
    // faster retries, without infinite RPC hammering.
    const isPriorityArmy = issuer === XRP_ARMY.issuer &&
      (currency.toUpperCase()===XRP_ARMY.currency ||
       rawCurrency?.toUpperCase()===XRP_ARMY.rawCurrency ||
       rawCurrency?.toUpperCase()===XRP_ARMY.currency);
    const allowedNullAge = isPriorityArmy ? 30_000 : this.NULL_CACHE_TTL_MS;
    if (!effectiveBypass && !forceFresh && nullTs && now-nullTs < allowedNullAge) {
      return null;
    }

    // Prefer the original 40-hex ledger code; never send decoded labels like
    // PHNIX directly as an Issue currency (XRPL rejects anything but 3 chars
    // or 40 hex). If the old DB has a display name only, normalize safely.
    const apiCurrency = normalizeIssuedCurrency(rawCurrency || currency);
    if (!apiCurrency) {
      debug(`Skipping unrepresentable XRPL currency ${currency}`);
      return null;
    }

    // Only for ambiguous 3-character display names without a raw ledger code,
    // retain a second lookup using nonstandard ASCII/hex representation.
    const ammCandidates = [apiCurrency];
    if (!rawCurrency && apiCurrency === currency && currency.length === 3) {
      const hexPadded = Buffer.from(currency, 'ascii').toString('hex').toUpperCase().padEnd(40, '0');
      ammCandidates.push(hexPadded);
    }
    for (const ammCurrency of ammCandidates) {
      const ammPrice = await this.fetchFromAMM(ammCurrency, issuer);
      if (ammPrice) {
        const observed = { ...ammPrice, observedAtMs: Date.now() };
        this.cache.set(key, { price: observed, fetchedAt: observed.observedAtMs });
        this.nullCache.delete(key); // recovery should not retain stale failed lookup
        if(this.onFreshAmmQuote){
          try{this.onFreshAmmQuote(ammCurrency,issuer,observed);}
          catch{/* Optional research capture cannot block existing scanner/trades. */}
        }
        return observed;
      }
    }

    // If amm_info failed because the server disconnected/rate-limited us,
    // do NOT make more requests through book_offers on the same connection.
    if (Date.now() < this.rpcUnavailableUntilMs) return null;

    // Fall back to order book using the same normalized valid currency.
    const bookPrice = await this.fetchFromOrderBook(apiCurrency, issuer);
    if (bookPrice) {
      const observed = { ...bookPrice, observedAtMs: Date.now() };
      this.cache.set(key, { price: observed, fetchedAt: observed.observedAtMs });
      return observed;
    }

    // Cache the null result so we don't retry for 5 minutes
    // FIX #32: For open positions, use a shorter null cache (30s not 5min)
    // so we retry more aggressively when a position needs an exit price.
    this.nullCache.set(key, now);
    return null;
  }

  /**
   * Fetch price directly from the AMM pool via amm_info.
   * Calculates price from pool reserves: price = XRP_reserve / token_reserve
   */
  private async fetchFromAMM(currency: string, issuer: string): Promise<TokenPrice | null> {
    const validCurrency = normalizeIssuedCurrency(currency);
    if (!validCurrency) return null;
    const client = this.xrplClient.getClient();
    if (!client) return null;

    try {
      const res: any = await client.request({
        command: 'amm_info',
        asset: { currency: 'XRP' },
        asset2: { currency: validCurrency, issuer },
        ledger_index: 'validated',
      });

      const amm = res?.result?.amm;
      if (!amm) return null;

      const parsed = parseXrpIssuedAmm(amm,validCurrency,issuer);
      if (!parsed) {
        debug(`[AMMPrice] Rejecting invalid, frozen, or wrong-issuer pool for ${validCurrency}:${issuer}`);
        return null;
      }
      return {
        priceXRP:parsed.priceXRP,
        liquidityXRP:parsed.liquidityXRP,
        poolXRP:parsed.poolXRP,
        poolTokens:parsed.poolTokens,
        tradingFee:parsed.tradingFeeUnits, // XRPL 1/100000 units, NOT percent
        source:'amm',
      };

    } catch (err: any) {
      // "actNotFound" means no matching pool — this is not a transport issue.
      const cause = String(err?.data?.error || err?.result?.error || err?.message || '');
      if (/actNotFound|Account not found/i.test(cause)) return null;
      if (/threshold exceeded|rate.limit|slow.down|too busy|overloaded|websocket.*clos|disconnect|not.connected|timeout/i.test(cause)) {
        const until = Date.now() + this.RPC_UNAVAILABLE_BACKOFF_MS;
        if (until > this.rpcUnavailableUntilMs) {
          const newlyUnavailable = Date.now() >= this.rpcUnavailableUntilMs;
          this.rpcUnavailableUntilMs = until;
          if (newlyUnavailable) warn('[AMMPrice] XRPL RPC unavailable / rate-limited. Pausing AMM AND book lookups for 120s; not marking any token blacklisted.');
        }
        return null;
      }
      debug(`AMM price fetch failed for ${currency}:${issuer} (request rejected without usable AMM quote)`);
      return null;
    }
  }

  /**
   * Fetch price from DEX order book (fallback for tokens with no AMM pool).
   *
   * Queries the SELL side: taker_gets=XRP, taker_pays=token
   * These are offers where someone wants XRP and is selling the token.
   * TakerGets = XRP drops, TakerPays = token amount -> price = XRP / tokens
   *
   * Also queries the BUY side for liquidity depth estimation.
   */
  private async fetchFromOrderBook(currency: string, issuer: string): Promise<TokenPrice | null> {
    try {
      // SELL side: people selling tokens for XRP
      // taker_gets = XRP (what taker receives), taker_pays = token (what taker gives)
      const sellSide = await this.xrplClient.getBookOffers(
        { currency: 'XRP' },
        { currency, issuer },
        10
      );

      // BUY side: people buying tokens with XRP
      // taker_gets = token, taker_pays = XRP
      const buySide = await this.xrplClient.getBookOffers(
        { currency, issuer },
        { currency: 'XRP' },
        10
      );

      // Parse sell side (TakerGets=XRP drops, TakerPays=token)
      let bestAskXRP = 0;
      let totalSellLiqXRP = 0;
      if (sellSide?.offers?.length) {
        for (const offer of sellSide.offers.slice(0, 5)) {
          const xrp = this.parseDrops(offer.TakerGets);
          const tokens = this.parseTokenUnits(offer.TakerPays);
          if (xrp > 0 && tokens > 0) {
            if (bestAskXRP === 0) bestAskXRP = xrp / tokens; // best ask = first offer
            totalSellLiqXRP += xrp;
          }
        }
      }

      // Parse buy side (TakerGets=token, TakerPays=XRP drops)
      let bestBidXRP = 0;
      let totalBuyLiqXRP = 0;
      if (buySide?.offers?.length) {
        for (const offer of buySide.offers.slice(0, 5)) {
          const xrp = this.parseDrops(offer.TakerPays);
          const tokens = this.parseTokenUnits(offer.TakerGets);
          if (xrp > 0 && tokens > 0) {
            if (bestBidXRP === 0) bestBidXRP = xrp / tokens; // best bid = first offer
            totalBuyLiqXRP += xrp;
          }
        }
      }

      // Need at least one side to have data
      if (bestAskXRP === 0 && bestBidXRP === 0) return null;

      // Mid price: average of best bid and ask, or whichever side has data
      const priceXRP = bestAskXRP > 0 && bestBidXRP > 0
        ? (bestAskXRP + bestBidXRP) / 2
        : bestAskXRP || bestBidXRP;

      const totalLiqXRP = totalSellLiqXRP + totalBuyLiqXRP;

      debug(`DEX price for ${currency}: ask=${bestAskXRP.toFixed(8)} bid=${bestBidXRP.toFixed(8)} liq=${totalLiqXRP.toFixed(0)} XRP`);

      return {
        priceXRP,
        liquidityXRP: totalLiqXRP,
        poolXRP: totalBuyLiqXRP,
        poolTokens: totalBuyLiqXRP / (priceXRP || 1),
        tradingFee: 0,
        source: 'orderbook',
      };
    } catch (err) {
      debug(`Order book price fetch failed for ${currency}:${issuer}: ${err}`);
      return null;
    }
  }

  private parseDrops(amount: any): number {
    if (typeof amount === 'string') return parseInt(amount) / 1_000_000;
    return 0;
  }

  private parseTokenUnits(amount: any): number {
    if (typeof amount === 'object' && amount?.value) return parseFloat(amount.value);
    if (typeof amount === 'string') return parseFloat(amount);
    return 0;
  }

  invalidate(currency: string, issuer: string): void {
    this.cache.delete(`${currency}:${issuer}`);
  }

  clearCache(): void {
    this.cache.clear();
  }
}
