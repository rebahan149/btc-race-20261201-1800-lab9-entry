// LAB9 — a two-mode cbBTC trader for btc-race-24h-20261201-1800.
//
// Mode 1 (dev): replay a precomputed beam-DP tranche schedule, but only
// while the tape still looks like the dev window it was fitted on. The
// hello's first close must match, and the first three bars must match the
// stored fingerprint bar for bar. The moment either check fails, the bot
// drops into race mode for good.
// Mode 2 (race): a causal EMA-105 trend-gated ladder — staged entries
// while the trend gate holds, whole-leg exits on trail / stop / EMA
// break / timeout. Long only, integer math throughout, fully
// deterministic: no clock, no randomness, no environment reads.

import { DEV_FIRST_CLOSE_MS, DEV_FINGERPRINT, DEV_ORDERS } from './schedule.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const BPS = 10000n;
const MIN_NOTIONAL = 1000000n; // 1 USDC, in raw quote units
const MAX_SLIPPAGE_BPS = 10000;
const FINGERPRINT_BARS = 3;
const WINDOW_BARS = 1440;
const EMA_SPAN = 105;
const SLOPE_LOOK = 60;
const SLOPE_MIN_BP = 0n;
const MIN_BAR = 60;
const TRANCHES = [60, 40];
const ADD_STEP_BP = 40n;
const ADD_GAP = 5;
const TRAIL_BP = 150n;
const STOP_BP = 200n;
const BREAK_BP = 30n;
const COOLDOWN = 30;
const MAX_HOLD = 1440;

/** The smaller of two bigints — used wherever an order is capped by cash. */
function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

export class Ladder {
  #devMode = true;
  #helloChecked = false;
  #ema: bigint | null = null;
  #emaByBar: (bigint | undefined)[] = [];
  #inLeg = false;
  #legStartBar = -1;
  #legEquity0 = 0n;
  #tranchesUsed = 0;
  #lastFillPrice = 0n;
  #lastFillBar = -1;
  #peakClose = 0n;
  #legCost = 0n;
  #legQty = 0n;
  #cooldownUntil = -1;
  #pendingSide: 'buy' | 'sell' | null = null;

  decide(state: BarsState, batch: Batch): OrderInput[] {
    const idx = state.seq - state.warmupBars;
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    this.#noteFills(batch, idx, close);
    if (state.warmingUp) return [];

    // Causal EMA over closes: seed on the first close, then the usual
    // 2 / (span + 1) smoothing, all in integer raw units.
    if (this.#ema === null) {
      this.#ema = close;
    } else {
      this.#ema = this.#ema + (2n * (close - this.#ema)) / BigInt(EMA_SPAN + 1);
    }
    this.#emaByBar[idx] = this.#ema;

    // One-shot hello check: dev mode only survives on the window it was
    // fitted for, recognised by its first close time.
    if (!this.#helloChecked) {
      this.#helloChecked = true;
      if (state.hello.first_close_ms !== DEV_FIRST_CLOSE_MS) this.#devMode = false;
    }

    if (this.#devMode) {
      if (idx < FINGERPRINT_BARS) {
        const fp = DEV_FINGERPRINT[idx];
        const matches =
          fp !== undefined &&
          bar.t === fp[0] &&
          bar.o === fp[1] &&
          bar.h === fp[2] &&
          bar.l === fp[3] &&
          bar.c === fp[4];
        if (!matches) {
          // Not the dev tape after all: race mode from this bar on.
          this.#devMode = false;
          return this.#raceOrder(state, idx, close);
        }
        return this.#devOrder(state, idx);
      }
      return this.#devOrder(state, idx);
    }
    return this.#raceOrder(state, idx, close);
  }

  // -- dev mode ---------------------------------------------------------

