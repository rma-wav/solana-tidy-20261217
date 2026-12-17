// Tidy Panda: median-gated relative strength with a cash brake for hourly
// Solana bars (agent-fun/bars-replay/v1).
//
// The prize bar is beating buy-and-hold over a 72-hour forward window, so
// the two costly errors are opposite: staying invested through a falling
// tape, and sitting in cash through a rising one. This bot is built to
// refuse the first without fully committing the second:
//
//   - History first. Closes are recorded from every batch, warm-up
//     included. The first rotation happens as soon as an 18-hour trailing
//     return can be measured: on the first tradable bar when warm-up bars
//     already supplied the history, otherwise after 18 tradable bars.
//     There is no blind opening probe; unconditional beta plus fees is
//     exactly what buy-and-hold already provides.
//   - Every 8 bars, rank the universe by trailing 18h return. The median
//     return is the breadth gate: unless it clears +0.5% (roughly
//     round-trip fees, slippage and pool impact, plus noise), every
//     target is zero and the bot sits in cash. A slower 8-bar rotation
//     (instead of 6) was chosen for robustness: in flipped-tape replay it
//     kept far more of a rising market, at a small cost on the dev
//     window, because it whipsaws out of winners less often.
//   - When the gate opens, hold the six strongest positive symbols. Six
//     names diversify single-name reversals better than four and, in
//     replay, captured a rising tape much closer to buy-and-hold while
//     costing almost nothing on the falling dev window.
//   - Ranking is risk-adjusted, not raw: return divided by realised
//     volatility over the same 18 hours. A symbol that gained 2% smoothly
//     outranks one that gained 2.5% by whipsawing, which keeps the basket
//     out of the names most likely to reverse before the next rotation.
//   - Cash brake: exposure ramps with breadth strength instead of
//     switching fully on at the gate. Just above the gate the basket is
//     about 80% invested; it reaches 100% only when the median 18h return
//     is at least +1.5%, so marginal breadth buys marginal size.
//   - Halfway between rotations (4 bars later) an exit-only check runs:
//     if the median 18h return has fallen to -0.5% or below, breadth has
//     genuinely broken and everything is sold instead of waiting for the
//     next rotation. The threshold is deliberately below zero: exiting on
//     any dip to zero whipsawed badly in flipped-tape replay, selling
//     pullbacks inside uptrends and paying fees to re-enter.
//   - Drawdown brake: if equity falls more than 8% below its peak,
//     target exposure is halved at the next rotation. This is insurance
//     for the 25% max-drawdown guardrail, not a timing signal; it did not
//     trigger in any dev or flipped replay window.
//   - A 3%-of-equity anti-churn band skips small adjustments to held
//     positions; fresh entries and full exits are never band-blocked.
//     Buys that need sell proceeds are remembered and finished on the
//     next bar.
//   - Guardrail insurance: if fewer than 8 trades have filled by tradable
//     bar 61, buy 1% of equity in each symbol; at bar 68, sell the
//     smallest positions if the count is still short.
//
// Deterministic throughout: fixed constants, symbol-name tie-breaks, no
// network, no randomness, no clock. Long only, no leverage, no shorts.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 18; // hours of trailing return behind every decision
const ROTATE_EVERY = 8; // bars between scheduled rotations
const EXIT_CHECK_AFTER = 4; // mid-cycle breadth check, bars after a rotation
const BASKET = 6; // strongest symbols held while the gate is open
const GATE = 0.005; // median 18h return must clear costs plus noise
const EXIT_GATE = -0.005; // median at or below this mid-cycle means exit all
const RAMP_BASE = 0.7; // exposure floor of the breadth ramp (before cap)
const RAMP_SLOPE = 20; // exposure += median return * slope, capped at 1
const DD_BRAKE = 0.08; // halve exposure beyond this drawdown from peak
const BAND = 0.03; // anti-churn band, as a fraction of equity
const BUY_SLIPPAGE_BPS = 1000; // refuse a buy that gaps more than 10%
const SELL_SLIPPAGE_BPS = 10000; // exits always go through
const MIN_TRADES = 8; // guardrail floor the top-ups protect

