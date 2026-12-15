// Relay Dec15 — three lanes sharing one cash pool and five position slots.
//
// Lane A "graduation run": a curve whose real SOL reserve has already
// crossed 45 SOL of real reserve is most of the way to migration; the
// last leg tends to be bought by momentum flow. We build a position in
// tranches (the harness caps one reply at 1% of real reserve, so a full
// stake needs several batches), take half off at +70%, the rest at
// +120%, and bail if the reserve bleeds back under 70% of its peak or
// the creator starts selling. Total stake per mint is capped at
// 1.2 SOL so no single coin can carry (or sink) the whole run.
//
// Lane B "first light": a brand-new curve (age <= 3 slots) with at most
// three distinct buyers and no creator sell yet is a clean launch, not a
// bundled cluster. Small stake, fast +15% take-profit, -12% stop,
// 10-slot max hold. Capped at 25 such trades.
//
// Lane C "compliance probe": the guardrail needs round trips on at
// least 20 distinct mints in a 6-hour final window. If by slot 15000 of
// the run we have bought fewer than 24 distinct mints, young liquid
// curves get a 0.05 SOL probe with a tight exit, until 36 distinct
// mints have been touched. Probes are insurance, sized to lose little.
//
// Everything is a pure function of the batches: no clock, no randomness,
// no I/O. Lamport math is BigInt; ratios use Number only for compares.

