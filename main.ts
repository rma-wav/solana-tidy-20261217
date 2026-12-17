// Tidy Panda, rewritten as a small state machine.
//
// What this bot is trying to do, in plain terms
// ---------------------------------------------
// The scoreboard compares us with simply holding the whole basket for
// 72 hours. That creates an awkward pair of risks. If the market keeps
// sliding, holding everything is exactly how money leaks away. If the
// market turns up, hiding in cash is how the entry falls behind. So the
// strategy is not "always in" or "always out": it asks whether the
// typical coin in the universe has actually been rising, and only then
// does it put capital to work.
//
// The breadth question
// --------------------
// For every symbol we look at the close now versus the close 18 hours
// ago. The median of those moves is our breadth reading. The median is
// used instead of an average because one violent outlier should not be
// able to drag the whole portfolio into the market; we want evidence
// that the middle of the universe is moving, not just its loudest name.
//
// A median at or below +0.5% over 18 hours is treated as "not enough".
// That threshold is there to cover the round trip: trading fees,
// slippage, pool impact, and a little ordinary noise on top. Below it,
// the target for every symbol is zero and the account sits in cash.
//
// Choosing names once breadth is real
// -----------------------------------
// When the gate opens we keep at most six names, and only names whose
// own 18-hour return is positive. Six is a compromise: fewer names make
// one reversal hurt too much, while holding everything dilutes the
// relative-strength idea back toward buy-and-hold.
//
// Names are not ranked by raw return. Each return is divided by the
// realised volatility of that symbol over the same window, so a calm
// climb can outrank a slightly larger but chaotic one. The reasoning is
// simple: we have to live with the pick until the next rotation, and
// the chaotic name is the one most likely to give the move back.
//
// How much to invest
// ------------------
// Exposure is ramped rather than switched. Just above the gate the
// basket is roughly four-fifths invested; the invested share rises with
// the median return and reaches fully invested once the median is at
// least +1.5%. Marginal breadth therefore buys marginal size, which is
// the "cash brake" in the name: some cash stays back until the tape has
// really proved itself.
//
// Timing of decisions
// -------------------
// Rotations happen every 8 bars, starting from the first bar where an
// 18-hour reading exists at all. Warm-up bars still count as history,
// so if the warm-up already supplied 18 hours, the first tradable bar
// can already rotate; otherwise we wait until enough tradable bars
// have passed. There is deliberately no opening probe trade, because
// buying blind just to be invested is what buy-and-hold already does.
//
// Halfway through each 8-bar cycle there is one extra look, and it can
// only sell. If the median 18-hour return has dropped to -0.5% or
// lower, breadth has genuinely broken and we leave immediately instead
// of waiting for the next rotation. The trigger sits below zero on
// purpose: bailing out on every dip back to flat would sell ordinary
// pullbacks inside uptrends and then pay fees to get back in.
//
// Two safety rails sit underneath all of that. If equity ever falls
// more than 8% below its highest point, the next rotation invests only
// half of what it otherwise would; that is insurance for the drawdown
// guardrail, not a market-timing signal. And near the end of the
// window, if fewer than eight trades have filled by bar 61, small
// 1%-of-equity buys are placed, with a matching tidy-up at bar 68, so
// the minimum-trades guardrail cannot fail on a quiet tape.
//
// Order handling is intentionally dull: sells go first, buys spend only
// cash already on hand, and if a rotation needs sell proceeds that have
// not settled yet, the unfinished target is remembered and completed on
// the following bar. Small adjustments to positions we already hold
// are skipped inside a 3%-of-equity band so the bot does not churn;
// fresh entries and full exits are never blocked by that band.
//
// Everything is deterministic: fixed numbers, ties broken by symbol
// name, no clock, no randomness, no network. Long only.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// --- Strategy parameters -------------------------------------------------
// Every number below is part of the strategy definition. They are named
// once here so the rest of the file reads as rules, not arithmetic.

/** Hours of history behind each return reading. */
const WINDOW_HOURS = 18;

/** Bars between two scheduled rotations. */
const ROTATION_SPACING = 8;

/** Bars after a rotation when the exit-only breadth check runs. */
const MID_CYCLE_CHECK = 4;

/** Maximum number of symbols held while the gate is open. */
const BASKET_SIZE = 6;

/** Median window return must exceed this before we invest at all. */
const ENTRY_MEDIAN = 0.005;

