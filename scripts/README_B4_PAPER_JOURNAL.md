# B4 frozen-PAPER passive event journal — NOT DEPLOYED

**Feature branch candidate created December 15, 2026.** This is an **instrumentation proposal**, not a strategy release, automated entry rule, or proof of investment performance.

## Scope

- The running v2.1.5 process remains unchanged. Source code uses a hard opt-in `BOT_PAPER_B4_EVENT_CAPTURE=1`; the staged `ecosystem.vnext.paper.config.cjs` intentionally pins it **OFF** at `'0'`. Do not enable or restart the process without an explicit separate operator-approved frozen/flat cutover.
- On opt-in startup, requires `MODE=PAPER`, `LIVE_TRADING=false`, **no wallet seed**, existing entry-freeze sentinel with reason `operator_freeze`, stream shadow-only env enabled, meme-discovery enabled and **zero open PAPER positions**. It stops recording immediately if an operator removes the freeze or positions appear.
- Every signal records first eligible, currently classified exact issuer/day; records missing/stale source AMM quote as **unquotable** and consumes its attempt. Only a new `burst_seen` or B2-like `momentum_seen` callback from existing code qualifies; no new alerts or trade approvals are generated.
- Validated AMM flows pass through the existing `classifyValidatedAmmFlow` and deduplicated `AmmPressureEvidence` handler. The journal stores each passing exact-issuer transaction hash, directional XRP volume and **time of bot observation** only during the 90-second window. No wallet addresses, payment destinations or secret credentials are stored. One hash is a transaction, **not a unique organic buyer**.
- `AMMPriceFetcher` exposes an optional passive callback after an **already-requested NEW AMM quote** is returned; it does not modify cache TTL, fetch frequency, rate limiting or fallback behavior. All observed quotes must have full AMM XRP/token reserves, timestamp and fee, and be no more than 15 seconds old. A quote before the signal is not a follow-up entry quote. The initial burst quote is captured from the already performed burst lookup.
- JSONL observation files are **separate from SQLite** in `data/b4-event-capture/YYYY-MM-DD.jsonl`. Daily hard cap 4 MiB, dedicated local directory, regular file/no-symlink enforcement, private file mode 0600, bounded 128 active signal windows, same-day first-issuer/transaction-hash dedup restored from bounded JSONL on restart, seven-day pruning of *only* capture files. Any journal write error disables the capture, never interferes with PAPER.
- A 90-second expired window is explicitly recorded with counts of validated flows and later quotes, so absence of usable entry data is never silently treated as a losing or zero-P&L simulated trade.
- **No extra RPC calls** are made. Therefore, a forward window may still have many missing later quotes: passive quote coverage is not a guaranteed 15-second sampling service. A later separately reviewed trial may request prioritized quotes through the existing shared rate limiter, but **not in this PR**.

## Known limitations

- A flow transaction hash is not a buyer identity; routed multi-leg swaps can complicate inference. Follow-through quality cannot be validated as distinct wallet count using this archive.
- Same-day first-issue attempts and transaction hashes are rebuilt from the bounded journal on startup; previous 90-second watch windows are **not** resumed. Downstream research must explicitly flag restart gaps and verify all event/quote timestamps. A crash or power failure during a write may leave an incomplete journal, in which case startup fails closed until reviewed.
- Two successful flow observations after the signal may be rare; 90 seconds of passive quote fetches may be empty.
- When the optional recorder is OFF, there are zero journal writes or callbacks to it. It has no authority to alter TDE, entry freeze, PAPER positions, profit targets, sell execution or wallet balances.
- This capture implementation has no forward performance results and is not yet VPS-tested.

## Tests

```
npm ci
npm run build
node scripts/test_b4_paper_event_journal.js
node scripts/test_b4_event_flow_probe.js
node scripts/test_b4_capture_feasibility.js
```

Running test fixtures does **not** enable capture. Even after full CI success, leave PM2 unchanged. A future controlled deployment must back up the existing PAPER state, verify zero open trades and frozen health, test rollout/rollback, check disk and RPC metrics, and retain the explicit operator freeze. Do not run a default `npm audit fix --force` as part of this strategy work.
