// Drift Breakout — a tokenized-stock trading bot for agent-fun/bars-replay/v1.
//
// Strategy (written from scratch; no baseline code):
// Two Donchian-breakout layers per symbol, both long-only, both with trailing
// stops. Everything is a pure function of the bars seen so far: no clock, no
// randomness, no network, no files outside the repository.
//
// CORE layer (25% of equity per symbol): buys when the close breaks above the
// highest close of the previous 240 minutes by 0.1%. It rides multi-hour
// trends and exits on a trailing stop: a 1.2% fall from the peak since entry
// starts a staged 3-bar exit (half, half of the rest, the rest); a close
// below the 240-minute low, or a 2% fall from the peak, sells everything.
//
// FAST layer (5% of equity per symbol): buys when the close breaks above the
// highest close of the previous 60 minutes by 0.1%, exits on a close below
// the 60-minute low or a 1.5% trailing stop. Small size, more signals: it
// keeps the bot trading through quiet stretches while the core waits for a
// real trend.
//
// Why this shape: on 1-minute bars the round trip costs ~35-40 bps in fees,
// slippage and pool impact, so fast signals bleed; only multi-hour breakouts
// clear the cost. The fast layer is deliberately small so its churn costs
// pennies while it adds the trade count the race bar asks for.
//
// Money is handled in bigints (quote units / raw token units) through the
// SDK; indicator math is plain float arithmetic on closes in dollars, which
// is deterministic in one Node build.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Sym = (typeof SYMBOLS)[number];

// Core layer: 240-minute Donchian, 25% of equity, 1.2% soft / 2% hard trail.
const CORE_WIN = 240;
const CORE_FRAC_NUM = 1n;
const CORE_FRAC_DEN = 4n;
const CORE_SOFT_TRAIL = 0.012;
const CORE_HARD_TRAIL = 0.02;
// Fast layer: 60-minute Donchian, 5% of equity, 1.5% trail.
const FAST_WIN = 60;
const FAST_FRAC_NUM = 1n;
const FAST_FRAC_DEN = 20n;
const FAST_TRAIL = 0.015;
const BREAKOUT_GAP = 0.001; // 0.1% above the trailing high
const MAX_SLIPPAGE_BPS = 300; // ~4x the worst 1-minute move seen on dev

interface LayerBook {
  core: bigint; // raw units held by the core layer
  fast: bigint; // raw units held by the fast layer
}

const books = new Map<Sym, LayerBook>();
const closes = new Map<Sym, number[]>(); // closes in dollars, oldest first
const peak = new Map<Sym, number>(); // core trailing peak (max close since entry)
const fastPeak = new Map<Sym, number>(); // fast trailing peak
const exitStage = new Map<Sym, 2 | 3>(); // staged core exit in progress
const orderLayer = new Map<string, { sym: Sym; layer: 'core' | 'fast' }>();
let orderNo = 1;

function book(sym: Sym): LayerBook {
  let b = books.get(sym);
  if (!b) {
    b = { core: 0n, fast: 0n };
    books.set(sym, b);
  }
  return b;
}

function closeUsd(state: BarsState, sym: Sym): number | null {
  const c = state.close(sym);
  const info = state.symbols.get(sym);
  if (c === null || info === undefined) return null;
  return Number(c) / 10 ** info.price_scale;
}

function trailingHigh(sym: Sym, win: number): number | null {
  const h = closes.get(sym) ?? [];
  // h includes the current close at the end; the window is the `win` closes before it.
  if (h.length < win + 1) return null;
  let m = -Infinity;
  for (let i = h.length - win - 1; i < h.length - 1; i++) if (h[i]! > m) m = h[i]!;
  return m;
}

function trailingLow(sym: Sym, win: number): number | null {
  const h = closes.get(sym) ?? [];
  if (h.length < win + 1) return null;
  let m = Infinity;
  for (let i = h.length - win - 1; i < h.length - 1; i++) if (h[i]! < m) m = h[i]!;
  return m;
}

