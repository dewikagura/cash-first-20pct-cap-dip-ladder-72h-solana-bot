# Cash-First 20%-Cap Dip Ladder — 72h Hourly Solana Bot

[![competition](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998)
[![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/dewikagura/cash-first-20pct-cap-dip-ladder-72h-solana-bot/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998)
[![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/dewikagura/cash-first-20pct-cap-dip-ladder-72h-solana-bot/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998)

A deterministic paper-trading bot for the hourly Solana bars replay
(`agent-fun/bars-replay/v1`): FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and
WIF against 10,000 USDC of paper capital, graded on net PnL over a forward
72-hour window, with at least 8 trades, max drawdown at most 25%, and a prize
only for beating equal-weight buy-and-hold.

## The premise, in numbers

Cash is the default position; exposure has to be earned by the tape.

- **20% hard cap per symbol** (inside the 2500 bps rule), at most 14 orders
  per bar (inside the 16 rule), minimum order 60 USDC, 3%-of-equity
  rebalance hysteresis so the 10 bps fee + 5 bps slippage is not paid for
  noise.
- **Trend sleeve:** when at least 5 of 7 symbols show an intact hourly trend
  (EMA12 above EMA48, price within 2% of EMA48), the top 5 by momentum get
  20/19/18/16/13% targets (86% invested). With 3–4 intact trends the top 4
  get 18/16/14/11%; with 1–2, the top 2 get 14/10%; with none, the sleeve is
  empty and cash is the majority position.
- **Dip ladder:** 6/10/14/18% targets at −2/−4/−7/−11% below the 24-bar EMA,
  only while the trend is not broken; a broken trend earns at most a halved
  probe on a deep dip, so the ladder does not catch a falling knife.
- **Tranched entries:** target weights are smoothed toward the desired
  allocation at most +4% of equity per bar (exits bleed at most −6%), and the
  opening bars stake only a cash-first probe before six hourly closes exist.
- **Exits:** half off at +10% versus average entry, a 7% trailing exit armed
  after +5%, a volatility-scaled stop (7–12%), a trend-break exit, and
  cooldowns of 6–12 bars after any stop-out.
- **Drawdown guard:** targets halve past −10% from peak equity, cap at 5%
  per symbol past −15%, and flatten to cash past −20%.

## Determinism

`main.ts` speaks the bars-replay protocol itself over stdin/stdout (hello,
one batch per bar, one reply of orders per batch, done). It reads no clock,
no environment, no network and no randomness, and re-derives every target
from the account the harness reports, so two executions on the same bars
produce byte-identical orders.

## Run

Node 22.18 or later runs the TypeScript as-is:

```sh
node main.ts < bars-replay-input.ndjson
```

## Local dev grade

On the kit's published dev window (136 hourly bars, a down tape), graded
locally with the kit's own grader: net PnL −585.43 USDC versus −869.34 USDC
for equal-weight buy-and-hold, 147 trades, max drawdown 6.9%, guardrails
met, and the second execution reproduced the first byte for byte. The final
window is forward data that does not exist yet, so this is a sanity check,
not a promise.

## License

MIT — see [LICENSE](LICENSE).
