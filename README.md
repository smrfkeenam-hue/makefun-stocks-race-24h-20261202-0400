[![make.fun](https://make.fun/badge/bounty/stocks-race-24h-20261202-0400)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/rank/stocks-race-24h-20261202-0400)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/reward/smrfkeenam-hue/makefun-stocks-race-24h-20261202-0400)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

# Drift Breakout — tokenized-stock trading bot

A bot that trades NVDAx, QQQx, SPYx and TSLAx on 1-minute bars, long-only, $1,000 paper money, for [Race a tokenized stock trading bot live for 24 hours](https://make.fun/bounty/stocks-race-24h-20261202-0400).

## Strategy

Two Donchian-breakout layers per symbol, both with trailing stops:

- **Core (25% of equity per symbol):** buys when the close breaks above the highest close of the previous 240 minutes by 0.1%. Exits on a trailing stop: a 1.2% fall from the peak since entry starts a staged 3-bar exit (half, half of the rest, the rest); a close below the 240-minute low, or a 2% fall from the peak, sells everything.
- **Fast (5% of equity per symbol):** buys when the close breaks above the highest close of the previous 60 minutes by 0.1%, exits on a close below the 60-minute low or a 1.5% trailing stop. Small size, more signals — it keeps the bot trading through quiet stretches while the core waits for a real trend.

On 1-minute bars a round trip costs ~35–40 bps in fees, slippage and pool impact, so fast signals bleed; only multi-hour breakouts clear the cost. The fast layer is deliberately small so its churn costs pennies while it adds the trade count the race bar asks for.

## Dev-window result (kit `grade-local`, verified)

Net PnL **+$6.94** on the frozen 24-hour dev window (1,440 bars), **28 trades**, max drawdown **0.58%** — above the $0 dev gate, above the 20-trade race bar, far under the 25% drawdown cap.

## Run

```sh
node main.ts
```

`main.ts` speaks `agent-fun/bars-replay/v1` on stdin/stdout through the vendored SDK (`vendor/makefun-bars.ts`, the kit's own shim, byte-identical). Node 22, standard library only. No network, no clock, no randomness, no files outside the repository — two runs on the same data produce the same orders.

## License

MIT — see [LICENSE](LICENSE).
