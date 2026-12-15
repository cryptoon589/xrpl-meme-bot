# HUNTERIX B4 — Event-flow candidate, RESEARCH ONLY

Registered December 15, 2026. No operator permission to restart, trade, deploy, enable PAPER entries, or change live configuration.

## Hypothesis

B2 accepted early burst signals without validating their persistence, while B3's 2–8 minute check rejected major early opportunities. B4 evaluates **verified AMM flow within 30–90 seconds**, not a delayed candle.

## Frozen experimental gates

1. Take the first B2-eligible, tagged, exact-issuer signal per UTC calendar date. This isolated module checks source and AMM metadata, but DOES NOT replace issuer classification, manual blacklist, TDE, wallets, cash, or trading authorization.
2. Observe individual validated successful exact-token AMM flows, with a 64-character transaction hash, direction, XRP amount and observation timestamp. At least **two distinct inflow transaction hashes**, at least **30 XRP inflows**, at least **20 XRP net inflows** and outflows no greater than **25% of inflows** between signal and decision. Two transactions are NOT necessarily two independent wallets.
3. Evaluate from signal +30s through +90s. A complete fresh AMM reserve quote must be within 15s of evaluation, timestamped **at or after the last qualifying inflow event**. XRP-side reserve >=900 XRP, reserve retention >=85% of signal-time pool, and current AMM spot change from initial signal between -12% and +35%. No five-minute candle prerequisite.
4. A qualifying first full reserve quote yields an irrevocable research-only accept/reject. No skipping a failed quote in favor of a later profitable quote. No trade is submitted or PAPER position opened.
5. A future executable PAPER trial would require proof of live quote availability, valid transfer fees, risk checks, loss limits, drawdown and realized reserve-based exits. None of this is proven by a 30–90s research classification.

Frozen candidate parameters are in src/research/b4EarlyFlowProbe.ts and are NOT optimized on forward outcomes.

## Why the existing archive cannot validate B4

The current compact PAPER database contains:
- paper_opportunity_events: one event per event-type+exact issuer per 15-minute bucket, including AMM inflow/outflow and 5-minute pressure-comparison breadcrumbs.
- paper_amm_reserve_evidence: one complete reserve sample per issuer per 5-minute bucket.
- market_snapshots: approximately one stored snapshot every 120 seconds.
- paper_stream_shadow_signals: at most one eligible signal per exact issuer per 15-minute bucket.

The validation hash is used in memory by AmmPressureEvidence but is **not written with each flow**. The archive does not persist validated per-transaction hashes or independently proven buyer identity. Therefore aggregate breadcrumbs cannot establish two independently observed inflows in 90 seconds or the true post-flow entry price. The read-only feasibility report explicitly computes NO hypothetical B4 P&L.

## What must happen before an honest forward test

A separate operator-reviewed, explicitly opt-in **observation-only** capture change must retain bounded validated transaction hashes, exact issuer, flow side/XRP amount and timestamp, plus an independent full-reserve quote after qualification. It must preserve global RPC rate limiting/backoff, never bypass entry freeze, never call TDE or buy, never expose keys, bound retention and storage and protect privacy. Review and test against an isolated data store before a controlled frozen PAPER cutover. There are no deployed capture hooks in this branch.

**December 16 is NOT a B4 forward measurement window unless individual flow capture is actually enabled by then.** B3's prospective timeline is separate. The first B4 prospective evaluation begins only after capture activation and must preserve rules frozen before observing outcomes.

## Run the isolated checks

Use the isolated review worktree after fetching the B4 branch. Commands:

    ACTIVE=/root/hunterix-vnext-stage-20261116
    REVIEW=/root/hunterix-b4-event-flow-review
    DB="$ACTIVE/data/meme_bot.paper-epoch-20261116-vnext.db"
    node "$REVIEW/scripts/test_b4_event_flow_probe.js"
    node "$REVIEW/scripts/test_b4_capture_feasibility.js"
    node "$REVIEW/scripts/audit_b4_capture_feasibility.js" "$DB" --cohort=signals --from=2026-12-09T00:00:00Z --to=2026-12-15T00:00:00Z --limit=10000

No provider requests, PM2 changes, unfreeze, database writes or trading. Do not use npm audit fix --force as part of this task.