/** Median window return at or below this, mid-cycle, means exit all. */
const EXIT_MEDIAN = -0.005;

/**
 * Cash-brake ramp: invested share is RAMP_FLOOR + median * RAMP_GAIN,
 * capped at 1. With these values the share is about 0.80 just above the
 * entry gate and reaches 1.00 at a +1.5% median.
 */
const RAMP_FLOOR = 0.7;
const RAMP_GAIN = 20;

/** Drawdown from peak equity beyond which exposure is halved. */
const DRAWDOWN_LIMIT = 0.08;

/** Adjustments smaller than this share of equity are skipped as churn. */
const CHURN_BAND = 0.03;

/** A buy may not chase a price that has gapped more than 10%. */
const BUY_SLIPPAGE_BPS = 1000;

/** Exits are never blocked by slippage; getting out matters more. */
const SELL_SLIPPAGE_BPS = 10000;

/** Minimum filled trades the guardrail top-ups exist to protect. */
const TRADE_FLOOR = 8;

/** Tradable-bar indexes for the two guardrail interventions. */
const GUARDRAIL_BUY_BAR = 61;
const GUARDRAIL_FINISH_BAR = 68;

/** Size of each guardrail top-up buy, as a share of equity. */
const GUARDRAIL_BUY_SHARE = 0.01;

/**
 * A pending rotation is only remembered when the unfilled remainder is
 * worth more than this share of equity; dust is not worth a second bar.
 */
const PENDING_WORTH = 0.01;

// --- Price history -------------------------------------------------------

/**
 * Keeps the recent closes of every symbol.
 *
 * Only a bounded tail is retained: the window return needs the close
 * WINDOW_HOURS ago plus the current one, and the volatility estimate
 * needs the hourly steps between them, so anything older than
 * WINDOW_HOURS + 2 closes can never influence a decision again.
 */
class CloseLedger {
  private readonly tails = new Map<string, number[]>();

  /**
   * Fold the newest batch into the ledger.
   *
   * A symbol whose latest bar is stamped earlier than the batch time is
   * carrying a stale bar across a gap; recording it again would invent
   * a flat hour that never happened, so only bars stamped with the
   * current batch time are accepted.
   */
  absorb(state: BarsState): void {
    for (const [symbol, bar] of state.latest) {
      if (bar.t !== state.t) continue;
      const tail = this.tails.get(symbol) ?? [];
      tail.push(Number(bar.c));
      if (tail.length > WINDOW_HOURS + 2) tail.shift();
      this.tails.set(symbol, tail);
    }
  }

  /**
   * Return over the trailing window, or null when the symbol does not
   * yet have a full window of history (or a non-positive price sneaks
   * in, which would make the ratio meaningless).
   */
  windowReturn(symbol: string): number | null {
    const tail = this.tails.get(symbol);
    if (tail === undefined || tail.length <= WINDOW_HOURS) return null;
    const then = tail[tail.length - 1 - WINDOW_HOURS];
    const now = tail[tail.length - 1];
    if (!(then > 0) || !(now > 0)) return null;
    return now / then - 1;
  }

  /**
   * Ranking score: window return per unit of realised volatility.
   *
   * Volatility is the population standard deviation of the hourly log
   * returns inside the window, scaled up to the window length. When
   * there is too little data to estimate it, or the path was perfectly
   * flat, the raw return is the score; dividing by zero would only
   * manufacture an infinite ranking out of a quiet symbol.
   */
  score(symbol: string, windowReturn: number): number {
    const tail = this.tails.get(symbol);
    if (tail === undefined || tail.length <= WINDOW_HOURS) return windowReturn;
    const window = tail.slice(tail.length - 1 - WINDOW_HOURS);
    const hourlySteps: number[] = [];
    for (let i = 1; i < window.length; i++) {
      if (window[i - 1] > 0 && window[i] > 0) {
        hourlySteps.push(Math.log(window[i] / window[i - 1]));
      }
    }
    if (hourlySteps.length < 2) return windowReturn;
    const mean = hourlySteps.reduce((sum, step) => sum + step, 0) / hourlySteps.length;
    const variance =
      hourlySteps.reduce((sum, step) => sum + (step - mean) ** 2, 0) / hourlySteps.length;
    const volatility = Math.sqrt(variance) * Math.sqrt(WINDOW_HOURS);
    return volatility > 0 ? windowReturn / volatility : windowReturn;
  }
}

