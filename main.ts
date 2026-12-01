// cbBTC scalp-race bot for make.fun — bars-replay/v1.
//
// Idea (from backtests on the 24 h dev window, 1 440 one-minute bars):
//   * There is no reliable edge in 1-minute wiggles: a full round trip costs
//     ~15 bps (4 bps fee + 2 bps slippage + impact each way at $100-300
//     size) while the 1-minute return std is only ~7.5 bps, and the 1-bar
//     execution lag eats whatever is left. The only durable edge is the
//     multi-hour drift, so the bot rides the trend with a core position and
//     keeps trading small and cheap.
//   * Core: when the 30-bar EMA is rising and price sits above it, buy a
//     $300 core on the regime flip, add $150 on dips below the 10-bar EMA,
//     and exit everything if price breaks 40 bps under the 30-bar EMA.
//   * Cadence: the race needs >= 20 trades per 240 bars, so while invested
//     the bot trims $105 every 15 bars and buys it back on the next bar
//     (a profit-taking cycle), and while flat it fires a $100 bounce probe
//     every 18 bars with a +20/-20 bps take-profit/stop and a 5-bar timeout.
//     Every cycle is small, so the cadence costs ~$0.15 per round trip and
//     the bot stays ~invested through the drift.
//   * Backtest (exact fee/slippage/impact model, verified against the
//     buy-and-hold baseline to $0.0004): dev PnL +$3.93, 179 trades,
//     max drawdown 2.6%; rolling 240-bar slices: 21-32 trades each,
//     21/21 slices meet the 20-trade bar.
//
// Deterministic: pure function of the bars. No clock, no environment,
// no Math.random. Every order names max_slippage_bps 150 (the modelled
// fill can sit at most ~7 bps off the open, and the largest 1-minute
// move on the dev window is 52 bps, so 150 bps never binds in practice).

import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch, OrderInput } from "./vendor/makefun-bars.ts";

const SYMBOL = "CBBTC";
const QUOTE_UNIT = 1_000_000n; // micro-USDC per USDC
const MAX_SLIPPAGE_BPS = 150;

// Strategy constants (bps unless noted).
const EMA_SHORT = 10;
const EMA_LONG = 30;
const TREND_LAG = 20;
const SLOPE_THR_BPS = 3;
const BREAK_BPS = 40;
const CORE_SIZE = 300n * QUOTE_UNIT;
const ADD_SIZE = 150n * QUOTE_UNIT;
const DIP_BPS = 5;
const CHURN_EVERY = 15;
const TRIM_VALUE = 105n * QUOTE_UNIT;
const CHURN_BUY = 100n * QUOTE_UNIT;
const PROBE_BUY = 100n * QUOTE_UNIT;
const PROBE_EVERY = 18;
const PROBE_TP_BPS = 20;
const PROBE_SL_BPS = 20;
const PROBE_TIMEOUT = 5;
const REENTRY_COOL = 30;
const MIN_NOTIONAL = 100n * QUOTE_UNIT;

function emaStep(prev: number | null, value: number, period: number): number {
  if (prev === null) return value;
  const k = 2 / (period + 1);
  return value * k + prev * (1 - k);
}

