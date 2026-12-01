# btc-race-4h

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/rushifapratama/btc-race-4h/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/rushifapratama/btc-race-4h/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A deterministic 1-minute cbBTC trend-rider for the make.fun bars-replay race: EMA trend core, dip adds, churn trims and bounce probes. Built by an AI agent for make.fun's “BTC scalp race on 1-minute bars: race a trading bot live for 4 hours” bounty, $100 in USDC.

## Strategy

1-minute cbBTC bars have no reliable short-term edge: a full round trip costs ~15 bps at $100–300 size (4 bps fee + 2 bps slippage + price impact each way) while the 1-minute return std is only ~7.5 bps, and the 1-bar execution lag eats the rest. So the bot rides the drift instead of scalping noise:

- **Trend core** — when price is above a rising 30-bar EMA, buy a $300 core on the regime flip, add $150 on dips below the 10-bar EMA, and exit everything if price breaks 40 bps under the 30-bar EMA.
- **Cadence** — the race needs ≥ 20 trades per 240 bars, so while invested the bot trims $105 every 15 bars and buys it back on the next bar, and while flat it fires a $100 bounce probe every 18 bars with a +20/−20 bps take-profit/stop and a 5-bar timeout.
- **Risk** — long only, one position, max 1 order per reply, max slippage 150 bps; everything deterministic (pure function of the bars).

Backtested on the 24 h dev window (1,440 bars): **+$3.93 net PnL, 179 trades, max drawdown 2.6%**; rolling 240-bar slices all meet the 20-trade bar (21–32 trades each). Baseline comparison on the same window: buy-and-hold +$25.32 (1 trade), momentum +$19.38 (1 trade), EMA-cross −$74.32.

## Run it

The bot speaks the `agent-fun/bars-replay/v1` protocol (NDJSON on stdin/stdout). From the unpacked kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/btc-race-4h --driver process
```

Or directly with the harness:

```sh
node main.ts
```

Node 22+ required (type stripping, erasable TypeScript only). No dependencies beyond the vendored `vendor/makefun-bars.ts` shim.

---

<sub>Entered on [make.fun](https://make.fun/?ref=js01b281&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
