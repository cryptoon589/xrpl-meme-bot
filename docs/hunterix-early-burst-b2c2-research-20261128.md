# HUNTERIX early-burst B2/C2 research amendment — 28 Nov 2026

This amendment follows the **failed** predeclared B1 hypothesis, *before* running B2/C2 on the current VPS observations. No PAPER/PM2 trading changes.

## Why B1 is rejected

From the user's saved 28 Nov audit output (72 historical closed trades; 52 had prior issuer-verified feature rows):
- **0 of 16 historical winning trades** retained by B1.
- B1 would have allowed **1 of 52** covered closed trades, which lost ~0.083 XRP.
- In forward-signal proxy samples, B1 matched **0 of 42** complete +10m quotes, **0 of 32** +30m quotes, **1 of 35** +60m quotes; the one retained +60m case lost ~0.134 XRP.
- The A signal reference modeled **+0.9151 XRP / 42** at +10m, **+3.0762 / 32** at +30m, **+4.9393 / 35** at +60m. Scanner A covered different opportunities and mostly lost; these two cohorts are **not** apples-to-apples. Profitability is unproven.

The B1 demand for mature 5- and 15-minute changes is poorly aligned with a detector that intentionally fires at 2+ distinct buyers and 30+ XRP over ~60 seconds. Missing 5m/15m measurements are **missing evidence**, not zero price momentum.

## Frozen replacement hypotheses

- **A**: unchanged 5 XRP AMM-depth/cost reference proxy on each complete issuer-exact candidate, as in the original analysis, not deployed TDE.
- **B1**: rejected overrestrictive old hypothesis, output only for transparent comparison.
- **B2**: retain early signal if its event type is burst_seen (running burst detector already had >=2 distinct buyer wallets and >=30 XRP in 60s, along with its own wash-guard and pool checks), OR momentum_seen with a prior issuer-matched snapshot holding at least 2 buy transactions, 2 unique buyers, >=10 XRP buy volume, and buy volume >=1.25 times maximum of 1 XRP and sell volume. **No 5/15-minute price history required.** A burst event is not proof that a later buy is safe or that its wallet breadth remains valid.
- **C2**: same B2 eligible opportunities, 5 XRP if prior AMM XRP-side reserve >=3000, 2 XRP if >=900, otherwise 1 XRP (initial A requires >=500). This tests *allocation* rather than changing the selected opportunity universe.

The previous strict classification evidence, exact issue identities, source timestamp, AMM fee, no-lookahead checks and 70m cooling window are inherited.

## Interpretability rules

Use the same A complete-quote population and future reserves at each horizon for B1/B2/C2. Report B2 acceptance, **A winning opportunity retention**, outcomes A would have had for B2-rejected opportunities, return per capital deployed, win rate, PF and modeled drawdown. A 60-minute early signal is not necessarily independent of another trade on that same issue; the 70m cooldown is only an approximation.

A positive B2 is insufficient to change HUNTERIX: it is a post-B1 hypothesis formulated *in response to negative observed B1 results*, hence cannot be counted as independent out-of-sample evidence. Run the frozen B2 rules on the current data for feasibility and then **validate on subsequent market days not used to select them**.

BURST-specific wallet count and buy XRP volume are currently known transiently in the detector, but not in the stored opportunity event; B2 currently trusts the native detector's built-in threshold. A future trading candidate needs persistent event-native provenance (including count, volume, source, AMM timestamps, roundtrip prevention and executed fill limits). No unfreeze or PAPER rule change occurs with this research.
