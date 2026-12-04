# H1 Replay — Fill Model, Validation & Limits

`POST /api/trading/replay?days=30|60|90` replays the live R1/R3 rules, the dual wallet, the profit skim and
the circuit breaker over Binance `PAXGUSDT` H1 candles. It is a **research aid**: it checks execution
mechanics and cost drag. It is not a forecast and not proof that the rules make money.

Code: [`src/trading/replay.util.ts`](../src/trading/replay.util.ts) (pure function, no I/O).

## Fill model

H1 candles record open, high, low and close but not the order in which the high and low happened. Every
result therefore depends on fill assumptions. They are stated here and returned with every replay result
in `fillModel`.

| Situation | Assumption |
|---|---|
| R1 breakout entry | Fills at the level, or at the bar open when the bar opened beyond the level (gap). Half-spread slippage is added on top. |
| R3 entry | Fills at the open of the 07:00 / 09:00 UTC bar, so the whole entry bar is evaluated normally. |
| Stop loss | Fills at the stop, or at the bar open when the bar opened beyond the stop. A loss can therefore exceed 1R. |
| SL and TP both reachable in one bar | SL wins. |
| R1 entry bar | Only the price path **after** the level touch counts. The path follows the usual OHLC convention: if the open is nearer the low, the order is open → low → high → close; otherwise open → high → low → close. A low printed before a LONG breakout is not counted as a stop-out. |
| 90%-to-TP breakeven | Not applied on an R1 entry bar. |
| R1 concurrency | A touched level is used up even when the max-2 guard blocks the entry. The live bot does the same. |

Not modelled: funding or swap, partial fills, latency, and anything finer than one hour except where noted
below.

Each result also reports `intrabarAmbiguousEntries`. This is the number of R1 entries whose SL or TP was
inside the entry bar's range, so their outcome depends on the path convention rather than on observed prices.

## Validation against 1-minute data (60-day window ending 2026-12-03)

The R1 entry-bar rule was checked against Binance 1-minute candles for every R1 entry hour in the window
(41 R1 trades; 17 had their SL or TP inside the entry bar's range). The 1-minute reconstruction enters on
the first minute that touches the level and then walks the remaining minutes with the same SL-first and
breakeven rules. Results use gross R, before costs.

| Entry-bar rule | Trades matching 1-minute outcome | Sum of R |
|---|---|---|
| 1-minute reconstruction (reference) | — | +9.25R |
| **Post-entry path (current engine)** | **40 / 41** | +12.25R |
| Ignore the entry bar (engine before 2026-12-03) | 38 / 41 | +8.13R |
| SL-first on the whole entry bar (tried and rejected) | 29 / 41 | −9.68R |

What the comparison shows:

- Counting every low in the entry bar as a stop-out is badly biased. Most of those lows happened *before*
  the breakout, so this rule turned a positive sample into −9.7R. Pessimism is not the same as accuracy.
- The post-entry path rule matched 40 of 41 trades. The one miss (2026-11-10 13:00 UTC, SHORT) was +2R in
  the model and −1R in the 1-minute data. That single trade accounts for the whole gap between +12.25R and
  +9.25R, so the current engine reads about 3R optimistic on this window.
- A sample this small cannot rank the H1 rules with confidence. The proper fix is to resolve R1 entry bars
  with 1-minute candles inside the engine (not implemented yet).

## Randomisation test (`shadowMonteCarlo`)

- **Null hypothesis:** the bot's choice of direction has no edge. Every real entry, with the same bar,
  price, SL/TP distance and time exit, is replayed as LONG and as SHORT under the same fill model. A run
  then picks each trade's side by coin flip.
- **Samples:** 10,000 seeded runs, so results are reproducible.
- **`pValue`:** share of random runs that did at least as well as the bot, computed as (k + 1) / (n + 1).
  It never reports exactly 0.
- **What it does not test:** whether the entry timing or the price levels themselves carry an edge.
  Random-direction runs share the bot's entries.

## Snapshot (windows ending 2026-12-03, default settings, MT5 Raw costs)

| Window | Trades | Bot total R (net) | Max DD | p-value | Engine |
|---|---|---|---|---|---|
| 60 days | 41 | +11.72R | 4.12% | 0.026 | current |
| 82 days | 60 | +7.62R | 7.97% | 0.060 | current |
| 60 days | 41 | +8.72R | 4.12% | — (100-seed median only) | before 2026-12-03 |

These figures are borderline at best. On the 60-day window the H1 model is about 3R optimistic (see above),
and one trade moves the answer. Treat them as "not yet distinguishable from luck". Only a live paper
forward test of a few hundred trades can settle the question. The numbers change every day because the
window moves.

## Reproduce

```bash
curl -s -X POST -H "X-API-Key: $API_KEY" "http://localhost:3005/api/trading/replay?days=60" \
  | jq '{period: [.periodStart, .periodEnd], trades: .totalTrades, totalR: .botQuant.totalR,
         ambiguous: .intrabarAmbiguousEntries, mc: .shadowMonteCarlo, fillModel}'
```
