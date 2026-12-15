// Pump Paper Replay bot: early-momentum sniper with hard risk exits.
//
// Idea: most pump.fun coins bleed out, but a minority run hard in their
// first minutes. We only buy young coins that already show broad, buy-led
// demand (many distinct buyers, buy volume dominating sell volume, price
// lifting off its first print), keep each ticket small, and exit fast:
// take-profit, stop-loss, trailing stop after a real run, or a time stop.
// Deterministic: decisions depend only on hello/batch data, never on the
// clock, the environment, or Math.random.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { BotState, Batch, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// Entry filters.
const MAX_AGE_SLOTS = 600; // ~4 minutes at 0.4s/slot
const MIN_TRADES = 5;
const MIN_BUYERS = 5;
const MIN_BUY_SELL_RATIO = 5.0;
const MIN_LIFT = 2.2; // price vs first observed print
const MAX_LIFT = 6.0; // already vertical: too late, slippage eats us
const MIN_REAL_RESERVE_SOL = 15;
const TICKET_SOL = 0.05;
const MIN_TICKET_SOL = 0.02;

// Exit rules.
const TAKE_PROFIT = 1.8;
const STOP_LOSS = 0.92;
const TRAIL_ARM = 1.25; // peak multiple that arms the trailing stop
const TRAIL_DROP = 0.9; // sell when value falls to 90% of peak value
const MAX_HOLD_SLOTS = 3000; // ~20 minutes

interface Coin {
  firstPrice: number;
  peakPrice: number;
  buyVol: number;
  sellVol: number;
  buyers: Set<string>;
  lastSlot: number;
}

interface Held {
  entrySlot: number;
  peakValue: number; // lamports, best mark seen
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const tried = new Set<string>(); // one attempt per coin, win or lose

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

// Gross lamports a full sell would return against the current curve,
// before curve fees: constant-product output for our token amount.
function sellValue(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  const pos = state.positions.get(mint);
  if (!curve || !pos) return 0;
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  const tokens = Number(pos.token_amount);
  if (vt <= 0 || tokens <= 0) return 0;
  return (vq * tokens) / (vt + tokens);
}

function observe(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent') continue;
    let coin = coins.get(e.mint);
    const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
    if (!coin) {
      coin = { firstPrice: price, peakPrice: price, buyVol: 0, sellVol: 0, buyers: new Set(), lastSlot: e.slot };
      coins.set(e.mint, coin);
    }
    if (price > coin.peakPrice) coin.peakPrice = price;
    const vol = Number(BigInt(e.quote_amount)) / SOL;
    if (e.is_buy) {
      coin.buyVol += vol;
      coin.buyers.add(e.user);
    } else {
      coin.sellVol += vol;
    }
    coin.lastSlot = e.slot;
  }
}

function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, pos] of state.positions) {
    let h = held.get(mint);
    if (!h) {
      h = { entrySlot: batch.slot, peakValue: 0 };
      held.set(mint, h);
    }
    const value = sellValue(state, mint);
    if (value > h.peakValue) h.peakValue = value;
    const cost = Number(pos.cost_lamports);
    const multiple = cost > 0 ? value / cost : 1;
    const peakMultiple = cost > 0 ? h.peakValue / cost : 1;
    const curve = state.curves.get(mint);
    const dead = !curve || curve.complete;
    const aged = batch.slot - h.entrySlot > MAX_HOLD_SLOTS;
    const trailing = peakMultiple >= TRAIL_ARM && value <= h.peakValue * TRAIL_DROP;
    if (dead || aged || trailing || multiple >= TAKE_PROFIT || multiple <= STOP_LOSS) {
      if (!dead) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 1500 });
      }
      held.delete(mint);
    }
  }
  // Drop bookkeeping for positions the harness already closed.
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint)) held.delete(mint);
  }
  return orders;
}

function entryOrders(state: BotState, batch: Batch, room: number): OrderInput[] {
  const orders: OrderInput[] = [];
  if (room <= 0) return orders;
  const candidates: { mint: string; score: number }[] = [];
  for (const [mint, coin] of coins) {
    if (tried.has(mint) || state.positions.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete || curve.created_slot === null) continue;
    const age = batch.slot - curve.created_slot;
    if (age < 0 || age > MAX_AGE_SLOTS) continue;
    if (curve.trades < MIN_TRADES || coin.buyers.size < MIN_BUYERS) continue;
    if (coin.buyVol < MIN_BUY_SELL_RATIO * Math.max(coin.sellVol, 0.001)) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (coin.firstPrice <= 0) continue;
    const lift = price / coin.firstPrice;
    if (lift < MIN_LIFT || lift > MAX_LIFT) continue;
    if (Number(curve.real_quote_reserves) / SOL < MIN_REAL_RESERVE_SOL) continue;
    // Rank by demand breadth and buy dominance, not by lift alone.
    const score = coin.buyers.size * Math.min(coin.buyVol / Math.max(coin.sellVol, 0.001), 10);
    candidates.push({ mint, score });
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  let freeCash = Number(state.freeCashLamports());
  for (const { mint } of candidates) {
    if (orders.length >= room) break;
    const cap = Number(state.maxBuyLamports(mint));
    const size = Math.min(TICKET_SOL * SOL, cap * 0.9, freeCash * 0.25);
    if (size < MIN_TICKET_SOL * SOL) continue;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: BigInt(Math.floor(size)),
      max_slippage_bps: 1200,
    });
    tried.add(mint);
    freeCash -= size;
  }
  return orders;
}

await runBot({
  onBatch(state, batch) {
    observe(batch);
    const exits = exitOrders(state, batch);
    const selling = new Set(exits.map((o) => o.mint));
    const openAfterExits = state.committedPositionCount() - selling.size;
    const room = state.hello.caps.max_open_positions - openAfterExits;
    const entries = entryOrders(state, batch, room);
    return [...exits, ...entries].slice(0, state.hello.caps.max_orders_per_batch);
  },
});
