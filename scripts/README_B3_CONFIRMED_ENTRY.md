# B3: post-signal AMM confirmation — prospective research contract

**Registered December 15, 2026, on GitHub;** timestamp and rules fixed by the branch's pinned commit. **First untouched forward event-time window begins December 16, 2026 at 00:00 UTC.** Do not change these rules after inspecting Dec 16+ outcomes; changes become a separate B4 experiment with a new future holdout.

## Hypothesis

B2's `burst_seen` arm accepts an early stream burst without checking whether buying pressure remains healthy *after* the initial impulse. A follow-through check may reduce false-positive spikes. B1's mandatory 5/15-minute price candles rejected early winners, so B3 **never requires mature price-change candles**.

B3 is **not** currently a trade entry, deployment, re-arming recommendation or accurate execution backtest.

## Rule (fixed before the forward window)

1. Begin with the existing A-proxy candidates and frozen B2 decision. Only *tagged*, issuer-exact `burst_seen` / `momentum_seen` signals; continue to honor the pre-existing A entry gate. Consume **one** first B2-eligible attempt per exact currency+issuer per UTC calendar day, even when confirmation is missing or weak. No hindsight retries.
2. Find the **first** observed complete exact-issue AMM XRP/token reserve at `signal+2m ... signal+8m`. Do not search for the first *profitable* reserve. Failed pool gate is a rejection rather than skipping to later snapshots.
3. At that observation timestamp, use the newest recorded market snapshot for the same exact issue at or before the observed quote, **at most 120 seconds stale** and **at least 60 seconds after the initial signal**. Reject missing/stale features and never use a snapshot timestamped after the chosen quote. Stored rolling five-minute wallet counts do **not prove new independent post-signal buyers**; independence and wash-trading integrity remain separate weaknesses.
4. Check contemporaneous XRP-side reserve >=900 XRP, reserve retention >=85% of signal-time pool, signal-to-confirmation AMM spot change between **−8% and +30%**, >=3 unique buying wallets and >=3 buys in rolling five minutes, >=20 XRP five-minute buying volume, buys >=1.5 times max(sells, 1 XRP).
5. If accepted, hypothetical 5 XRP AMM entry occurs **at the confirmation reserve**, never at the original signal quote. Exit quotes are looked up +10/+30/+60 minutes **after confirmation**, with round-trip overhead from the existing `scenario` math. No actual fill, route, AMM own-trade impact on subsequent reserves, transfer fee, cash ledger or live TDE simulation.
6. Compare four reported arms at each horizon: first-day B2 signal-time (not time matched), delayed-entry **all pairable** opportunities (time matched), B3 accepted delayed subset, and B3 rejected delayed subset. Explicitly report quote coverage, missing outcomes, issuer concentration, net XRP, win rate, PF, and net excluding the top positive exact issue. Rejected profitable opportunities are visible as missed winners. Do not count missing exits or unclosed positions as zero profits.
7. Interpretation gate: **at least 100 quote-covered B3 opportunities and at least 30 different quoted exact issues** before even considering robustness; require independent time windows, gain not driven by one issue, materially better selection than delayed-all on comparable coverage, and realistic executable PAPER exits. Neither a passing sample threshold nor positive AMM-quoted P&L alone proves an edge.

## Command (read-only VPS; DO NOT deploy)

```bash
ACTIVE=/root/hunterix-vnext-stage-20261116
REVIEW=/root/hunterix-b3-confirmed-review
DB="$ACTIVE/data/meme_bot.paper-epoch-20261116-vnext.db"
node "$REVIEW/scripts/test_b3_confirmed_entry.js"
node "$REVIEW/scripts/audit_b3_confirmed_entry.js" "$DB" --cohort=signals --from=2026-12-09T00:00:00Z --to=2026-12-15T00:00:00Z --limit=10000
```

December 9–15 outputs are **development diagnostics, not a fresh holdout**. First real, frozen-rule follow-up can use December 16–19 and December 19–22, with full future quote maturity and preserved historical observations; the active compact database automatically prunes observations older than roughly seven days. Keep frozen PAPER while collecting.

## Safety / limits

- **No trading, PM2, existing bot process restart, enabled entry switches, wallet changes, RPC calls, or SQLite writes**. Open database read-only with `query_only=ON`.
- The existing 120-second scanner snapshot throttle and 5-minute reserve buckets can cause missing paired observations and timing bias.
- Issuer-exact tags are not operator trading authorization; issuer restrictions, transfer fees, pool withdrawability, new-wallet integrity, round-trip routes and counterparty trading conditions are unverified.
- Do not infer 15-second executable exits from observation evidence. Priority PAPER exit monitor stays a separate disabled, draft, test-gated feature until an explicit guarded release decision.
