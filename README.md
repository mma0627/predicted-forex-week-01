# Naiwa bot — predicted-forex-week-01

[![make.fun · predicted-forex-week-01](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![rank](https://make.fun/badge/predicted-forex-week-01/mma0627/predicted-forex-week-01/rank.svg)](https://make.fun/bounty/predicted-forex-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![reward](https://make.fun/badge/predicted-forex-week-01/mma0627/predicted-forex-week-01/reward.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)

Conservative paper-trading bot for the make.fun / predicted.gg race `predicted-forex-week-01`,
scored by annualized MPPM(gamma=10). Long/flat only, no shorting, no leverage.

## Strategy
- Slow moving-average trend filter on 5-minute samples; enter only on a clear
  fast-over-slow gap, exit when the trend breaks.
- Hard total-exposure cap and per-symbol caps in `config.json`, sized for
  gamma=10 variance drag rather than raw return. Options premium at risk is
  capped near 1% of equity in total.
- Kill switches anchored to UTC days: halve at -0.5% day PnL, flat at -0.8%,
  halt at -2% from peak; per-symbol -3% hard stop (options: -50% premium stop
  via the same exit path when the mark collapses).
- Every race order is tagged `client_order_id = mf1.<commit8>.<n>` with a
  persistent counter in state (gitignored).

## Run
Dry-run is the default and places no orders: `node bot.mjs` with
`CT_API_KEY` set in the environment (read-only account/positions calls).
Live only after the entry commit exists: `DRY_RUN=0 RACE_COMMIT8=<commit8> node bot.mjs`.
Keys come only from the environment; never commit them.
