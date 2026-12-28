// Hourly cross-sectional momentum, written from the strategy spec.
//
// Idea in one paragraph: once every twelve tradable bars, rank the whole
// universe by how far its close has travelled over the trailing twelve
// bars. Keep at most four names, and only those that gained more than one
// percent over that stretch; everything else sits in cash. Each kept name
// aims at roughly a quarter of equity. Entries are staged in two halves
// one bar apart, which also lets sale proceeds from names being dropped
// land before the second half of a rotation has to be paid for. All
// arithmetic on money and prices stays in bigint, and every order carries
// the same 200 bps slippage guard, so two runs over the same bars produce
// byte-identical replies.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 12; // bars in the momentum window, also the rebalance spacing
const KEEP_AT_MOST = 4; // names held after a rebalance
const MIN_GAIN_BPS = 100n; // a name must be up strictly more than +1% to qualify
const TARGET_BPS = 2400n; // per-name aim: 24% of equity, under the 25% weight cap
const GUARD_BPS = 200; // max_slippage_bps stamped on every order
const FULL_BPS = 10000n;

// Close of every symbol at every seq we have seen, so the lookback can ask
// for the exact bar twelve steps back instead of "twelve bars ago in
// whatever order they happened to arrive".
const closeAt = new Map<string, Map<number, bigint>>();

// Second half of an entry, scheduled for the bar after a rebalance. The
// per-name target is frozen at rebalance time; the amount actually bought
// is recomputed when the tranche comes due, from whatever position and
// cash exist then (first tranche filled, exits settled, prices moved).
let staged: { dueSeq: number; names: string[]; targetEach: bigint } | null = null;

function rememberCloses(state: BarsState, batch: Batch): void {
  // Record exactly the bars this batch carried. A symbol missing from the
  // batch simply has no close at this seq, and the lookback treats that
  // as "cannot rank it this time" rather than reusing a stale close.
  for (const bar of batch.bars) {
    let bySeq = closeAt.get(bar.symbol);
    if (bySeq === undefined) {
      bySeq = new Map();
      closeAt.set(bar.symbol, bySeq);
    }
    bySeq.set(state.seq, BigInt(bar.c));
  }
}

// Trailing twelve-bar gain in whole basis points, or null when either end
// of the window is missing. Bigint division truncates toward zero, which
// is fine for ranking and for the strict > +100 bps test.
function gainBps(symbol: string, seq: number): bigint | null {
  const bySeq = closeAt.get(symbol);
  const now = bySeq?.get(seq);
  const then = bySeq?.get(seq - LOOKBACK);
  if (now === undefined || then === undefined || then <= 0n) return null;
  return (now * FULL_BPS) / then - FULL_BPS;
}

// The qualifying names for this rebalance, strongest first. Equal gains
// fall back to alphabetical order so the choice never depends on map
// iteration order.
function pickWinners(state: BarsState): string[] {
  const scored: { symbol: string; gain: bigint }[] = [];
  for (const symbol of state.symbols.keys()) {
    const gain = gainBps(symbol, state.seq);
    if (gain !== null && gain > MIN_GAIN_BPS) scored.push({ symbol, gain });
  }
  scored.sort((a, b) =>
    a.gain === b.gain ? (a.symbol < b.symbol ? -1 : 1) : a.gain > b.gain ? -1 : 1,
  );
  return scored.slice(0, KEEP_AT_MOST).map((s) => s.symbol);
}

function heldValue(state: BarsState, symbol: string): bigint {
  const pos = state.positions.get(symbol);
  return pos === undefined ? 0n : state.value(symbol, pos.qty);
}