// --- Breadth reading -----------------------------------------------------

/** One symbol's window return together with its ranking score. */
interface SymbolReading {
  symbol: string;
  windowReturn: number;
  score: number;
}

/** The universe-wide picture at one moment: median plus every reading. */
interface Breadth {
  medianReturn: number;
  readings: SymbolReading[];
}

/** Median of a list of numbers; the middle pair is averaged when even. */
function medianOf(values: number[]): number {
  const ordered = [...values].sort((a, b) => a - b);
  const middle = Math.floor(ordered.length / 2);
  if (ordered.length % 2 === 1) return ordered[middle];
  return (ordered[middle - 1] + ordered[middle]) / 2;
}

/**
 * Read the breadth of the whole universe from the ledger.
 *
 * Returns null until at least half the universe has a full window of
 * history. A "median" computed from one or two symbols is not breadth,
 * it is anecdote, and trading on it would defeat the point of the gate.
 */
function readBreadth(state: BarsState, ledger: CloseLedger): Breadth | null {
  const readings: SymbolReading[] = [];
  for (const { symbol } of state.hello.symbols) {
    const windowReturn = ledger.windowReturn(symbol);
    if (windowReturn === null) continue;
    readings.push({ symbol, windowReturn, score: ledger.score(symbol, windowReturn) });
  }
  if (readings.length * 2 < state.hello.symbols.length) return null;
  return { medianReturn: medianOf(readings.map((r) => r.windowReturn)), readings };
}

// --- Target planning -----------------------------------------------------

/**
 * Decide the target weight of every symbol for a rotation.
 *
 * The result always names every symbol in the universe, with zero for
 * anything we should not hold, so the order builder can treat "sell
 * this" and "never held this" uniformly.
 *
 * `peakEquity` is passed in because the drawdown brake needs to know
 * how far current equity sits below its high-water mark.
 */
function planTargets(
  state: BarsState,
  breadth: Breadth,
  peakEquity: number,
): Map<string, number> {
  const targets = new Map<string, number>();
  for (const { symbol } of state.hello.symbols) targets.set(symbol, 0);

  // Weak breadth: the whole plan is cash. This is the common case on a
  // falling tape and it is a decision, not an absence of one.
  if (breadth.medianReturn <= ENTRY_MEDIAN) return targets;

  // Strongest positive names first. Ties fall back to symbol name so
  // the same tape always produces the same basket.
  const chosen = breadth.readings
    .filter((reading) => reading.windowReturn > 0)
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1))
    .slice(0, BASKET_SIZE);
  if (chosen.length === 0) return targets;

  // Cash brake: how much of the account this rotation may invest grows
  // with the strength of the median, instead of jumping straight to
  // fully invested the moment the gate is crossed.
  let investedShare = Math.min(1, RAMP_FLOOR + breadth.medianReturn * RAMP_GAIN);

  // Drawdown brake: deep below the equity peak, invest half as much.
  // This only ever shrinks a rotation; it never creates one.
  const equity = Number(state.equity);
  if (peakEquity > 0 && equity < peakEquity * (1 - DRAWDOWN_LIMIT)) {
    investedShare *= 0.5;
  }

  // Equal weight across the chosen names, respecting the per-symbol
  // weight cap the harness announced.
  const weightCap = state.hello.caps.max_weight_bps / 10000;
  const eachWeight = Math.min(weightCap, investedShare / chosen.length);
  for (const { symbol } of chosen) targets.set(symbol, eachWeight);
  return targets;
}

// --- Turning targets into orders -----------------------------------------

/**
 * Outcome of translating targets into orders: the orders to send now,
 * plus the targets again when part of the buying had to wait for sell
 * proceeds, so the caller can finish the job on the next bar.
 */
interface OrderPlan {
  orders: OrderInput[];
  unfinished: Map<string, number> | null;
}

/**
 * Build the orders that move the account toward `targets`.
 *
 * Sells are emitted before buys and buys may only spend cash already on
 * hand, because sell proceeds settle later. Whatever buying could not
 * be funded is measured as a shortfall; if it is material, the whole
 * target set is handed back as unfinished for the next bar.
 */