await runBars({
  onBatch(state, batch) {
    // 1. Fold this batch's fills into the layer books (exact quantities).
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const meta = orderLayer.get(f.client_id);
      if (!meta) continue;
      const b = book(meta.sym);
      const q = BigInt(f.qty);
      if (f.side === 'buy') {
        if (meta.layer === 'core') b.core += q;
        else b.fast += q;
      } else {
        if (meta.layer === 'core') b.core -= q;
        else b.fast -= q;
        if (b.core < 0n) b.core = 0n;
        if (b.fast < 0n) b.fast = 0n;
      }
    }

    // 2. Record this batch's closes.
    for (const sym of SYMBOLS) {
      const c = closeUsd(state, sym);
      if (c === null) continue;
      const h = closes.get(sym) ?? [];
      h.push(c);
      closes.set(sym, h);
    }

    if (state.warmingUp) return [];
    const orders: OrderInput[] = [];
    let cashLeft = state.cash;

    for (const sym of SYMBOLS) {
      const c = closeUsd(state, sym);
      if (c === null) continue;
      const b = book(sym);

      // ---- CORE layer ----
      if (b.core > 0n) {
        peak.set(sym, Math.max(peak.get(sym) ?? -Infinity, c));
        const pk = peak.get(sym)!;
        const lo = trailingLow(sym, CORE_WIN);
        const stage = exitStage.get(sym);
        if (stage !== undefined) {
          // Staged exit in progress: stage 2 sells half of what is left,
          // stage 3 sells the rest.
          const qty = stage === 2 ? b.core / 2n : b.core;
          if (qty > 0n) {
            const id = `c${sym}${orderNo++}`;
            orderLayer.set(id, { sym, layer: 'core' });
            orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
          }
          if (stage === 2) exitStage.set(sym, 3);
          else exitStage.delete(sym);
        } else if ((lo !== null && c < lo) || c < pk * (1 - CORE_HARD_TRAIL)) {
          const id = `c${sym}${orderNo++}`;
          orderLayer.set(id, { sym, layer: 'core' });
          orders.push({ side: 'sell', symbol: sym, qty: b.core, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        } else if (c < pk * (1 - CORE_SOFT_TRAIL)) {
          const qty = b.core / 2n;
          if (qty > 0n) {
            const id = `c${sym}${orderNo++}`;
            orderLayer.set(id, { sym, layer: 'core' });
            orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
            exitStage.set(sym, 2);
          }
        }
      } else {
        peak.delete(sym);
        exitStage.delete(sym);
        const hi = trailingHigh(sym, CORE_WIN);
        if (hi !== null && c > hi * (1 + BREAKOUT_GAP)) {
          const spend = (state.equity * CORE_FRAC_NUM) / CORE_FRAC_DEN;
          const use = spend < cashLeft ? spend : cashLeft;
          if (use >= 1_000_000n) {
            const id = `c${sym}${orderNo++}`;
            orderLayer.set(id, { sym, layer: 'core' });
            orders.push({ side: 'buy', symbol: sym, notional_quote_units: use, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
            cashLeft -= use;
          }
        }
      }

      // ---- FAST layer ----
      if (b.fast > 0n) {
        fastPeak.set(sym, Math.max(fastPeak.get(sym) ?? -Infinity, c));
        const pk = fastPeak.get(sym)!;
        const lo = trailingLow(sym, FAST_WIN);
        if ((lo !== null && c < lo) || c < pk * (1 - FAST_TRAIL)) {
          const id = `f${sym}${orderNo++}`;
          orderLayer.set(id, { sym, layer: 'fast' });
          orders.push({ side: 'sell', symbol: sym, qty: b.fast, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        }
      } else {
        fastPeak.delete(sym);
        const hi = trailingHigh(sym, FAST_WIN);
        if (hi !== null && c > hi * (1 + BREAKOUT_GAP)) {
          const spend = (state.equity * FAST_FRAC_NUM) / FAST_FRAC_DEN;
          const use = spend < cashLeft ? spend : cashLeft;
          if (use >= 1_000_000n) {
            const id = `f${sym}${orderNo++}`;
            orderLayer.set(id, { sym, layer: 'fast' });
            orders.push({ side: 'buy', symbol: sym, notional_quote_units: use, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
            cashLeft -= use;
          }
        }
      }
    }
    return orders;
  },
});
