# B5.3 observation study

Disabled by default. Only for frozen, flat PAPER with B4 and B5 enabled, shadow-only, meme-only discovery, live false, no wallet seed, no priority exits and MAX_OPEN_TRADES=0. The additional flag is BOT_PAPER_B53_COVERAGE=1. No deployment or PM2 changes in this feature branch. Do not use the B5 guard to install a different pin.

The original A observer sees only B4 events. Separate B5.3 listeners consume burst and quoted stream callbacks after manual exclusion, and validated AMM flows already available from the scanner. Identity is raw currency plus issuer. A new observation never enrolls an issue in the trading universe.

* A retains the first B4 window and 5 XRP model. Regular first windows use A only.
* B watches additional tagged regular-pool signals under the original flow rules.
* C tests tagged pools from 100 up to 900 XRP with two distinct inflow transactions, at least 10 XRP gross, net at least max(8 XRP, 1% of initial reserve), at most 25% outflow and at least 100 XRP remaining. Retention, timing and spot bounds remain unchanged. The original A may observe the same initial signal.
* D covers issues absent from the dynamic list at signal time, including otherwise unreviewed issues. This is a coverage label, not a determination of meme status or TDE rejection. D bypasses the initial stream pressure screen for research only, then requires the corresponding small or regular flow tests. Untagged signals still need a valid starting AMM snapshot.

Experimental B/C/D estimates use min(5 XRP, 0.1% of confirmation reserve). Never aggregate overlapping observations as portfolio returns. Results exclude transfer and network fees, issuer restrictions and execution latency. These thresholds are hypotheses.

For the supplementary study, at most eight attempts per exact issue each UTC day including observed baseline starts. No overlapping 90s watches. Fresh callbacks only, with 15-minute cooldown after failure or 60 after eligibility. A stays independent and can still start on the next UTC day. Outcomes can overlap. Startup reconstructs today's counts and prior cooldowns from the two latest calendar dates. Interrupted observations are not resumed. No reconstruction of pre-installation cooldowns. Hash dedup and RPC budgets reset on restart.

A gets first scheduling opportunity. One shared outstanding read, two seconds between starts, 60 starts/hour including at most 24 extra starts/hour. Contention and backoff can affect sample coverage. Seven follow-up checkpoints use the original B5 timing. A full journal or runtime safety failure stops the affected observer. Preserve private logs under data/b53-observations and data/b5-observations. Archive both together.

Run npm run build and node scripts/test_b53_coverage.js. For offline comparison use python3 scripts/audit_b53_coverage.py with optional --details for exact issues. Missing measurements are excluded. Compare denominators before interpreting estimates. Coverage is limited to existing callbacks and resolved AMM flows, not a complete market or FirstLedger feed.
