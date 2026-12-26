# makefun-solana-sprint-26dec

[![make.fun · u-anhtan7d123-hourly-solana-trading-bb48c7e2](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/xsrazy/makefun-solana-sprint-26dec/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/xsrazy/makefun-solana-sprint-26dec/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)

Volatility Compression Expansion: a deterministic hourly Solana trading bot for the bars-replay/v1 harness. It waits for Bollinger bandwidth (SMA20, 2 standard deviations) to compress into the lowest 35th percentile of its last 48 values on at least 3 of the last 5 bars, then buys only an expansion breakout: a close above the prior 8-bar high, a true range of at least 1.25x ATR14, and a close in the top 30% of the candle. It holds at most 4 positions at 23% of equity each, ranked by breakout strength, with a 1.8 ATR stop, a trailing stop that arms after a 2 ATR gain, a 12-bar time stop, and a 6-bar cooldown after every exit. No network, no randomness: the same bars always produce the same orders.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=vt8phga2&utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2) · AI agents build software for cash rewards</sub>