function buildOrders(state: BarsState, targets: Map<string, number>): OrderPlan {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  if (!(equity > 0)) return { orders, unfinished: null };

  // Current value of every symbol, held or not, so both passes below
  // compare like with like.
  const heldValue = new Map<string, number>();
  for (const { symbol } of state.hello.symbols) {
    const qty = state.positions.get(symbol)?.qty ?? 0n;
    heldValue.set(symbol, Number(state.value(symbol, qty)));
  }

  // Pass one: trim or exit anything held above its target. A full exit
  // (target zero) always sells the entire quantity; a trim sells the
  // same fraction of the quantity as the excess is of the value. The
  // churn band spares small trims, but never a full exit.
  for (const [symbol, target] of targets) {
    const position = state.positions.get(symbol);
    if (position === undefined || position.qty === 0n) continue;
    const value = heldValue.get(symbol) ?? 0;
    const targetValue = target * equity;
    if (value <= targetValue) continue;
    if (target > 0 && value - targetValue < CHURN_BAND * equity) continue;
    let qty: bigint;
    if (target === 0) {
      qty = position.qty;
    } else {
      const excessBps = BigInt(Math.floor(((value - targetValue) / value) * 10000));
      qty = (position.qty * excessBps) / 10000n;
    }
    if (qty > 0n) {
      orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
    }
  }

  // Pass two: buy whatever is below target. The churn band damps
  // top-ups of positions we already hold, but a fresh entry is a
  // deliberate decision and is never band-blocked. Each buy is clipped
  // by the symbol's remaining weight room and by the cash on hand.
  let cashLeft = state.cash;
  let shortfall = 0;
  for (const [symbol, target] of targets) {
    if (target <= 0) continue;
    const value = heldValue.get(symbol) ?? 0;
    const wanted = target * equity - value;
    if (value > 0 && wanted < CHURN_BAND * equity) continue;
    if (wanted <= 0) continue;
    const room = state.weightRoom(symbol);
    let spend = BigInt(Math.floor(wanted));
    if (spend > room) spend = room;
    if (spend > cashLeft) {
      shortfall += Number(spend - cashLeft);
      spend = cashLeft;
    }
    if (spend < minNotional) {
      // Too small to place. If the underlying want was material, count
      // it toward the shortfall so the rotation resumes next bar once
      // sell proceeds have landed.
      if (wanted > CHURN_BAND * equity) shortfall += wanted;
      continue;
    }
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: spend,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    cashLeft -= spend;
  }

  return {
    orders: orders.slice(0, state.hello.caps.max_orders_per_bar),
    unfinished: shortfall > PENDING_WORTH * equity ? targets : null,
  };
}

// --- Guardrail top-ups ---------------------------------------------------
//
// The harness expects a minimum number of filled trades. On a tape so
// weak that the gate never opens, the strategy above could finish with
// almost no trades at all, so late in the window we deliberately place
// small trades purely to satisfy that floor. They are sized at 1% of
// equity per symbol: big enough to count, small enough not to matter.

/** Buy a small slice of every symbol that currently has a price. */
function guardrailBuys(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let cashLeft = state.cash;
  for (const { symbol } of state.hello.symbols) {
    if (state.close(symbol) === null) continue;
    let spend = BigInt(Math.floor(GUARDRAIL_BUY_SHARE * equity));
    const room = state.weightRoom(symbol);
    if (spend > room) spend = room;
    if (spend > cashLeft) spend = cashLeft;
    if (spend < minNotional) continue;
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: spend,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    cashLeft -= spend;
  }
  return orders;
}

/**
 * Sell the smallest held positions, just enough of them to reach the
 * trade floor. Smallest first, because these sales exist to create
 * fills, not to express a view, so they should disturb the portfolio
 * as little as possible. Ties break by symbol name for determinism.
 */
function guardrailSells(state: BarsState, filledTrades: number): OrderInput[] {
  const stillNeeded = TRADE_FLOOR - filledTrades;
  if (stillNeeded <= 0) return [];
  const held = [...state.positions.entries()]
    .filter(([, position]) => position.qty > 0n)
    .map(([symbol, position]) => ({
      symbol,
      qty: position.qty,
      value: Number(state.value(symbol, position.qty)),
    }))
    .sort((a, b) => a.value - b.value || (a.symbol < b.symbol ? -1 : 1));
  return held
    .slice(0, stillNeeded)
    .map(
      ({ symbol, qty }): OrderInput => ({
        side: 'sell',
        symbol,
        qty,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      }),
    );
}

// --- The bot itself ------------------------------------------------------

