// Replay Sprint paper bot for the pump.fun replay (agent-fun/replay/v2).
//
// Strategy in one paragraph: follow confirmed demand, never chase a launch.
// The bot watches every curve in the batch stream and keeps, per mint, a
// running tally of trade count, buy-side versus sell-side quote flow and a
// sparse price history sampled from the virtual reserves. A coin becomes a
// buy candidate only once it has real activity, buyers are clearly winning
// the flow, and its price is already rising over a short lookback — momentum
// with receipts, not a first-touch snipe. Positions are small (bounded by
// the harness size cap and by a fixed share of free cash), at most five are
// open at once, and every position is closed by rule: take profit, stop
// loss, a trailing stop once it has run, or a maximum holding time. Exits
// free the slot for the next candidate, which is also how the bot reaches
// breadth: it prefers coins it has never traded, so round trips spread over
// many mints instead of concentrating in a few. A portfolio drawdown brake
// stops new entries after a deep slide while exits keep running.
//
// Everything is a pure function of the hello and the batches: no clock, no
// environment, no randomness, so the two grading executions agree exactly.

import { LAMPORTS_PER_SOL, runBot, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

// ---- tunables (lamports are bigint, ratios are plain numbers) ----

/** Smallest buy we will send: above the 0.01 SOL round-trip guardrail, with margin. */
const MIN_BUY_LAMPORTS = 12_000_000n;
/** Target stake before the size cap and the cash share are applied. */
const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 20n; // 0.05 SOL
/** Never commit more than this share of free cash to one new position. */
const MAX_CASH_SHARE = 0.1;
/** A candidate's real SOL reserve must be at least this deep (keeps the 1% size cap usable). */
const MIN_REAL_RESERVE = (LAMPORTS_PER_SOL * 3n) / 2n; // 1.5 SOL
/** Activity a coin must show before it can be bought at all. */
const MIN_TRADES = 12;
/** Slots a coin must have existed before it can be bought (no launch sniping). */
const MIN_AGE_SLOTS = 60;
/** Buy-side share of recent quote flow a candidate needs. */
const MIN_BUY_SHARE = 0.62;
/** Price must be at least this much above its lookback sample. */
const MIN_MOMENTUM = 0.03;
/** Lookback, in slots, for the momentum comparison. */
const LOOKBACK_SLOTS = 50;
/** Relaxed flow bar for the breadth fallback (see below). */
const FALLBACK_MIN_BUY_SHARE = 0.55;
const FALLBACK_MIN_TRADES = 25;
/** Aim to have round-tripped at least this many distinct coins; the fallback serves this. */
const BREADTH_TARGET = 24;
/** Exit rules, as ratios of current mark value to position cost. */
const TAKE_PROFIT = 1.35;
const STOP_LOSS = 0.82;
const TRAIL_ARM = 1.2;
const TRAIL_DROP = 0.82;
/** Longest a position may sit, in slots, before it is closed whatever it shows. */
const MAX_HOLD_SLOTS = 12_000;
/** Slots before an exited coin may be bought again. */
const REENTRY_COOLDOWN_SLOTS = 2_000;
/** Portfolio drawdown from its peak that halts new entries. */
const DRAWDOWN_HALT = 0.35;
const BUY_SLIPPAGE_BPS = 1_200;
const SELL_SLIPPAGE_BPS = 2_500;

interface PriceSample {
  slot: number;
  price: number;
}

interface MintStats {
  firstSlot: number;
  trades: number;
  buyQuote: number;
  sellQuote: number;
  samples: PriceSample[];
}

interface OpenInfo {
  /** Slot the buy was decided on (the fill lands a couple of slots later). */
  sinceSlot: number;
  /** Best value/cost ratio seen while held; drives the trailing stop. */
  peakRatio: number;
}

const stats = new Map<string, MintStats>();
const openInfo = new Map<string, OpenInfo>();
const exitedAt = new Map<string, number>();
const everBought = new Set<string>();
let peakEquity = 0;

/** Spot price of a curve from its virtual reserves (quote lamports per token unit). */
function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

/** What selling `tokens` into the curve would return, before fees, by the constant-product rule. */
function sellQuoteLamports(virtualQuote: bigint, virtualToken: bigint, tokens: bigint): number {
  if (tokens <= 0n || virtualQuote <= 0n || virtualToken <= 0n) return 0;
  const t = Number(tokens);
  return (Number(virtualQuote) * t) / (Number(virtualToken) + t);
}

function statsFor(mint: string, slot: number): MintStats {
  let s = stats.get(mint);
  if (s === undefined) {
    s = { firstSlot: slot, trades: 0, buyQuote: 0, sellQuote: 0, samples: [] };
    stats.set(mint, s);
  }
  return s;
}

/** Fold this batch's events into the per-mint statistics before any decision is made. */
function observeBatch(state: BotState, events: readonly { event: string; mint: string; slot: number }[]): void {
  for (const e of events) {
    if (e.event === 'CreateEvent') {
      statsFor(e.mint, e.slot);
    }
  }
  // Trade detail (amounts, direction) is read off the full event records by the caller loop below.
  void state;
}

/** The price sample at or just before `slot`, or null when the history does not reach back that far. */
function sampleAtOrBefore(s: MintStats, slot: number): PriceSample | null {
  let best: PriceSample | null = null;
  for (const sample of s.samples) {
    if (sample.slot > slot) break;
    best = sample;
  }
  return best;
}

await runBot({
  onBatch(state, batch) {
    const { caps } = state.hello;
    const orders: OrderInput[] = [];
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();

    // -- observe: update flow tallies and price samples from this batch's events --
    observeBatch(state, batch.events);
    for (const e of batch.events) {
      if (e.event === 'TradeEvent') {
        const s = statsFor(e.mint, e.slot);
        s.trades += 1;
        const quote = Number(e.quote_amount);
        if (e.is_buy) s.buyQuote += quote;
        else s.sellQuote += quote;
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        const last = s.samples[s.samples.length - 1];
        if (price > 0 && (last === undefined || e.slot - last.slot >= 10)) {
          s.samples.push({ slot: e.slot, price });
          if (s.samples.length > 64) s.samples.shift();
        }
      } else if (e.event === 'CreateEvent') {
        const s = statsFor(e.mint, e.slot);
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (price > 0 && s.samples.length === 0) s.samples.push({ slot: e.slot, price });
      }
    }

    // Mints with an order already in flight: no second order on the same coin this round.
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // -- exits: every held position is judged against its cost at the latest reserves --
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (openInfo.get(mint) === undefined) {
        openInfo.set(mint, { sinceSlot: state.slot, peakRatio: 1 });
      }
      if (curve === undefined || pendingMints.has(mint)) continue;
      const info = openInfo.get(mint) as OpenInfo;
      const value = sellQuoteLamports(curve.virtual_quote_reserves, curve.virtual_token_reserves, holding.token_amount);
      const ratio = holding.cost_lamports > 0n ? value / Number(holding.cost_lamports) : 0;
      if (ratio > info.peakRatio) info.peakRatio = ratio;
      const heldSlots = state.slot - info.sinceSlot;
      const exit =
        ratio >= TAKE_PROFIT ||
        ratio <= STOP_LOSS ||
        (info.peakRatio >= TRAIL_ARM && ratio <= info.peakRatio * TRAIL_DROP) ||
        heldSlots >= MAX_HOLD_SLOTS ||
        curve.complete;
      if (exit && orders.length < caps.max_orders_per_batch) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        pendingMints.add(mint);
        exitedAt.set(mint, state.slot);
        openInfo.delete(mint);
      }
    }
    // Forget bookkeeping for positions the harness closed on its own (completion / flatten).
    for (const mint of [...openInfo.keys()]) {
      if (!state.positions.has(mint)) openInfo.delete(mint);
    }

    // -- drawdown brake: mark the whole book, remember the peak, stop buying after a deep slide --
    let equity = Number(state.cash);
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve !== undefined) {
        equity += sellQuoteLamports(curve.virtual_quote_reserves, curve.virtual_token_reserves, holding.token_amount);
      }
    }
    if (equity > peakEquity) peakEquity = equity;
    const inDrawdownHalt = peakEquity > 0 && equity < peakEquity * (1 - DRAWDOWN_HALT);

    // -- entries: rank candidates by momentum confirmed by buyer flow --
    let openSlots = caps.max_open_positions - state.committedPositionCount();
    if (!inDrawdownHalt && openSlots > 0) {
      interface Candidate {
        mint: string;
        score: number;
        fresh: boolean;
      }
      const strict: Candidate[] = [];
      const fallback: Candidate[] = [];
      for (const [mint, s] of stats) {
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (state.slot - s.firstSlot < MIN_AGE_SLOTS) continue;
        const cooled = exitedAt.get(mint);
        if (cooled !== undefined && state.slot - cooled < REENTRY_COOLDOWN_SLOTS) continue;
        if (curve.real_quote_reserves < MIN_REAL_RESERVE) continue;
        const flow = s.buyQuote + s.sellQuote;
        if (flow <= 0) continue;
        const buyShare = s.buyQuote / flow;
        const now = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const then = sampleAtOrBefore(s, state.slot - LOOKBACK_SLOTS);
        if (now <= 0 || then === null || then.price <= 0) continue;
        const momentum = now / then.price - 1;
        const fresh = !everBought.has(mint);
        if (s.trades >= MIN_TRADES && buyShare >= MIN_BUY_SHARE && momentum >= MIN_MOMENTUM) {
          strict.push({ mint, score: momentum * buyShare * (fresh ? 1.5 : 1), fresh });
        } else if (
          everBought.size < BREADTH_TARGET &&
          s.trades >= FALLBACK_MIN_TRADES &&
          buyShare >= FALLBACK_MIN_BUY_SHARE &&
          momentum >= 0
        ) {
          fallback.push({ mint, score: momentum + buyShare * 0.01, fresh });
        }
      }
      const byScore = (a: Candidate, b: Candidate) => b.score - a.score || (a.mint < b.mint ? -1 : 1);
      strict.sort(byScore);
      fallback.sort(byScore);
      // Strict signals first; the fallback only fills slots the strict set left empty.
      const queue = strict.length > 0 ? [...strict, ...fallback] : fallback;
      for (const cand of queue) {
        if (orders.length >= caps.max_orders_per_batch || openSlots <= 0) break;
        const cap = state.maxBuyLamports(cand.mint);
        if (cap < MIN_BUY_LAMPORTS) continue;
        let amount = STAKE_LAMPORTS;
        if (cap < amount) amount = cap;
        const cashBound = BigInt(Math.floor(Number(free) * MAX_CASH_SHARE));
        if (cashBound < amount) amount = cashBound;
        if (amount < MIN_BUY_LAMPORTS || free < amount + tx) continue;
        orders.push({ side: 'buy', mint: cand.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        free -= amount + tx;
        openSlots -= 1;
        everBought.add(cand.mint);
        openInfo.set(cand.mint, { sinceSlot: state.slot, peakRatio: 1 });
        pendingMints.add(cand.mint);
      }
    }

    return orders;
  },
});