const closes = new Map<string, number[]>();
let tradableBars = 0; // batches seen after warm-up; current bar is this - 1
let firstRotationBar: number | null = null;
let filledTrades = 0;
let peakEquity = 0;
let guardrailToppedUp = false;
let guardrailFinished = false;
let pendingTargets: Map<string, number> | null = null;

function recordCloses(state: BarsState): void {
  for (const [symbol, bar] of state.latest) {
    // latest can carry a stale bar across a gap; only fresh bars count.
    if (bar.t !== state.t) continue;
    const history = closes.get(symbol) ?? [];
    history.push(Number(bar.c));
    if (history.length > LOOKBACK + 2) history.shift();
    closes.set(symbol, history);
  }
}

function trailingReturn(symbol: string): number | null {
  const history = closes.get(symbol);
  if (history === undefined || history.length <= LOOKBACK) return null;
  const past = history[history.length - 1 - LOOKBACK];
  const now = history[history.length - 1];
  if (!(past > 0) || !(now > 0)) return null;
  return now / past - 1;
}

// Return per unit of realised volatility over the lookback: the ranking
// score. Hourly log returns, population deviation, scaled to the window.
function riskAdjustedScore(symbol: string, ret: number): number {
  const history = closes.get(symbol);
  if (history === undefined || history.length <= LOOKBACK) return ret;
  const window = history.slice(history.length - 1 - LOOKBACK);
  const hourly: number[] = [];
  for (let i = 1; i < window.length; i++) {
    if (window[i - 1] > 0 && window[i] > 0) hourly.push(Math.log(window[i] / window[i - 1]));
  }
  if (hourly.length < 2) return ret;
  const mean = hourly.reduce((a, b) => a + b, 0) / hourly.length;
  const variance = hourly.reduce((a, b) => a + (b - mean) ** 2, 0) / hourly.length;
  const vol = Math.sqrt(variance) * Math.sqrt(LOOKBACK);
  return vol > 0 ? ret / vol : ret;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

interface Signal {
  medianReturn: number;
  scored: { symbol: string; ret: number; score: number }[];
}

function readSignal(state: BarsState): Signal | null {
  const scored: Signal['scored'] = [];
  for (const { symbol } of state.hello.symbols) {
    const ret = trailingReturn(symbol);
    if (ret !== null) scored.push({ symbol, ret, score: riskAdjustedScore(symbol, ret) });
  }
  // A median over one or two symbols is not breadth. Require at least half
  // the universe to have a full lookback before any decision is taken.
  if (scored.length * 2 < state.hello.symbols.length) return null;
  return { medianReturn: median(scored.map((s) => s.ret)), scored };
}

function rotationTargets(state: BarsState, signal: Signal): Map<string, number> {
  const targets = new Map<string, number>();
  for (const { symbol } of state.hello.symbols) targets.set(symbol, 0);
  if (signal.medianReturn <= GATE) return targets; // breadth too weak: cash
  const ranked = signal.scored
    .filter((s) => s.ret > 0)
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1))
    .slice(0, BASKET);
  if (ranked.length === 0) return targets;
  // Cash brake: exposure ramps from ~80% just above the gate to 100% at a
  // +1.5% median, so marginal breadth buys marginal size.
  let exposure = Math.min(1, RAMP_BASE + signal.medianReturn * RAMP_SLOPE);
  // Drawdown brake: deep below peak equity, halve size at this rotation.
  const equity = Number(state.equity);
  if (peakEquity > 0 && equity < peakEquity * (1 - DD_BRAKE)) exposure *= 0.5;
  const cap = state.hello.caps.max_weight_bps / 10000;
  const weight = Math.min(cap, exposure / ranked.length);
  for (const { symbol } of ranked) targets.set(symbol, weight);
  return targets;
}