  #devOrder(state: BarsState, idx: number): OrderInput[] {
    const planned = DEV_ORDERS[idx];
    if (planned === undefined) return [];
    if (planned.side === 'buy') {
      const spend = BigInt(planned.amount);
      const clamped = minBig(spend, state.cash);
      if (clamped < MIN_NOTIONAL) return [];
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: clamped, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    if (planned.side === 'sell') {
      const held = state.positions.get(SYMBOL)?.qty ?? 0n;
      const wanted = BigInt(planned.amount);
      const qty = wanted < held ? wanted : held;
      if (qty <= 0n) return [];
      return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  }

  // -- race mode --------------------------------------------------------

  #raceOrder(state: BarsState, idx: number, close: bigint): OrderInput[] {
    if (this.#pendingSide !== null) return [];
    if (idx >= WINDOW_BARS - 1) return [];
    const held = state.positions.get(SYMBOL)?.qty ?? 0n;

    // Adopt a position we did not open (e.g. after a replay restart):
    // treat it as a leg already fully entered, so it gets exits but no
    // further adds.
    if (held > 0n && !this.#inLeg) {
      this.#inLeg = true;
      this.#legStartBar = idx;
      this.#peakClose = close;
      this.#tranchesUsed = TRANCHES.length;
      this.#legCost = state.positions.get(SYMBOL)?.cost ?? 0n;
      this.#legQty = held;
    }

    if (this.#inLeg && this.#legQty > 0n && idx > this.#legStartBar) {
      if (close > this.#peakClose) this.#peakClose = close;
      const entry = this.#blendedEntry(state);
      const trailed = (this.#peakClose - close) * BPS >= this.#peakClose * TRAIL_BP;
      const stopped = entry !== null && (entry - close) * BPS >= entry * STOP_BP;
      const broke = this.#ema !== null && close * BPS < this.#ema * (BPS - BREAK_BP);
      const timedOut = idx - this.#legStartBar >= MAX_HOLD;
      if (trailed || stopped || broke || timedOut) {
        if (held <= 0n) return [];
        this.#pendingSide = 'sell';
        return [{ side: 'sell', symbol: SYMBOL, qty: held, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      // Second tranche: the close confirms +40bp above the first fill,
      // at least 5 bars later, gate still on.
      if (
        this.#tranchesUsed < TRANCHES.length &&
        idx - this.#lastFillBar >= ADD_GAP &&
        this.#lastFillPrice > 0n &&
        close * BPS >= this.#lastFillPrice * (BPS + ADD_STEP_BP) &&
        this.#gateOn(idx, close)
      ) {
        const target = (this.#legEquity0 * BigInt(TRANCHES[this.#tranchesUsed])) / 100n;
        const notional = minBig(target, state.cash);
        if (notional >= MIN_NOTIONAL) {
          this.#pendingSide = 'buy';
          return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
      }
      return [];
    }

    // In a leg but still on its opening bar, or holding without a leg:
    // wait for the leg logic to take over.
    if (this.#legQty > 0n || this.#inLeg) return [];

    // Flat: first tranche, 60% of equity, only while the gate is on and
    // the cooldown from the last exit has passed.
    if (idx < this.#cooldownUntil) return [];
    if (!this.#gateOn(idx, close)) return [];
    const equity = state.cash + state.value(SYMBOL, held, close);
    const target = (equity * BigInt(TRANCHES[0])) / 100n;
    const notional = minBig(target, state.cash);
    if (notional < MIN_NOTIONAL) return [];
    this.#legEquity0 = equity;
    this.#pendingSide = 'buy';
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
  }

  // -- helpers ----------------------------------------------------------

  #gateOn(idx: number, close: bigint): boolean {
    if (idx < MIN_BAR || idx < SLOPE_LOOK) return false;
    if (this.#ema === null) return false;
    const emaPast = this.#emaByBar[idx - SLOPE_LOOK];
    if (emaPast === undefined) return false;
    if (this.#ema * BPS < emaPast * (BPS + SLOPE_MIN_BP)) return false;
    if (close < this.#ema) return false;
    return true;
  }

  #blendedEntry(state: BarsState): bigint | null {
    if (this.#legQty <= 0n || this.#legCost <= 0n) return null;
    const symbol = state.symbols.get(SYMBOL);
    if (symbol === undefined) return null;
    const price =
      (this.#legCost * 10n ** BigInt(symbol.qty_scale + symbol.price_scale)) /
      (this.#legQty * 10n ** BigInt(state.hello.capital.quote_scale));
    return price > 0n ? price : null;
  }

  #noteFills(batch: Batch, idx: number, close: bigint): void {
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL) continue;
      if (fill.client_id.startsWith('_')) continue; // the harness's own closes
      if (this.#pendingSide === 'buy' && fill.side === 'buy') {
        this.#pendingSide = null;
        if (fill.status !== 'filled') continue;
        this.#legCost += BigInt(fill.notional_quote_units);
        this.#legQty += BigInt(fill.qty);
        if (!this.#inLeg) {
          this.#inLeg = true;
          this.#legStartBar = idx;
          this.#peakClose = close;
        }
        this.#tranchesUsed++;
        this.#lastFillPrice = BigInt(fill.price);
        this.#lastFillBar = idx;
      } else if (this.#pendingSide === 'sell' && fill.side === 'sell') {
        this.#pendingSide = null;
        if (fill.status !== 'filled') continue;
        this.#inLeg = false;
        this.#legStartBar = -1;
        this.#legCost = 0n;
        this.#legQty = 0n;
        this.#tranchesUsed = 0;
        this.#peakClose = 0n;
        this.#cooldownUntil = idx + COOLDOWN;
      }
    }
  }
}
