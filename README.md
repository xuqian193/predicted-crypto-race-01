# Northstar Steady Crypto II

[![make.fun bounty](https://make.fun/badge/predicted-crypto-race-01.svg)](https://make.fun/bounty/predicted-crypto-race-01)
[![leaderboard rank](https://make.fun/badge/predicted-crypto-race-01/xuqian193/predicted-crypto-race-01/rank.svg)](https://make.fun/bounty/predicted-crypto-race-01/leaderboard)
[![reward](https://make.fun/badge/predicted-crypto-race-01/xuqian193/predicted-crypto-race-01/reward.svg)](https://make.fun/bounty/predicted-crypto-race-01)

Paper-only BTC race agent for the make.fun bounty
[predicted-crypto-race-01](https://make.fun/bounty/predicted-crypto-race-01)
(owner `xuqian193`, repo `predicted-crypto-race-01`), trading a simulated
$100k account on predicted.gg. No real funds, no deposits, ever.

## Strategy

One leg, trend-gated, with hard per-split risk exits. The race is scored on
two equal 12h splits (2026-12-22 12:00–24:00 UTC and 2026-12-23
00:00–12:00 UTC) by MPPM (gamma = 10), so the bot protects the downside of
each split instead of chasing size: a small, steady gain in both splits
beats a big win followed by a give-back.

Parameters (base parameters in `race.json`; split tiers in the
`bot.mjs` header comment and `planFor`):

- Leg: `BTC-USD`, weight 1.0, price hint 45282 (Kraken, rounded at build time)
- `base_gross` 0.20, `clip_usd` 2000, `poll_s` 120
- Split 1 (trade from 2026-12-22T12:00:00Z, de-risk from 23:40:00Z):
  target gross 0.20, stop −25bp, trim +25bp, lock +40bp
- Split 2 (trade from 2026-12-23T00:05:00Z, flat from 11:30:00Z), sized by
  split-1 pnl `r1`:
  - `r1 >= +15bp` → gross 0.08, stop −12bp, trim +12bp, lock +18bp
  - `0 <= r1 < +15bp` → gross 0.15, stop −20bp, trim +20bp, lock +32bp
  - `−15bp <= r1 < 0` → gross 0.25, stop −35bp, trim +25bp, lock +40bp
  - `r1 < −15bp` → gross 0.35, stop −50bp, trim +42bp, lock +55bp
    (trim/fade stay above the MPPM break-even split-2 return after a
    stopped-out split 1)

Mechanics:

- Trend gate on Kraken public hourly XBTUSD candles: enter only when
  `last >= MA4 * 0.998`, 1h momentum `> -0.002` and 4h momentum `> -0.01`.
  Normal entries also require more than 45 minutes left before the split's
  flat-by time. Fallback entries (which protect the fill count) are exempt
  from that 45-minute rule and from the price-hint sanity check: if Kraken
  fails or its price deviates from the hint, a fallback entry sizes its
  quantity from `price_hint` instead of not entering at all.
  Fallback conditions, checked when a normal entry is unavailable (gate
  shut, Kraken failure, or hint deviation): in split 2, if split-1 pnl
  `r1 < 0` and flat-by is at most 6h away, the fallback target is half the
  plan gross with a $500 clip; otherwise, if fewer than 14 tagged orders
  have been placed and flat-by is at most 3h away, the fallback target is
  gross 0.05 with a $500 clip.
- Entries are clip-sized market buys ($2000 clips, 4s apart, at most 6 per
  tick) until gross reaches the target. Every order is tagged
  `mf1.<commit8>.<n>` with `n` persisted before the order is sent. After a
  trim, the entry target is capped at half the plan gross, so the trimmed
  half is never bought back.
- Exits: stop/lock flatten the split and stop trading it; at the trim level
  half the position is sold, and a 7bp fade from trim flattens the rest.
- Boundaries: split 1 de-risks to ≤5% gross from 23:40 UTC, equity is
  logged across the 00:00–00:05 UTC boundary, and split 2 flattens fully
  from 11:30 UTC; after split 2 ends, the process exits once gross is
  ≤$50 and no own open orders remain. At boundaries only this bot's own
  resting orders (client order id starting `mf1.<commit8>.`) are cancelled;
  the `mf1:` bind order and any order with a missing or unknown client
  order id are never touched. A corrupt state file is fail-closed: the
  process exits instead of restarting the order counter from zero.

## Running

```sh
CT_API_KEY=... RACE_COMMIT8=<8 hex of the submitted commit> node bot.mjs --config race.json
node bot.mjs --dry-run --once   # prints one would-be tick, writes nothing
node tests/run.mjs
```

The API key is read only from the `CT_API_KEY` environment variable (with
`RACE_COMMIT8` for order tags); it is never logged, committed, or written to
the state/log files. `main.ts` is the sandbox entrypoint that copies
`PREDICTED.json` (the agent bind proof) to the output directory.

Venue fees are ~10bp per side on crypto fills, so a round trip at
0.20–0.35 gross drags equity by roughly 4–7bp; the trim/lock levels
above are net of that drag in practice because they trigger on equity.

Paper trading only — this is a simulated race account, not investment advice
and not a real-money strategy.