// Turn a list of wanted buys into orders that fit inside the cash on hand.
// When the wish list costs more than the cash (a rotation whose exits have
// not settled yet), every buy shrinks by the same proportion instead of
// the first names eating the whole balance. Buys that end up below the
// venue minimum notional are dropped; a staged tranche can still pick
// the name up on the next bar.
function fitBuysToCash(
  state: BarsState,
  wants: { symbol: string; amount: bigint }[],
): OrderInput[] {
  const floor = BigInt(state.hello.fees.min_notional_quote_units);
  const usable = wants.filter((w) => w.amount >= floor);
  const total = usable.reduce((sum, w) => sum + w.amount, 0n);
  if (total === 0n) return [];
  const orders: OrderInput[] = [];
  for (const want of usable) {
    let amount = want.amount;
    if (total > state.cash) amount = (want.amount * state.cash) / total;
    const room = state.weightRoom(want.symbol);
    if (amount > room) amount = room;
    if (amount < floor) continue;
    orders.push({
      side: 'buy',
      symbol: want.symbol,
      notional_quote_units: amount,
      max_slippage_bps: GUARD_BPS,
    });
  }
  return orders;
}

// Exits and trims for a rebalance: drop held names that did not make the
// cut, and shave kept names that have drifted more than a tenth above
// their target back down toward it. Small drifts are left alone so fees
// do not eat the edge.
function exitOrders(state: BarsState, keep: Set<string>, targetEach: bigint): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [symbol, pos] of state.positions) {
    if (pos.qty <= 0n) continue;
    if (!keep.has(symbol)) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: GUARD_BPS });
      continue;
    }
    const value = heldValue(state, symbol);
    if (value > (targetEach * 11n) / 10n && value > 0n) {
      const excessQty = (pos.qty * (value - targetEach)) / value;
      if (excessQty > 0n) {
        orders.push({ side: 'sell', symbol, qty: excessQty, max_slippage_bps: GUARD_BPS });
      }
    }
  }
  return orders;
}

// How much more of a kept name we would buy to reach the target, ignoring
// trivial top-ups (under a twentieth of the target) on names already held.
function shortfall(state: BarsState, symbol: string, targetEach: bigint): bigint {
  const value = heldValue(state, symbol);
  const need = targetEach - value;
  if (need <= 0n) return 0n;
  if (value > 0n && need < targetEach / 20n) return 0n;
  return need;
}

await runBars({
  onBatch(state, batch) {
    rememberCloses(state, batch);
    if (state.warmingUp) return [];

    // A staged second tranche comes due exactly one bar after its
    // rebalance. Recompute each name's shortfall against the frozen
    // target, spend what cash allows, and forget the plan either way:
    // chasing an entry for several bars would quietly change the
    // strategy into something else.
    if (staged !== null && state.seq >= staged.dueSeq) {
      const plan = staged;
      staged = null;
      const wants = plan.names.map((symbol) => ({
        symbol,
        amount: shortfall(state, symbol, plan.targetEach),
      }));
      return fitBuysToCash(state, wants);
    }

    // Rebalance only on every twelfth tradable bar; hold (or sit in
    // cash) in between. Counting from the first tradable bar means a
    // warm-up, when present, supplies the lookback history and the
    // first scored bar can already trade.
    const tradableIndex = state.seq - state.warmupBars;
    if (tradableIndex % LOOKBACK !== 0) return [];

    const winners = pickWinners(state);
    const keep = new Set(winners);
    const targetEach = (state.equity * TARGET_BPS) / FULL_BPS;

    const orders = exitOrders(state, keep, targetEach);

    // First tranche: half of each shortfall, squeezed into current cash.
    // The other half is staged for the next bar, when exit proceeds have
    // settled and the true remaining shortfall is known.
    const firstWants = winners.map((symbol) => ({
      symbol,
      amount: shortfall(state, symbol, targetEach) / 2n,
    }));
    orders.push(...fitBuysToCash(state, firstWants));

    if (winners.some((symbol) => shortfall(state, symbol, targetEach) > 0n)) {
      staged = { dueSeq: state.seq + 1, names: winners, targetEach };
    }

    return orders;
  },
});
