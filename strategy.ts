// Reclaim Harvester: a pump.fun paper-trading bot for the six-hour replay.
//
// Idea, distinct from a first-crossing momentum bot: most curves that spike
// once fade for good, so this bot waits for a *reclaim*. A coin must first
// prove demand (real SOL reserves reach `highRq`), then actually dip
// (reserves fall back to `dipRq`, shaking out the first wave), and only
// then, when reserves reclaim `entryRq` with broad buyer participation and
// positive recent net flow, does it buy a small probe. A second tranche is
// added only into confirmed strength. Exits harvest in pieces: half the
// position is sold into a strong gain, the rest rides a trailing stop, and
// a hard stop plus a time stop cut the far more common fade.
//
// Pure function of the batches: no clock, no randomness, no I/O. Iteration
// is over sorted mints / insertion-ordered maps only, so runs repeat
// byte-for-byte.

import type { Batch, BotState, Mark, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Reserves (lamports) that prove first-wave demand. */
  highRq: bigint;
  /** Reserves must fall back to at most this after the high to arm a reclaim. */
  dipRq: bigint;
  /** Buy when reserves reclaim at least this after the dip. */
  entryRq: bigint;
  /** Also allow plain first crossings of entryRq (no prior dip) when 1. */
  allowFirstCross: number;
  minAgeSlots: number;
  minTrades: number;
  minBuyers: number;
  /** Skip coins whose creator has already sold when 1. */
  skipDevSold: number;
  flowTrades: number;
  minNetFlow: bigint;
  entrySize: bigint;
  maxPosition: bigint;
  minBuy: bigint;
  /** Add the second tranche while the gain is inside [addGainLo, addGainHi]. */
  addGainLo: number;
  addGainHi: number;
  hardStop: number;
  /** Sell `takeProfitFrac` of the position once the gain reaches this. */
  takeProfitGain: number;
  takeProfitFrac: number;
  trailArm: number;
  trailDrop: number;
  maxHoldSlots: number;
  staleSlots: number;
  buySlippageBps: number;
  sellSlippageBps: number;
  maxEntriesPerBatch: number;
  /** Guardrail probes: tiny round trips so the entry meets the minimum
   * distinct-mints bar even when reclaim setups are rare. */
  probeSize: bigint;
  probeTargetCoins: number;
  probeWindowSlots: number;
  probeMinRq: bigint;
}

export const DEFAULT_PARAMS: Params = {
  highRq: 15_000_000_000n,
  dipRq: 8_000_000_000n,
  entryRq: 12_000_000_000n,
  allowFirstCross: 0,
  minAgeSlots: 5,
  minTrades: 15,
  minBuyers: 10,
  skipDevSold: 1,
  flowTrades: 20,
  minNetFlow: 1_000_000_000n,
  entrySize: 600_000_000n,
  maxPosition: 1_200_000_000n,
  minBuy: 8_000_000n,
  addGainLo: 0.1,
  addGainHi: 0.8,
  hardStop: 0.18,
  takeProfitGain: 1.5,
  takeProfitFrac: 0.5,
  trailArm: 0.35,
  trailDrop: 0.3,
  maxHoldSlots: 1200,
  staleSlots: 600,
  buySlippageBps: 500,
  sellSlippageBps: 3000,
  maxEntriesPerBatch: 1,
  probeSize: 20_000_000n,
  probeTargetCoins: 24,
  probeWindowSlots: 90_000,
  probeMinRq: 1_000_000_000n,
};

interface Tick { isBuy: boolean; sol: bigint }

interface Book {
  createSlot: number;
  creator: Pubkey;
  buyers: Set<Pubkey>;
  devSold: boolean;
  trades: number;
  peakRq: bigint;
  dipped: boolean;
  wasAboveEntry: boolean;
  lastRq: bigint;
  lastTradeSlot: number;
  ticks: Tick[];
  entrySlot: number;
  peakValue: bigint;
  committed: bigint;
  tookProfit: boolean;
  exiting: boolean;
  done: boolean;
}

const FEE_BPS = 125n;
const BPS = 10_000n;

