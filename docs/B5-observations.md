# B5 PAPER research

Default off. BOT_PAPER_B5_OBSERVE=1 requires B4, flat operator-frozen PAPER, shadow stream, no seed, live trading false, reserve quotes, zero max trades and priority monitor explicitly off. Never enable on a live process. No PM2 changes in this branch.

B4 remains passive. The observer copies successful signal and flow events, checks the unchanged B4 flow rules each second and attempts one validated amm_info read per qualifying episode. No cached fallback. One outstanding request, 2s spacing and at most 60 starts per rolling hour per process. Errors and slow calls back off 120s. Confirmations take priority. Timestamps are local observations, not proof of ledger ordering. New flows during a request invalidate it.

Read data/b5-observations/YYYY-MM-DD.jsonl in file order across UTC boundaries. Join B4 signalId to B5 id. A session marker ends prior tracking. Do not count interrupted, missing, pending or expired observations as fills or losses. Journals are private, capped at 4 MiB/day and need operator archiving. Storage errors disable B5. Restart resets the rate budget and does not resume outstanding windows.

Decision and estimate records distinguish eligible and counterfactual price/depth rejections. No entry estimate without a usable confirmation snapshot. Follow-ups at 1/5/15/30/60/240/1440 minutes after that snapshot allow 15s lateness. Both legs use constant-product reserves with observed pool fee and 5 XRP input. Sampled extrema exclude gaps. No transfer fees, ledger transaction costs, latency simulation or guaranteed execution. No changes to entry, wallet, SQLite or exit logic.

Run npm run build then node scripts/test_b5_observer.js. Use synthetic pools only in CI.
