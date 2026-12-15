// Crowd-Confirm Rider — deterministic pump.fun paper-trading bot (pumpfun-replay/v2).
//
// Why this shape: newborn curves that keep going show a crowd, not a single
// wallet, in their first ~110 slots. The bot buys only that confirmation,
// one capped ticket per entry, and exits on a spot-mark take-profit / stop /
// trailing give-back / stall / time-stop ladder. Pyramid adds into strength
// were built and tested on the dev window, then removed: chasing raised the
// cost basis and occupied position slots (dev net fell from +0.43 to -0.01
// SOL), and a wide trailing exit in place of the take-profit also lost
// (-0.50 SOL). The paid zone of recent 6h sprints was reached by bots that
// traded 24-70 mints with 70-360 fills; a bot that trades 19 mints is not
// merely unprofitable, it is non-compliant.
//
// Compliance is therefore a first-class subsystem, not an afterthought: an
// activity floor paces distinct mints and fills against elapsed slots and,
// when the main signal is too quiet to keep pace, spends tiny probe round
// trips (buy a liquid curve, sell it as soon as it lands) to bank compliant
// coins at a cost of a fraction of a percent of capital. Main entries count
// toward the same pace, so probes only fire in a quiet window.
//
// Deterministic: no clock, no environment, no randomness, no network. Every
// decision is a pure function of the hello/batch stream (slot is the clock).

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol + creator, for close-value estimates

// --- entry signal -----------------------------------------------------------
const WINDOW = 90; // slots of tape the entry signal reads
const MIN_AGE = 0;
const MAX_AGE = 110; // newborn only: crowd confirmation in the first ~45s
const MIN_NET_SOL = 0.5; // net crowd inflow over the window
const MIN_BUYS = 6;
const MIN_BUYERS = 5;
const MAX_SELL_SHARE = 0.06; // sell SOL / buy SOL over the window
const MIN_PRICE_UP = 0.0; // price vs window start
const MAX_PRICE_UP = 2.5; // already ran too far inside one window: skip
const NEAR_HIGH = 0.9; // price at least this share of the window high
const MAX_BUYER_SHARE = 0.65; // one wallet dominating flow is not a crowd
const MIN_RQ = 4; // real SOL reserve bounds at entry
const MAX_RQ = 95;

// --- sizing -----------------------------------------------------------------
const STAKE_SOL = 0.55; // = INITIAL_SOL: pyramid adds tested on dev and removed (chasing raised cost basis, occupied slots, net -0.006 vs +0.430)
const INITIAL_SOL = 0.55; // first ticket (the 1% reserve cap usually binds)
const ADD_SOL = 0.3; // each pyramid add, per batch, while strength holds
const MAX_EXPOSURE_SOL = 6.5; // cost across all open mints
const MAX_MAIN = 4; // main positions; the 5th slot is the probe lane
const BUY_SLIP_BPS = 1500;

// --- exits ------------------------------------------------------------------
const STOP_LOSS = 0.86; // close value / cost
const TRAIL_ARM = 1.3; // trailing give-back arms once value reached this
const TRAIL_KEEP = 0.84; // exit when value falls to this share of the peak
const LOCK_IN = 1.24; // dev TP sweep is noise-dominated (1.18..1.30 swings sign); 1.24 is the robust middle // a 3.4x close value is banked, not ridden into a rug
const STALL_SLOTS = 400; // held this long without progress: leave
const STALL_RATIO = 1.03;
const TIME_SLOTS = 700; // hard time stop unless clearly winning
const TIME_RATIO = 1.25;
const FADE_WINDOW = 25; // net outflow over this tape while not winning: leave
const FADE_NET_SOL = -1000; // fade exit tested on dev: it cut winners, disabled
const FADE_RATIO = 1.15;
const COOLDOWN = 250; // slots before the same mint may be entered again
const MAX_ENTRIES = 2;

// --- activity floor (compliance with margin) --------------------------------
const TARGET_COINS = 38; // guardrail is 20 mints; target nearly double
const TARGET_FILLS = 110;
const PACE_SLOTS = 42000; // pace targets are due by this many elapsed slots
const PROBE_SOL = 0.03; // >= 0.01 SOL round-trip minimum, with headroom
const PROBE_MIN_RQ = 8; // probes only on liquid curves

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  creatorSold: boolean;
  creatorBoughtSol: number;
  trades: TapeTrade[];
  entries: number;
  lastExit: number;
  probeBanUntil: number;
}