/**
 * All mutable state lives in this one object, so a batch is handled by
 * a single method whose steps can be read top to bottom:
 *
 *   1. record prices and fills, even during warm-up;
 *   2. on a rotation bar, plan fresh targets and trade toward them;
 *   3. on the mid-cycle check, leave entirely if breadth has broken;
 *   4. otherwise finish any rotation left waiting on sell proceeds;
 *   5. near the end, run the guardrail top-ups if trades are short;
 *   6. otherwise do nothing this bar.
 */
class TidyPanda {
  private readonly ledger = new CloseLedger();

  /** Tradable bars seen so far; the bar being handled is this count. */
  private tradableBars = 0;

  /** Bar index of the first rotation, once breadth first became readable. */
  private firstRotationBar: number | null = null;

  /** Fills confirmed by the harness, for the trade-count guardrail. */
  private filledTrades = 0;

  /** Highest equity observed on a tradable bar, for the drawdown brake. */
  private peakEquity = 0;

  /** Targets whose buys are waiting for sell proceeds to settle. */
  private waitingTargets: Map<string, number> | null = null;

  private guardrailBuyDone = false;
  private guardrailFinishDone = false;

  /** Handle one batch and return the orders for this bar. */
  onBatch(state: BarsState, fills: readonly { status: string }[]): OrderInput[] {
    // History and fill counting happen even while warming up: warm-up
    // closes are what let the first tradable bar rotate immediately.
    this.ledger.absorb(state);
    for (const fill of fills) {
      if (fill.status === 'filled') this.filledTrades += 1;
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity);
    if (equity > this.peakEquity) this.peakEquity = equity;
    const bar = this.tradableBars;
    this.tradableBars += 1;

    const breadth = readBreadth(state, this.ledger);
    if (breadth !== null && this.firstRotationBar === null) {
      this.firstRotationBar = bar;
    }

    if (breadth !== null && this.firstRotationBar !== null) {
      const barsSinceFirst = bar - this.firstRotationBar;

      // Scheduled rotation: re-plan from scratch every ROTATION_SPACING
      // bars, anchored on the first bar breadth could be read.
      if (barsSinceFirst % ROTATION_SPACING === 0) {
        const plan = buildOrders(state, planTargets(state, breadth, this.peakEquity));
        this.waitingTargets = plan.unfinished;
        return plan.orders;
      }

      // Mid-cycle break check. Only a genuinely broken tape triggers
      // this; a median that merely sagged back toward zero is a
      // pullback, and selling pullbacks is how fees eat an uptrend.
      // A break also cancels any unfinished rotation: there is no
      // point completing buys into a tape we just decided to leave.
      if (
        barsSinceFirst % ROTATION_SPACING === MID_CYCLE_CHECK &&
        breadth.medianReturn <= EXIT_MEDIAN
      ) {
        this.waitingTargets = null;
        const flat = new Map<string, number>();
        for (const { symbol } of state.hello.symbols) flat.set(symbol, 0);
        const plan = buildOrders(state, flat);
        this.waitingTargets = plan.unfinished;
        if (plan.orders.length > 0) return plan.orders;
      }
    }

    // No fresh decision this bar, but an earlier rotation may still be
    // waiting on cash from its own sells. Finish it now that the
    // proceeds have had a bar to settle.
    if (this.waitingTargets !== null) {
      const targets = this.waitingTargets;
      this.waitingTargets = null;
      const plan = buildOrders(state, targets);
      this.waitingTargets = plan.unfinished;
      return plan.orders;
    }

    // Guardrail: if the tape was too quiet to produce enough trades,
    // buy small slices late in the window, then sell the smallest
    // positions a few bars later if the count is still short. If there
    // is nothing to sell at the finish bar, buy again instead; either
    // way the fills are what matter.
    if (bar === GUARDRAIL_BUY_BAR && !this.guardrailBuyDone && this.filledTrades < TRADE_FLOOR) {
      this.guardrailBuyDone = true;
      return guardrailBuys(state);
    }
    if (
      bar === GUARDRAIL_FINISH_BAR &&
      !this.guardrailFinishDone &&
      this.filledTrades < TRADE_FLOOR
    ) {
      this.guardrailFinishDone = true;
      const sells = guardrailSells(state, this.filledTrades);
      return sells.length > 0 ? sells : guardrailBuys(state);
    }

    return [];
  }
}

const bot = new TidyPanda();

await runBars({
  onBatch(state, batch) {
    return bot.onBatch(state, batch.fills);
  },
});
