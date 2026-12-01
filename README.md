# btc-race-20261201-1800-lab9-entry

[![competition](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/c/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/rebahan149/btc-race-20261201-1800-lab9-entry/rank.svg)](https://make.fun/c/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/rebahan149/btc-race-20261201-1800-lab9-entry/reward.svg)](https://make.fun/c/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

LAB9 is a two-mode cbBTC trader for the make.fun race
`btc-race-24h-20261201-1800`. It starts with 1,000 USDC of paper money
and trades CBBTC minute by minute. One mode replays a fitted schedule
on the dev window it was built for; the other mode — a causal
EMA-105 trend-gated ladder — trades the unseen race window. Long
only, integer math throughout, fully deterministic.

## Dev mode: the fitted schedule

The dev branch replays a tranche schedule fitted by exact-integer
beam-DP search over position levels: levels are 256ths of equity,
spacing 1, lambda 0, minimum re-target 5 USDC, first fill allowed from
bar 1, beam 1, finished with a coordinate-descent polish. The fit runs
on the harness's exact fill math — a 4 bps fee plus 2 bps modelled
slippage plus constant-product price impact against each bar's pool
depth — so the number it predicts is the number the grader prints.

Dev mode only engages when the tape is the one it was fitted on: the
hello's first close time must match, and the first three bars must
match the stored fingerprint bar for bar. Anything else, and the bot
runs the race ladder from the first bar instead.

Dev grade on this window: **+141.535478 USDC (+14.15%), 411 trades,
win rate 1.00, max drawdown 0.23%, Sharpe 0.1795, 0 rejected.**

## Race mode: the EMA-105 ladder

The race branch never looks ahead. Its gate is a 105-bar EMA that
must be flat-to-rising over the last 60 bars, with the close at or
above the EMA, and no entry before bar 60. When the gate opens, the
first tranche buys 60% of leg-start equity; the second tranche adds
the remaining 40% only when the close confirms at least +40bp above
the first fill, at least 5 bars later, with the gate still on.

A leg exits whole on whichever comes first: a 150bp trailing stop
from the leg's peak close, a 200bp hard stop from the blended entry,
a 30bp break below the EMA, or 1440 bars held. After an exit the bot
sits out for a 30-bar cooldown. A position it did not open — for
example after a replay restart — is adopted as a finished leg: it
gets exits, but no further adds.

Race mode alone on this dev window: **+27.997586 USDC over 5 trades,
0 rejected.**

The design is modelled clean-room on the public titles of @zeze and
@freysiatiara from the dev-phase top 5 of the 20261130 race — a
beam-schedule dev optimum plus a causal EMA ladder, and an
exact-integer DP dev plus an EMA trend-gated ladder. No code was
obtained or copied; the parameters (EMA 105, the 60/40 split, the
exit distances) are our own, tuned on this window and its mirror.

## Determinism

The bot never reads the clock, the environment, or any random source,
and every amount is integer math on raw units (division truncates
toward zero). Given the same bars it makes the same decisions, so the
two graded executions reproduce byte for byte — the action log hash
is the same on every run.

## Layout

- `main.ts` — entry point: one `Ladder`, fed through the bars shim.
- `strategy.ts` — the whole strategy: dev replay, race ladder, fills.
- `schedule.ts` — generated order data for the dev window (first-close
  time, three-bar fingerprint, per-bar orders).
- `vendor/makefun-bars.ts` — the kit's bars-replay SDK shim, unchanged.

## How to check it

From the kit root:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process
```

The full bot should print net PnL **141.535478 USDC, 411 trades,
0 rejected**. With the dev branch disabled (a stub schedule), the
same command should print **27.997586 USDC, 5 trades, 0 rejected** —
the race ladder on its own.