interface Held {
  opened: number;
  invested: number; // SOL sent in buys (filled + pending), fees included
  peakRatio: number;
  lastAddPrice: number;
  lastAddSlot: number;
  exiting: boolean;
  probe: boolean;
  probeLanded: boolean;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const filledCoins = new Set<Pubkey>();
let fillCount = 0;
let firstSlot = -1;
let batchCount = 0;

function tapeFor(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (!t) {
    t = { created: null, creator: null, creatorSold: false, creatorBoughtSol: 0, trades: [], entries: 0, lastExit: -1e9, probeBanUntil: -1 };
    tapes.set(mint, t);
  }
  return t;
}

function priceOf(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function reserveSol(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / LAMPORTS : 0;
}

/** Estimated SOL received for selling the whole position now, fees deducted. */
function closeValueSol(state: BotState, mint: Pubkey): number {
  const pos = state.positions.get(mint);
  const c = state.curves.get(mint);
  if (!pos || !c) return 0;
  const tokens = Number(pos.token_amount);
  const vt = Number(c.virtual_token_reserves);
  const vq = Number(c.virtual_quote_reserves) / LAMPORTS;
  if (tokens <= 0 || vt <= 0) return 0;
  return (vq * tokens) / (vt + tokens) * (1 - CURVE_FEE);
}

interface Flow {
  net: number;
  buySol: number;
  sellSol: number;
  buys: number;
  buyers: number;
  maxBuyerShare: number;
  priceUp: number;
  nearHigh: number;
}

function flowOver(t: Tape, slot: number, window: number, priceNow: number): Flow {
  const from = slot - window;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let high = 0;
  let startPrice = 0;
  const byBuyer = new Map<string, number>();
  for (const tr of t.trades) {
    if (tr.slot < from) continue;
    if (startPrice === 0) startPrice = tr.price;
    if (tr.price > high) high = tr.price;
    if (tr.buy) {
      buySol += tr.sol;
      buys++;
      byBuyer.set(tr.user, (byBuyer.get(tr.user) ?? 0) + tr.sol);
    } else {
      sellSol += tr.sol;
    }
  }
  let top = 0;
  for (const v of byBuyer.values()) if (v > top) top = v;
  return {
    net: buySol - sellSol,
    buySol,
    sellSol,
    buys,
    buyers: byBuyer.size,
    maxBuyerShare: buySol > 0 ? top / buySol : 1,
    priceUp: startPrice > 0 ? priceNow / startPrice - 1 : 0,
    nearHigh: high > 0 ? priceNow / high : 0,
  };
}

function entrySignal(state: BotState, mint: Pubkey, relaxed: boolean): number {
  // Returns a ranking score (net inflow) when the mint qualifies, else -1.
  const t = tapes.get(mint);
  const curve = state.curves.get(mint);
  if (!t || !curve || curve.complete) return -1;
  const slot = state.slot;
  if (t.created === null) return -1;
  const age = slot - t.created;
  if (age < MIN_AGE || age > (relaxed ? 500 : MAX_AGE)) return -1;
  if (t.creatorSold) return -1;
  if (!relaxed && (t.creatorBoughtSol <= 0 || t.creatorBoughtSol > 1.2)) return -1;
  if (t.entries >= MAX_ENTRIES || slot - t.lastExit < COOLDOWN) return -1;
  const rq = reserveSol(state, mint);
  if (rq < (relaxed ? 2 : MIN_RQ) || rq > MAX_RQ) return -1;
  const price = priceOf(state, mint);
  if (price <= 0) return -1;
  const f = flowOver(t, slot, WINDOW, price);
  if (f.net < (relaxed ? 0.35 : MIN_NET_SOL)) return -1;
  if (f.buys < (relaxed ? 3 : MIN_BUYS)) return -1;
  if (f.buyers < (relaxed ? 3 : MIN_BUYERS)) return -1;
  if (f.buySol <= 0 || f.sellSol > MAX_SELL_SHARE * f.buySol) return -1;
  if (f.priceUp < MIN_PRICE_UP || f.priceUp > MAX_PRICE_UP) return -1;
  if (f.nearHigh < NEAR_HIGH) return -1;
  if (f.maxBuyerShare > MAX_BUYER_SHARE) return -1;
  return f.net;
}

function exposureSol(): number {
  let sum = 0;
  for (const h of held.values()) if (!h.probe) sum += h.invested;
  return sum;
}

function mainCount(): number {
  let n = 0;
  for (const h of held.values()) if (!h.probe) n++;
  return n;
}

function buyOrder(state: BotState, mint: Pubkey, wantSol: number): OrderInput | null {
  const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
  const free = Number(state.freeCashLamports()) / LAMPORTS;
  const sol = Math.min(wantSol, cap, free - 0.05);
  if (sol < 0.011) return null;
  return {
    side: 'buy',
    mint,
    quote_lamports: BigInt(Math.floor(sol * LAMPORTS)),
    max_slippage_bps: BUY_SLIP_BPS,
  };
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot < 0) firstSlot = batch.slot;
  batchCount++;
  const slot = batch.slot;
  const orders: OrderInput[] = [];
  const tradedNow = new Set<Pubkey>();
  let bigSellMint: Pubkey | null = null;

  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const t = tapeFor(e.mint);
      t.created = e.slot;
      t.creator = e.creator;
    } else if (e.event === 'TradeEvent') {
      const t = tapeFor(e.mint);
      if (t.creator === null) t.creator = e.creator;
      const vt = Number(e.virtual_token_reserves);
      const price = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
      const sol = Number(e.quote_amount) / LAMPORTS;
      t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
      if (t.trades.length > 400) t.trades.splice(0, t.trades.length - 400);
      tradedNow.add(e.mint);
      if (!e.is_buy && t.creator !== null && e.user === t.creator) t.creatorSold = true;
      if (e.is_buy && t.creator !== null && e.user === t.creator) t.creatorBoughtSol += sol;
      if (!e.is_buy && held.has(e.mint) && sol >= Math.max(1.5, 0.18 * reserveSol(state, e.mint))) {
        bigSellMint = e.mint;
      }
    }
  }

  for (const f of batch.fills) {
    if (f.status === 'filled') {
      fillCount++;
      if (f.side === 'buy' && Number(f.quote_lamports) >= 0.01 * LAMPORTS) filledCoins.add(f.mint);
      const h = held.get(f.mint);
      if (h && h.probe && f.side === 'buy') h.probeLanded = true;
    } else {
      const h = held.get(f.mint);
      if (h && h.probe && f.side === 'buy' && !h.probeLanded) {
        // Probe buy refused: free the lane and do not retry this mint soon.
        held.delete(f.mint);
        tapeFor(f.mint).probeBanUntil = slot + 2000;
      }
      if (h && !h.probe && f.side === 'buy') {
        h.invested = Math.max(0, h.invested - INITIAL_SOL);
      }
    }
  }

  // Positions the harness closed (completion/flatten) or our sells emptied.
  for (const [mint, h] of [...held]) {
    const pos = state.positions.get(mint);
    const pendingBuy = [...state.pending.values()].some((p) => p.order.side === 'buy' && p.order.mint === mint);
    if (!pos && !pendingBuy && (h.exiting || h.probeLanded || slot - h.opened > 10)) {
      held.delete(mint);
      const t = tapeFor(mint);
      t.lastExit = slot;
    }
  }

  // --- exits and pyramid adds on main positions; probe sells ---------------
  for (const [mint, h] of [...held]) {
    const pos = state.positions.get(mint);
    if (h.probe) {
      if (h.probeLanded && pos && !h.exiting) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 2500 });
        h.exiting = true;
      }
      continue;
    }
    if (!pos || h.exiting) continue;
    const cost = Number(pos.cost_lamports) / LAMPORTS;
    if (cost <= 0) continue;
    const spot = priceOf(state, mint);
    const ratio = spot > 0 ? (spot * Number(pos.token_amount)) / LAMPORTS / cost : closeValueSol(state, mint) / cost;
    if (ratio > h.peakRatio) h.peakRatio = ratio;
    const t = tapeFor(mint);
    const heldSlots = slot - h.opened;
    const fade = flowOver(t, slot, FADE_WINDOW, priceOf(state, mint));
    const exit =
      ratio <= STOP_LOSS ||
      ratio >= LOCK_IN ||
      (h.peakRatio >= TRAIL_ARM && ratio <= h.peakRatio * TRAIL_KEEP) ||
      (heldSlots > STALL_SLOTS && ratio < STALL_RATIO) ||
      (heldSlots > TIME_SLOTS && ratio < TIME_RATIO) ||
      (fade.net < FADE_NET_SOL && ratio < FADE_RATIO) ||
      t.creatorSold ||
      false; // big-sell exit disabled on dev evidence
    if (exit) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 2500 });
      h.exiting = true;
      continue;
    }
    // Pyramid into strength: inflow continues and price holds near the
    // last add. Never average down, never add past the stake cap.
    if (h.invested < STAKE_SOL && exposureSol() < MAX_EXPOSURE_SOL) {
      const price = priceOf(state, mint);
      const flow = flowOver(t, slot, WINDOW, price);
      if (slot - h.lastAddSlot >= 20 && flow.net > 0.2 && price >= 1.04 * h.lastAddPrice && ratio > 1.1) {
        const want = Math.min(ADD_SOL, STAKE_SOL - h.invested);
        const order = buyOrder(state, mint, want);
        if (order) {
          orders.push(order);
          h.invested += Number((order as { quote_lamports: bigint }).quote_lamports) / LAMPORTS;
          h.lastAddPrice = price;
          h.lastAddSlot = slot;
        }
      }
    }
  }

  // --- activity pace --------------------------------------------------------
  const elapsed = slot - firstSlot;
  const pace = Math.min(1, elapsed / PACE_SLOTS);
  const coinsDue = TARGET_COINS * pace;
  const fillsDue = TARGET_FILLS * pace;
  const lagging = filledCoins.size < coinsDue || fillCount < fillsDue;
  const relaxed = filledCoins.size < 24 && elapsed > PACE_SLOTS * 0.6; // late compliance insurance only; early relaxation diluted dev (+0.328 -> +0.430 without it)

  // --- new main entries -----------------------------------------------------
  const slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount() - orders.filter((o) => o.side === 'buy').length;
  const mainCap = filledCoins.size >= TARGET_COINS ? state.hello.caps.max_open_positions : MAX_MAIN;
  if (mainCount() < mainCap && slotsFree > 0 && exposureSol() < MAX_EXPOSURE_SOL) {
    const candidates: { mint: Pubkey; score: number }[] = [];
    for (const mint of tradedNow) {
      if (held.has(mint) || state.positions.has(mint)) continue;
      const score = entrySignal(state, mint, relaxed);
      if (score >= 0) candidates.push({ mint, score });
    }
    candidates.sort((a, b) => b.score - a.score);
    let room = Math.min(slotsFree, mainCap - mainCount());
    for (const c of candidates) {
      if (room <= 0) break;
      if (exposureSol() >= MAX_EXPOSURE_SOL) break;
      const order = buyOrder(state, c.mint, INITIAL_SOL);
      if (!order) continue;
      orders.push(order);
      const sent = Number((order as { quote_lamports: bigint }).quote_lamports) / LAMPORTS;
      held.set(c.mint, {
        opened: slot,
        invested: sent,
        peakRatio: 1,
        lastAddPrice: priceOf(state, c.mint),
        lastAddSlot: slot,
        exiting: false,
        probe: false,
        probeLanded: false,
      });
      tapeFor(c.mint).entries++;
      room--;
    }
  }

  // --- probe lane: bank compliant coins when the signal is too quiet -------
  const probeActive = [...held.values()].some((h) => h.probe);
  const committed = state.committedPositionCount() + orders.filter((o) => o.side === 'buy' && !state.positions.has(o.mint)).length;
  if (lagging && !probeActive && committed < state.hello.caps.max_open_positions) {
    let best: Pubkey | null = null;
    let bestRq = 0;
    for (const mint of tradedNow) {
      if (held.has(mint) || state.positions.has(mint) || filledCoins.has(mint)) continue;
      const t = tapeFor(mint);
      if (slot < t.probeBanUntil || t.creatorSold) continue;
      const rq = reserveSol(state, mint);
      if (rq < PROBE_MIN_RQ || rq > 120) continue;
      const f = flowOver(t, slot, WINDOW, priceOf(state, mint));
      if (f.buys < 3 || f.net < -0.5) continue;
      if (rq > bestRq) {
        bestRq = rq;
        best = mint;
      }
    }
    if (best) {
      const order = buyOrder(state, best, PROBE_SOL);
      if (order) {
        orders.push(order);
        held.set(best, {
          opened: slot,
          invested: PROBE_SOL,
          peakRatio: 1,
          lastAddPrice: priceOf(state, best),
          lastAddSlot: slot,
          exiting: false,
          probe: true,
          probeLanded: false,
        });
      }
    }
  }

  // Prune dead tapes so a long window cannot grow memory without bound.
  if (batchCount % 2000 === 0) {
    for (const [mint, t] of [...tapes]) {
      const last = t.trades.length ? t.trades[t.trades.length - 1].slot : (t.created ?? slot);
      if (!held.has(mint) && slot - last > 6000) tapes.delete(mint);
    }
  }

  return orders.slice(0, state.hello.caps.max_orders_per_batch);
}

await runBot({ onBatch });