import {
  LAMPORTS_PER_SOL,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// Lane A parameters.
const GRAD_RQ_MIN = 45; // real reserve (SOL) where a run is credible
const GRAD_RQ_MAX = 65; // above this migration is imminent, entry too late
const GRAD_STAKE_SOL = 1.2; // total build cap per mint
const GRAD_TRANCHE_SOL = 0.45; // per-batch build step (also 1% cap bound)
const GRAD_TP_HALF = 1.7; // sell half at +70%
const GRAD_TP_ALL = 2.2; // sell the rest at +120%
const GRAD_SL = 0.7; // stop at -30% of cost
const GRAD_RQ_EXIT = 0.7; // reserve fell under 70% of peak -> leave
const GRAD_STALE_SLOTS = 6000; // flat for this long -> leave

// Lane B parameters.
const SNIP_MAX_AGE = 3;
const SNIP_MAX_BUYERS = 3;
const SNIP_STAKE_SOL = 0.08;
const SNIP_CAP = 25;
const SNIP_TP = 1.15;
const SNIP_SL = 0.88;
const SNIP_HOLD = 10;

// Lane C parameters.
const PROBE_START_SLOT = 28000; // elapsed slots before probes arm
const PROBE_DISTINCT_FLOOR = 24; // arm while distinct bought below this
const PROBE_DISTINCT_CAP = 44; // stop probing at this many distinct
const PROBE_MAX_AGE = 40;
const PROBE_MAX_BUYERS = 10;
const PROBE_STAKE_SOL = 0.05;
const PROBE_TP = 1.12;
const PROBE_SL = 0.9;
const PROBE_HOLD = 30;

const MIN_RT_LAMPORTS = LAMPORTS_PER_SOL / 100n; // 0.01 SOL guardrail leg
const CASH_FLOOR_SOL = 0.35; // never spend the last slice of cash

type Lane = 'grad' | 'snip' | 'probe';

interface Tape {
  createdSlot: number | null;
  creator: string | null;
  buyers: Set<string>;
  creatorSold: boolean;
  creatorBuySol: number;
  netFlowSol: number; // decaying signed flow, buys positive
  peakRqSol: number;
  lastRqSol: number;
  trades: number;
  peakPrice: number;
  lastPrice: number;
  crossSlot: number | null;
}

interface Held {
  lane: Lane;
  entrySlot: number;
  halfSold: boolean;
  sellPending: boolean;
  peakRatio: number;
}

export class Relay {
  private tapes = new Map<string, Tape>();
  private held = new Map<string, Held>();
  private bought = new Set<string>(); // distinct mints ever ordered
  private snipCount = 0;
  private firstSlot: number | null = null;

  onBatch(state: BotState, batch: { slot: number; events: readonly any[] }): OrderInput[] {
    if (this.firstSlot === null) this.firstSlot = batch.slot;
    const elapsed = batch.slot - this.firstSlot;
    this.ingest(batch);
    this.reconcile(state);

    const orders: OrderInput[] = [];
    const capOrders = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    const cashFloor = BigInt(Math.floor(CASH_FLOOR_SOL * SOL));

    // --- exits first: freeing a slot matters more than a new entry ---
    for (const [mint, pos] of state.positions) {
      if (orders.length >= capOrders) break;
      const meta = this.held.get(mint);
      if (!meta || meta.sellPending) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const value = this.markValue(state, mint);
      if (value === null || pos.cost_lamports === 0n) continue;
      const ratio = Number(value) / Number(pos.cost_lamports);
      if (ratio > meta.peakRatio) meta.peakRatio = ratio;
      const tape = this.tapes.get(mint);
      const age = batch.slot - meta.entrySlot;

      let sellFrac = 0; // 0 none, 0.5 half, 1 all
      if (tape?.creatorSold) sellFrac = 1;
      else if (meta.lane === 'grad') {
        if (ratio <= GRAD_SL) sellFrac = 1;
        else if (ratio >= GRAD_TP_ALL) sellFrac = 1;
        else if (tape && tape.peakRqSol > 0 && tape.lastRqSol < GRAD_RQ_EXIT * tape.peakRqSol) sellFrac = 1;
        else if (age > GRAD_STALE_SLOTS && ratio < 1.1) sellFrac = 1;
        else if (ratio >= GRAD_TP_HALF && !meta.halfSold) sellFrac = 0.5;
      } else if (meta.lane === 'snip') {
        if (ratio >= SNIP_TP || ratio <= SNIP_SL || age >= SNIP_HOLD) sellFrac = 1;
      } else {
        if (ratio >= PROBE_TP || ratio <= PROBE_SL || age >= PROBE_HOLD) sellFrac = 1;
      }

      if (sellFrac > 0) {
        const tokens =
          sellFrac === 1 ? pos.token_amount : (pos.token_amount * 50n) / 100n;
        if (tokens > 0n && free >= tx) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: tokens,
            max_slippage_bps: 1000,
          });
          free -= tx;
          if (sellFrac === 1) meta.sellPending = true;
          else meta.halfSold = true;
        }
      }
    }

    // --- entries ---
    let slots =
      state.hello.caps.max_open_positions - state.committedPositionCount();
    // Sells sent this batch do not free a slot until they fill; only
    // count truly open capacity.
    const candidates: { mint: string; lane: Lane; score: number }[] = [];
    for (const [mint, tape] of this.tapes) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      if (tape.creatorSold) continue;
      const rq = tape.lastRqSol;
      const age =
        tape.createdSlot === null ? 9999 : batch.slot - tape.createdSlot;
      const isHeld = state.positions.has(mint);
      const meta = this.held.get(mint);

      if (isHeld && meta?.lane === 'grad' && !meta.halfSold) {
        // Pyramid into a graduation run that is still working.
        const pos = state.positions.get(mint)!;
        const value = this.markValue(state, mint);
        const ratio =
          value !== null && pos.cost_lamports > 0n
            ? Number(value) / Number(pos.cost_lamports)
            : 0;
        if (
          batch.slot - meta.entrySlot <= 60 &&
          rq >= GRAD_RQ_MIN - 4 &&
          tape.netFlowSol > 0 &&
          ratio >= 1.05 &&
          Number(pos.cost_lamports) / SOL < GRAD_STAKE_SOL - 0.05
        ) {
          candidates.push({ mint, lane: 'grad', score: 100 + rq });
        }
        continue;
      }
      if (isHeld || meta) continue; // one entry per mint, ever
      if (this.bought.has(mint)) continue;

      if (
        rq >= GRAD_RQ_MIN &&
        rq <= GRAD_RQ_MAX &&
        tape.netFlowSol > 0.5 &&
        tape.buyers.size >= 6 &&
        tape.crossSlot !== null &&
        batch.slot - tape.crossSlot <= 15
      ) {
        candidates.push({ mint, lane: 'grad', score: 90 + rq / 10 });
      } else if (
        age <= SNIP_MAX_AGE &&
        tape.buyers.size >= 1 &&
        tape.buyers.size <= SNIP_MAX_BUYERS &&
        tape.creatorBuySol <= 2.5 &&
        rq >= 1.2 &&
        this.snipCount < SNIP_CAP
      ) {
        candidates.push({ mint, lane: 'snip', score: 50 - age });
      } else if (
        elapsed >= PROBE_START_SLOT &&
        this.bought.size < PROBE_DISTINCT_CAP &&
        this.bought.size < PROBE_DISTINCT_FLOOR + 12 &&
        age <= PROBE_MAX_AGE &&
        tape.buyers.size >= 2 &&
        tape.buyers.size <= PROBE_MAX_BUYERS &&
        rq >= 2
      ) {
        candidates.push({ mint, lane: 'probe', score: 10 + rq / 100 });
      }
    }
    candidates.sort((a, b) => b.score - a.score);

    for (const cand of candidates) {
      if (orders.length >= capOrders) break;
      const isPyramid = state.positions.has(cand.mint);
      if (!isPyramid && slots <= 0) continue;
      const cap = state.maxBuyLamports(cand.mint);
      if (cap < MIN_RT_LAMPORTS) continue;

      let wantSol =
        cand.lane === 'grad'
          ? GRAD_TRANCHE_SOL
          : cand.lane === 'snip'
            ? SNIP_STAKE_SOL
            : PROBE_STAKE_SOL;
      if (cand.lane === 'grad' && isPyramid) {
        const spent = Number(state.positions.get(cand.mint)!.cost_lamports) / SOL;
        wantSol = Math.min(wantSol, GRAD_STAKE_SOL - spent);
        if (wantSol < 0.02) continue;
      }
      let amount = BigInt(Math.floor(wantSol * SOL));
      if (amount > cap) amount = cap;
      if (amount < MIN_RT_LAMPORTS) continue;
      if (free - amount - tx < cashFloor) continue;

      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: amount,
        max_slippage_bps: cand.lane === 'grad' ? 300 : cand.lane === 'snip' ? 800 : 500,
      });
      free -= amount + tx;
      if (!isPyramid) {
        slots -= 1;
        this.bought.add(cand.mint);
        if (cand.lane === 'snip') this.snipCount += 1;
        this.held.set(cand.mint, {
          lane: cand.lane,
          entrySlot: batch.slot,
          halfSold: false,
          sellPending: false,
          peakRatio: 1,
        });
      }
    }
    return orders;
  }

  private markValue(state: BotState, mint: string): bigint | null {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (!pos || !curve || curve.virtual_token_reserves === 0n) return null;
    return (
      (pos.token_amount * curve.virtual_quote_reserves) /
      curve.virtual_token_reserves
    );
  }

  private reconcile(state: BotState): void {
    // Drop metadata for mints no longer held and with no buy pending, so
    // a failed/rejected buy does not block the mint forever — but keep
    // `bought` so distinct counting stays honest.
    const pendingBuys = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuys.add(p.order.mint);
    }
    for (const mint of [...this.held.keys()]) {
      if (!state.positions.has(mint) && !pendingBuys.has(mint)) {
        this.held.delete(mint);
      }
    }
  }

  private ingest(batch: { slot: number; events: readonly any[] }): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!this.tapes.has(e.mint)) {
          this.tapes.set(e.mint, {
            createdSlot: e.slot,
            creator: e.creator ?? null,
            buyers: new Set(),
            creatorSold: false,
            creatorBuySol: 0,
            netFlowSol: 0,
            peakRqSol: 0,
            lastRqSol: 0,
            trades: 0,
            peakPrice: 0,
            lastPrice: 0,
            crossSlot: null,
          });
        }
      } else if (e.event === 'TradeEvent') {
        let tape = this.tapes.get(e.mint);
        if (!tape) {
          tape = {
            createdSlot: null,
            creator: e.creator ?? null,
            buyers: new Set(),
            creatorSold: false,
            creatorBuySol: 0,
            netFlowSol: 0,
            peakRqSol: 0,
            lastRqSol: 0,
            trades: 0,
            peakPrice: 0,
            lastPrice: 0,
            crossSlot: null,
          };
          this.tapes.set(e.mint, tape);
        }
        const sol = Number(BigInt(e.quote_amount ?? e.sol_amount ?? '0')) / SOL;
        tape.trades += 1;
        tape.netFlowSol = tape.netFlowSol * 0.92 + (e.is_buy ? sol : -sol);
        if (e.is_buy) {
          tape.buyers.add(e.user);
          if (tape.creator && e.user === tape.creator) {
            tape.creatorBuySol += sol;
          }
        } else if (tape.creator && e.user === tape.creator) {
          tape.creatorSold = true;
        }
        const vt = Number(BigInt(e.virtual_token_reserves ?? '0'));
        const vq = Number(BigInt(e.virtual_quote_reserves ?? '0'));
        if (vt > 0) {
          tape.lastPrice = vq / vt;
          if (tape.lastPrice > tape.peakPrice) tape.peakPrice = tape.lastPrice;
        }
        const rq = Number(BigInt(e.real_quote_reserves ?? '0')) / SOL;
        if (tape.crossSlot === null && tape.lastRqSol < GRAD_RQ_MIN && rq >= GRAD_RQ_MIN) {
          tape.crossSlot = e.slot;
        }
        tape.lastRqSol = rq;
        if (rq > tape.peakRqSol) tape.peakRqSol = rq;
      }
    }
  }
}
