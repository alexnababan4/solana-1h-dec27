// Hourly Solana momentum bot for the bars-replay/v1 hello/batch/orders protocol.
// Strategy, chosen on the dev window and checked on sliding 72-bar windows:
// every 12 bars, rank the universe by trailing 12-bar return and hold the top
// four symbols whose return clears +1% (100 bps); everything else sits in cash.
// A symbol that falls out of the target is sold whole; buys wait one batch after
// sells so the proceeds are cash again. Each buy is split into two tranches.
// Deterministic: integer (bigint) comparisons only, no clock, no randomness.
import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 12; // bars of trailing return
const REBALANCE_EVERY = 12; // bars between decisions
const TOP_N = 4; // most symbols held
const MIN_RETURN_BPS = 100n; // a symbol must be up at least 1% over the lookback
const TRANCHES = 2; // orders per buy
const MAX_SLIPPAGE_BPS = 200; // refuse a fill that gaps more than 2% from the decision close

// Latest close of each symbol as of every batch seq (null before its first bar).
const closes = new Map<string, (bigint | null)[]>();
let nextDecision = LOOKBACK;
let pendingBuys: string[] | null = null;

function slots(state: BarsState): number {
  return Math.min(TOP_N, state.hello.caps.max_open_positions);
}

// Symbols clearing the return bar, best trailing return first (exact fractions).
function target(state: BarsState, seq: number): string[] {
  const ranked: { symbol: string; now: bigint; then: bigint }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const hist = closes.get(symbol);
    if (!hist) continue;
    const now = hist[seq];
    const then = hist[seq - LOOKBACK];
    if (now == null || then == null || then === 0n) continue;
    // now/then - 1 > MIN_RETURN_BPS/10000  <=>  now*10000 > then*(10000+MIN)
    if (now * BPS <= then * (BPS + MIN_RETURN_BPS)) continue;
    ranked.push({ symbol, now, then });
  }
  ranked.sort((a, b) => {
    const l = a.now * b.then;
    const r = b.now * a.then;
    if (l !== r) return l > r ? -1 : 1;
    // Exact tie: break by symbol name so the order never depends on input order.
    return a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0;
  });
  return ranked.slice(0, slots(state)).map((x) => x.symbol);
}

function buys(state: BarsState, symbols: readonly string[]): BuyInput[] {
  const { caps, fees } = state.hello;
  const room = slots(state) - state.positions.size;
  const coming = symbols
    .filter((s) => !state.positions.has(s) && state.close(s) !== null)
    .slice(0, Math.max(room, 0));
  if (coming.length === 0 || state.cash === 0n) return [];
  const even = state.cash / BigInt(coming.length);
  const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
  const slice = even < byWeight ? even : byWeight;
  const minNotional = BigInt(fees.min_notional_quote_units);
  if (slice < minNotional) return [];
  const orders: BuyInput[] = [];
  for (const symbol of coming) {
    // Split into tranches, each still above the minimum notional where possible.
    const parts = slice / BigInt(TRANCHES) >= minNotional ? TRANCHES : 1;
    const each = slice / BigInt(parts);
    for (let i = 0; i < parts; i++) {
      orders.push({ side: 'buy', symbol, notional_quote_units: each, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  return orders.slice(0, caps.max_orders_per_bar);
}

await runBars({
  onHello(state) {
    nextDecision = Math.max(LOOKBACK, state.warmupBars);
  },
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const hist = closes.get(symbol) ?? [];
      hist.push(state.close(symbol));
      closes.set(symbol, hist);
    }
    if (state.warmingUp) return [];
    if (pendingBuys !== null) {
      const orders = buys(state, pendingBuys);
      pendingBuys = null;
      return orders;
    }
    if (batch.seq < nextDecision) return [];
    nextDecision = batch.seq + REBALANCE_EVERY;
    const want = target(state, batch.seq);
    const sells: OrderInput[] = [...state.positions]
      .filter(([symbol]) => !want.includes(symbol))
      .map(([symbol, p]) => ({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }));
    if (sells.length === 0) return buys(state, want);
    pendingBuys = want;
    return sells;
  },
});