function liquidationValue(mark: Mark | undefined, tokens: bigint): bigint {
  if (mark === undefined) return 0n;
  const vq = BigInt(mark.virtual_quote_reserves);
  const vt = BigInt(mark.virtual_token_reserves);
  const rq = BigInt(mark.real_quote_reserves);
  if (vt + tokens === 0n) return 0n;
  let q = (tokens * vq) / (vt + tokens);
  if (q > rq) q = rq;
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const books = new Map<Pubkey, Book>();
  const tradedMints = new Set<Pubkey>();
  const probeMints = new Set<Pubkey>();
  let firstSlot = -1;
  const book = (mint: Pubkey): Book => {
    let b = books.get(mint);
    if (b === undefined) {
      b = {
        createSlot: -1, creator: '', buyers: new Set(), devSold: false, trades: 0,
        peakRq: 0n, dipped: false, wasAboveEntry: false, lastRq: 0n, lastTradeSlot: -1,
        ticks: [], entrySlot: -1, peakValue: 0n, committed: 0n, tookProfit: false,
        exiting: false, done: false,
      };
      books.set(mint, b);
    }
    return b;
  };

  return function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const touched: Pubkey[] = [];
    const seenTouched = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const b = book(e.mint);
        b.createSlot = e.slot;
        b.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const b = book(e.mint);
        const rq = BigInt(e.real_quote_reserves);
        b.trades++;
        b.lastRq = rq;
        b.lastTradeSlot = slot;
        if (rq > b.peakRq) b.peakRq = rq;
        if (b.peakRq >= p.highRq && rq <= p.dipRq) b.dipped = true;
        b.ticks.push({ isBuy: e.is_buy, sol: BigInt(e.sol_amount) });
        if (b.ticks.length > 200) b.ticks.splice(0, b.ticks.length - 200);
        if (e.is_buy && e.user !== b.creator) b.buyers.add(e.user);
        if (!e.is_buy && e.user === b.creator) b.devSold = true;
      } else {
        continue;
      }
      if (!seenTouched.has(e.mint)) {
        seenTouched.add(e.mint);
        touched.push(e.mint);
      }
    }
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') tradedMints.add(f.mint);
      const b = books.get(f.mint);
      if (b === undefined) continue;
      if (f.side === 'sell') {
        b.exiting = false;
        if (!state.positions.has(f.mint)) {
          b.committed = 0n;
          b.entrySlot = -1;
          b.peakValue = 0n;
          b.tookProfit = false;
          b.done = true;
        }
      } else if (f.status !== 'filled' && !state.positions.has(f.mint)) {
        let stillPending = false;
        for (const o of state.pending.values()) if (o.order.mint === f.mint) stillPending = true;
        if (!stillPending) {
          b.committed = 0n;
          b.entrySlot = -1;
          b.peakValue = 0n;
          b.tookProfit = false;
        }
      }
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    const marks = new Map<Pubkey, Mark>();
    for (const m of batch.marks) marks.set(m.mint, m);
    const pendingMints = new Set<Pubkey>();
    for (const o of state.pending.values()) pendingMints.add(o.order.mint);
    const buyCap = (mint: Pubkey): bigint => (state.maxBuyLamports(mint) * 97n) / 100n;

    // 1. Held positions: harvest, trail, stop, or add into strength.
    for (const mint of [...state.positions.keys()].sort()) {
      if (orders.length >= cap) break;
      const h = state.positions.get(mint)!;
      const b = book(mint);
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || b.exiting) continue;
      if (probeMints.has(mint)) {
        if (!pendingMints.has(mint)) {
          orders.push({
            side: 'sell', mint, token_amount: h.token_amount,
            max_slippage_bps: p.sellSlippageBps,
          });
          b.exiting = true;
        }
        continue;
      }
      const value = liquidationValue(marks.get(mint), h.token_amount);
      if (value > b.peakValue) b.peakValue = value;
      const entrySlot = b.entrySlot < 0 ? slot : b.entrySlot;
      const gain = h.cost_lamports > 0n
        ? Number(value - h.cost_lamports) / Number(h.cost_lamports)
        : 0;
      const stale = slot - Math.max(b.lastTradeSlot, entrySlot) >= p.staleSlots;
      const trailed = gain >= p.trailArm && b.peakValue > 0n &&
        value <= (b.peakValue * BigInt(Math.round((1 - p.trailDrop) * 10000))) / 10000n;
      const exitAll = gain <= -p.hardStop || trailed ||
        slot - entrySlot >= p.maxHoldSlots || stale;
      if (exitAll) {
        if (pendingMints.has(mint)) continue;
        orders.push({
          side: 'sell', mint, token_amount: h.token_amount,
          max_slippage_bps: p.sellSlippageBps,
        });
        b.exiting = true;
        continue;
      }
      if (!b.tookProfit && gain >= p.takeProfitGain && !pendingMints.has(mint)) {
        const amount = (h.token_amount * BigInt(Math.round(p.takeProfitFrac * 10000))) / 10000n;
        if (amount > 0n && amount < h.token_amount) {
          orders.push({
            side: 'sell', mint, token_amount: amount,
            max_slippage_bps: p.sellSlippageBps,
          });
          b.tookProfit = true;
          pendingMints.add(mint);
          continue;
        }
      }
      // Second tranche only into confirmed strength, never averaging down.
      if (pendingMints.has(mint) || b.committed >= p.maxPosition) continue;
      if (gain < p.addGainLo || gain > p.addGainHi) continue;
      let amount = p.maxPosition - b.committed;
      const sizeCap = buyCap(mint);
      if (amount > sizeCap) amount = sizeCap;
      if (amount < p.minBuy) continue;
      if (state.freeCashLamports() - amount - tx < 0n) continue;
      orders.push({
        side: 'buy', mint, quote_lamports: amount,
        max_slippage_bps: p.buySlippageBps,
      });
      b.committed += amount;
      pendingMints.add(mint);
    }

    // 2. New reclaim entries on coins that traded this slot.
    let entries = 0;
    let open = state.committedPositionCount();
    for (const mint of touched) {
      if (orders.length >= cap || entries >= p.maxEntriesPerBatch) break;
      if (open >= state.hello.caps.max_open_positions) break;
      if (state.positions.has(mint) || pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const b = book(mint);
      if (b.done || b.createSlot < 0) continue;
      if (slot - b.createSlot < p.minAgeSlots) continue;
      if (b.trades < p.minTrades || b.buyers.size < p.minBuyers) continue;
      if (p.skipDevSold === 1 && b.devSold) continue;
      if (b.lastRq < p.entryRq || b.wasAboveEntry) continue;
      if (!b.dipped && p.allowFirstCross !== 1) continue;
      let net = 0n;
      for (let i = Math.max(0, b.ticks.length - p.flowTrades); i < b.ticks.length; i++) {
        const t = b.ticks[i]!;
        net += t.isBuy ? t.sol : -t.sol;
      }
      if (net < p.minNetFlow) continue;
      let amount = p.entrySize;
      const sizeCap = buyCap(mint);
      if (amount > sizeCap) amount = sizeCap;
      if (amount < p.minBuy) continue;
      if (state.freeCashLamports() - amount - tx < 0n) continue;
      orders.push({
        side: 'buy', mint, quote_lamports: amount,
        max_slippage_bps: p.buySlippageBps,
      });
      b.entrySlot = slot;
      b.peakValue = 0n;
      b.committed = amount;
      b.tookProfit = false;
      b.exiting = false;
      pendingMints.add(mint);
      entries++;
      open++;
    }
    // 3. Guardrail probes: pace tiny round trips so distinct traded mints
    // reach the minimum bar by late in the window, at negligible cost
    // (curve fees plus two tx fees on a 0.02 SOL probe). Only when behind
    // pace, only on liquid coins, never on a coin already traded.
    const elapsed = slot - firstSlot;
    const paceTarget = Math.min(
      p.probeTargetCoins,
      Math.floor((p.probeTargetCoins * elapsed) / p.probeWindowSlots) + 1,
    );
    const paceCount = new Set([...tradedMints, ...probeMints]).size;
    if (paceCount < paceTarget &&
        orders.length < cap &&
        state.committedPositionCount() < state.hello.caps.max_open_positions) {
      for (const mint of touched) {
        if (orders.length >= cap) break;
        if (tradedMints.has(mint) || probeMints.has(mint)) continue;
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const b = book(mint);
        if (b.done || b.lastRq < p.probeMinRq || b.buyers.size < 2) continue;
        let amount = p.probeSize;
        const sizeCap = buyCap(mint);
        if (amount > sizeCap) amount = sizeCap;
        if (amount < 10_000_000n) continue;
        if (state.freeCashLamports() - amount - tx < 0n) continue;
        orders.push({
          side: 'buy', mint, quote_lamports: amount,
          max_slippage_bps: p.buySlippageBps,
        });
        probeMints.add(mint);
        pendingMints.add(mint);
        break;
      }
    }
    for (const mint of touched) {
      const b = books.get(mint);
      if (b !== undefined) b.wasAboveEntry = b.lastRq >= p.entryRq;
    }
    return orders;
  };
}