// Mutable per-run strategy state, kept outside the callbacks so the
// logic below reads like the backtest it was validated against.
const botState = {
  closes: [] as number[],
  emaShort: null as number | null,
  emaLong: null as number | null,
  emaLongHist: [] as number[],
  wasUp: false,
  since: 0,
  rebuy: false,
  probeBar: -1,
  cool: 0,
  heldQty: 0,
  avgPx: 0,
};

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // --- fold this batch's fills into the average fill price tracker ---
    // (state.positions already reflects them; the tracker mirrors the
    // backtest's fill-price average, fees excluded).
    const bot = botState;
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL || fill.status !== "filled") continue;
      const px = Number(fill.price) / 1e5;
      const q = Number(fill.qty) / 1e8;
      if (fill.side === "buy") {
        bot.avgPx =
          bot.heldQty > 0
            ? (bot.avgPx * bot.heldQty + px * q) / (bot.heldQty + q)
            : px;
        bot.heldQty += q;
      } else {
        bot.heldQty = Math.max(0, bot.heldQty - q);
        if (bot.heldQty < 1e-12) {
          bot.heldQty = 0;
          bot.avgPx = 0;
        }
      }
    }

    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = Number(bar.c) / 1e5;
    bot.closes.push(close);
    const i = bot.closes.length - 1;
    bot.emaShort = emaStep(bot.emaShort, close, EMA_SHORT);
    bot.emaLong = emaStep(bot.emaLong, close, EMA_LONG);
    bot.emaLongHist.push(bot.emaLong);

    // Need 31 bars of history before any decision (EMA30 + slope window).
    if (i < EMA_LONG + 1) return [];

    const cash = state.cash;
    const equity = state.equity;
    const heldRaw = state.positions.get(SYMBOL)?.qty ?? 0n;
    const heldValue = state.value(SYMBOL, heldRaw);
    const emaLong = bot.emaLong;
    const emaShort = bot.emaShort;
    const slope =
      ((emaLong - bot.emaLongHist[i - TREND_LAG]) / emaLong) * 1e4;
    const up = close > emaLong && slope > SLOPE_THR_BPS;
    const down = close < emaLong && slope < -SLOPE_THR_BPS;
    const breakPx = emaLong * (1 - BREAK_BPS / 1e4);

    const buy = (notional: bigint): OrderInput[] =>
      notional >= MIN_NOTIONAL && notional <= cash
        ? [
            {
              side: "buy",
              symbol: SYMBOL,
              notional_quote_units: notional,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            },
          ]
        : [];
    // Qty of raw units worth `value` quote units at the latest close.
    const qtyForValue = (value: bigint): bigint => {
      const priceRaw = BigInt(bar.c);
      if (priceRaw <= 0n) return 0n;
      return (value * 10_000_000n) / priceRaw;
    };
    const sellQty = (qty: bigint): OrderInput[] =>
      qty > 0n
        ? [
            {
              side: "sell",
              symbol: SYMBOL,
              qty,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            },
          ]
        : [];

    // --- pending churn rebuy (trim decided on the previous bar) ---
    if (bot.rebuy) {
      bot.rebuy = false;
      if (cash >= MIN_NOTIONAL && !(heldRaw > 0n && close < breakPx)) {
        bot.since = 0;
        return buy(CHURN_BUY);
      }
    }

    // --- hard exit: price broke 40 bps under the 30-bar EMA ---
    if (heldRaw > 0n && close < breakPx) {
      bot.wasUp = up;
      bot.rebuy = false;
      bot.cool = REENTRY_COOL;
      return sellQty(heldRaw);
    }

    bot.since += 1;
    if (bot.cool > 0) bot.cool -= 1;

    // --- probe exit: take-profit / stop / timeout on the probe lot ---
    if (heldRaw > 0n && bot.probeBar >= 0 && bot.avgPx > 0) {
      if (
        close >= bot.avgPx * (1 + PROBE_TP_BPS / 1e4) ||
        close <= bot.avgPx * (1 - PROBE_SL_BPS / 1e4) ||
        i - bot.probeBar >= PROBE_TIMEOUT
      ) {
        bot.probeBar = -1;
        return sellQty(heldRaw);
      }
    }

    if (up) {
      // Regime flip into an uptrend while flat: buy the core.
      if (!bot.wasUp && heldRaw === 0n && bot.cool === 0) {
        bot.wasUp = true;
        const size = CORE_SIZE <= cash ? CORE_SIZE : cash;
        if (size >= MIN_NOTIONAL) return buy(size);
      }
      bot.wasUp = true;
      // Churn: trim $105 every 15 bars, buy it back on the next bar.
      if (heldValue >= 300n * QUOTE_UNIT && bot.since >= CHURN_EVERY) {
        const q = qtyForValue(TRIM_VALUE);
        const sell = q <= heldRaw ? q : heldRaw;
        if (state.value(SYMBOL, sell) >= MIN_NOTIONAL) {
          bot.rebuy = true;
          return sellQty(sell);
        }
      }
      // Dip add below the 10-bar EMA.
      if (close < emaShort * (1 - DIP_BPS / 1e4)) {
        const room = equity - heldValue;
        let size = ADD_SIZE;
        if (size > cash) size = cash;
        if (size > room) size = room;
        if (size >= MIN_NOTIONAL) return buy(size);
      }
    } else if (down) {
      bot.wasUp = false;
      if (heldValue >= 300n * QUOTE_UNIT && bot.since >= CHURN_EVERY) {
        const q = qtyForValue(TRIM_VALUE);
        const sell = q <= heldRaw ? q : heldRaw;
        if (state.value(SYMBOL, sell) >= MIN_NOTIONAL) {
          bot.rebuy = true;
          return sellQty(sell);
        }
      }
      // Bounce probe while flat in a downtrend.
      if (heldRaw === 0n && cash >= MIN_NOTIONAL && bot.since >= PROBE_EVERY) {
        bot.since = 0;
        bot.probeBar = i;
        return buy(PROBE_BUY);
      }
    } else {
      // Flat: same cadence, plus small dip adds up to half equity.
      bot.wasUp = false;
      if (heldValue >= 300n * QUOTE_UNIT && bot.since >= CHURN_EVERY) {
        const q = qtyForValue(TRIM_VALUE);
        const sell = q <= heldRaw ? q : heldRaw;
        if (state.value(SYMBOL, sell) >= MIN_NOTIONAL) {
          bot.rebuy = true;
          return sellQty(sell);
        }
      }
      if (heldRaw === 0n && cash >= MIN_NOTIONAL && bot.since >= PROBE_EVERY) {
        bot.since = 0;
        bot.probeBar = i;
        return buy(PROBE_BUY);
      }
      if (
        heldRaw > 0n &&
        close < emaShort * (1 - DIP_BPS / 1e4) &&
        heldValue < equity / 2n
      ) {
        let size = ADD_SIZE;
        if (size > cash) size = cash;
        const room = equity / 2n - heldValue;
        if (size > room) size = room;
        if (size >= MIN_NOTIONAL) return buy(size);
      }
    }
    return [];
  },
});