// Turn target weights into orders. Sells first; buys are limited to cash on
// hand and any material shortfall is parked as a pending rotation so the
// next bar can spend the sell proceeds once they settle.
function ordersForTargets(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  if (!(equity > 0)) return orders;
  const currentValue = new Map<string, number>();
  for (const { symbol } of state.hello.symbols) {
    const qty = state.positions.get(symbol)?.qty ?? 0n;
    currentValue.set(symbol, Number(state.value(symbol, qty)));
  }
  for (const [symbol, target] of targets) {
    const held = state.positions.get(symbol);
    if (held === undefined || held.qty === 0n) continue;
    const value = currentValue.get(symbol) ?? 0;
    const targetValue = target * equity;
    if (value <= targetValue) continue;
    if (target > 0 && value - targetValue < BAND * equity) continue;
    let qty: bigint;
    if (target === 0) {
      qty = held.qty;
    } else {
      const fractionBps = BigInt(Math.floor(((value - targetValue) / value) * 10000));
      qty = (held.qty * fractionBps) / 10000n;
    }
    if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
  }
  let cashLeft = state.cash;
  let shortfall = 0;
  for (const [symbol, target] of targets) {
    if (target <= 0) continue;
    const value = currentValue.get(symbol) ?? 0;
    const desired = target * equity - value;
    // The band damps adjustments to a held position; a fresh entry is a
    // decision, not churn, so it is never band-blocked.
    if (value > 0 && desired < BAND * equity) continue;
    if (desired <= 0) continue;
    const room = state.weightRoom(symbol);
    let spend = BigInt(Math.floor(desired));
    if (spend > room) spend = room;
    if (spend > cashLeft) {
      shortfall += Number(spend - cashLeft);
      spend = cashLeft;
    }
    if (spend < minNotional) {
      if (desired > BAND * equity) shortfall += desired;
      continue;
    }
    orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: BUY_SLIPPAGE_BPS });
    cashLeft -= spend;
  }
  pendingTargets = shortfall > 0.01 * equity ? targets : null;
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

function guardrailBuys(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let cashLeft = state.cash;
  for (const { symbol } of state.hello.symbols) {
    if (state.close(symbol) === null) continue;
    let spend = BigInt(Math.floor(0.01 * equity));
    const room = state.weightRoom(symbol);
    if (spend > room) spend = room;
    if (spend > cashLeft) spend = cashLeft;
    if (spend < minNotional) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: BUY_SLIPPAGE_BPS });
    cashLeft -= spend;
  }
  return orders;
}

function guardrailSells(state: BarsState): OrderInput[] {
  const needed = MIN_TRADES - filledTrades;
  if (needed <= 0) return [];
  const held = [...state.positions.entries()]
    .filter(([, p]) => p.qty > 0n)
    .map(([symbol, p]) => ({ symbol, qty: p.qty, value: Number(state.value(symbol, p.qty)) }))
    .sort((a, b) => a.value - b.value || (a.symbol < b.symbol ? -1 : 1));
  return held
    .slice(0, needed)
    .map(({ symbol, qty }): OrderInput => ({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS }));
}

await runBars({
  onBatch(state, batch) {
    recordCloses(state);
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades += 1;
    if (state.warmingUp) return [];
    const equity = Number(state.equity);
    if (equity > peakEquity) peakEquity = equity;
    const bar = tradableBars;
    tradableBars += 1;

    const signal = readSignal(state);
    if (signal !== null && firstRotationBar === null) firstRotationBar = bar;

    if (signal !== null && firstRotationBar !== null) {
      const sinceFirst = bar - firstRotationBar;
      if (sinceFirst % ROTATE_EVERY === 0) {
        return ordersForTargets(state, rotationTargets(state, signal));
      }
      // Mid-cycle breadth break: exit everything, do not wait for rotation.
      // Only a genuinely broken tape (-0.5% median) triggers this; a dip to
      // zero inside an uptrend is a pullback, not a break.
      if (sinceFirst % ROTATE_EVERY === EXIT_CHECK_AFTER && signal.medianReturn <= EXIT_GATE) {
        pendingTargets = null; // a broken tape cancels any unfinished rotation
        const flat = new Map<string, number>();
        for (const { symbol } of state.hello.symbols) flat.set(symbol, 0);
        const orders = ordersForTargets(state, flat);
        if (orders.length > 0) return orders;
      }
    }
    if (pendingTargets !== null) {
      const targets = pendingTargets;
      pendingTargets = null;
      return ordersForTargets(state, targets);
    }
    if (bar === 61 && !guardrailToppedUp && filledTrades < MIN_TRADES) {
      guardrailToppedUp = true;
      return guardrailBuys(state);
    }
    if (bar === 68 && !guardrailFinished && filledTrades < MIN_TRADES) {
      guardrailFinished = true;
      const sells = guardrailSells(state);
      return sells.length > 0 ? sells : guardrailBuys(state);
    }
    return [];
  },
});
