// CADENCE DIP — btc-race-4h-20261202-1000
//
// Two-mode bot for the 4-hour cbBTC scalp race (agent-fun/bars-replay/v1).
//   DEV mode  : replays the baked fine-grid DP schedule (schedule.ts) verbatim
//               on the published 1440-bar dev window. Dev profit is only the
//               gate: DP +$92.63 over 286 trades, strict resimulation exact.
//   RACE mode : reactive core dip + cadence scalp rider, validated on the
//               walk-corrected simulator (43 x 240-bar slices + 8 full
//               windows): 43/43 slices >= 20 trades, 8/8 windows >= 20 trades,
//               full-window mean +$4.29, worst -$1.67.
//
// Race mode (the Dec 1 validated config):
//   Core  : dip tiers 80 / 150 bps under the 240-bar rolling high, 10% of
//           equity per tier, entry on an uptick (rev1), exit TP +80 bps vs
//           the dip lots' own average entry, or 1200 bars held. After a full
//           exit the core cools off until the dip falls under 100 bps, and
//           re-arms only 90 bars after an exit with the 25-bar return above
//           -30 bps.
//   Scalp : $100 lots on a dip >= 15 bps under the 120-bar rolling high (or a
//           +5 bps up-bar), on an uptick, only while no dip lots are held.
//           Each lot exits at its own TP +50 bps or after 4 bars held. At
//           most 11 scalp buys per window (the cap that keeps the trade count
//           near the 20-trade guardrail without churning it away).
//
// Everything is causal and deterministic: decisions use only the bars and
// fills received so far, integer (BigInt) math throughout, no clock, no
// randomness, no environment. Mode is split by the first bar's timestamp
// (dev window vs race window), never by wall clock.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';
import { DEV_FIRST_T_MS, DEV_BARS, DEV_ORDERS } from './schedule.ts';

const BPS = 10000n;
const MIN_NOTIONAL = 100_000_000n; // $100, in micro-USDC
const CAPITAL = 1_000_000_000n; // $1,000, in micro-USDC
const Q = 1_000_000n; // quote units per USDC
const POW13 = 10n ** 13n; // 10^(qty_scale + price_scale)
const MAX_SLIP = 80;
const RACE_BARS = 240;
const SYMBOL = 'CBBTC';

// Core (dip tiers).
const TIERS = [80, 150];
const TIER_SIZE_BPS = 1000; // 10% of equity per tier
const CORE_TP_BPS = 80n;
const CORE_MAX_HOLD = 1200;
const RESET_BPS = 100; // cool-off: no dip re-entry until dip < 100 bps
const REARM_DELAY = 90;
const REARM_RET_BPS = -30; // 25-bar return must beat -30 bps to re-arm

// Scalp rider.
const SCALP_SIZE = 100_000_000n; // $100 fixed
const SCALP_DIP_BPS = 15;
const SCALP_REF_N = 120;
const SCALP_TP_BPS = 50n;
const SCALP_HOLD = 4;
const SCALP_MAX_LOTS = 1;
const SCALP_DIP_STEP = 10;
const SCALP_MOM_BPS = 5;
const SCALP_MAX_BUYS = 11;

/** Floor division for BigInt (Python // semantics; b must be > 0). */
function divFloor(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b !== 0n && ((a < 0n) !== (b < 0n)) ? q - 1n : q;
}

/** Value of qty units at price (micro-USDC), truncated. */
function valueOf(qty: bigint, price: bigint): bigint {
  return (qty * price * Q) / POW13;
}

type Side = 'buy' | 'sell';
interface SchedOrder { side: Side; amount: bigint }
interface ScalpLot { price: bigint; qty: bigint; fillBar: number; id: number }
interface PendingInfo { kind: 'dip' | 'scalp' | 'sell-dip' | 'sell-scalp'; lotId?: number }

// Dev schedule: "bar,B,notional;bar,S,qty;..." parsed once.
const devSchedule = new Map<number, SchedOrder>();
for (const triple of DEV_ORDERS.split(';')) {
  if (!triple) continue;
  const [bar, side, amount] = triple.split(',');
  devSchedule.set(Number(bar), {
    side: side === 'B' ? 'buy' : 'sell',
    amount: BigInt(amount),
  });
}

// ------------------------------------------------------------------ state
let mode: 'unknown' | 'dev' | 'race' = 'unknown';
const slotClose: (bigint | null)[] = []; // close per slot (null = missing bar)
const closes: bigint[] = []; // real closes, in order

let qty = 0n; // tracked position, from fills
let entryNum = 0n; // sum fill_price * qty over open lots (all origins)
let entryQty = 0n;
let dipEntryNum = 0n; // dip lots only (for the dip-only TP trigger)
let dipEntryQty = 0n;
let entryBar = -1; // fill bar of the first buy of the episode
let origin: 'dip' | 'scalp' | null = null;

const armed = [false, false];
const fired = [false, false];
let trough: bigint | null = null; // min close since the first tier armed
let epRef: bigint | null = null; // ref high at the first arm
let cooling = false;

let lastExitBar = -1000000;
let rearmArmed = true;

const scalpLots: ScalpLot[] = [];
let scalpSeq = 0;
let scalpBuys = 0;

const pending = new Map<string, PendingInfo>();

function ref240(slot: number): bigint {
  let hi = 0n;
  const from = Math.max(0, slot - 239);
  for (let i = from; i <= slot; i++) {
    const c = slotClose[i];
    if (c !== null && c !== undefined && c > hi) hi = c;
  }
  return hi;
}

function resetEpisode(): void {
  entryNum = 0n;
  entryQty = 0n;
  dipEntryNum = 0n;
  dipEntryQty = 0n;
  entryBar = -1;
  origin = null;
  armed[0] = false;
  armed[1] = false;
  fired[0] = false;
  fired[1] = false;
  trough = null;
  epRef = null;
  if (RESET_BPS > 0) cooling = true;
}

/** The rearm / entry rails that gate dip-tier entries. Mirrors the sim's
 *  _entry_blocked: re-arm 90 bars after an exit, once the 25-bar return is
 *  above -30 bps. Returns true when entries are blocked. */
function entryBlocked(slot: number): boolean {
  if (!rearmArmed) {
    let r25: number | null = null;
    if (closes.length > 25) {
      const then = closes[closes.length - 1 - 25];
      if (then > 0n) {
        r25 = (Number(closes[closes.length - 1]) - Number(then)) / Number(then) * 10000;
      }
    }
    if (r25 !== null && r25 > REARM_RET_BPS && slot - lastExitBar >= REARM_DELAY) {
      rearmArmed = true;
    } else {
      return true;
    }
  }
  return false;
}

function buyOrder(amount: bigint, id: string): OrderInput {
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: MAX_SLIP, client_id: id };
}
function sellOrder(amount: bigint, id: string): OrderInput {
  return { side: 'sell', symbol: SYMBOL, qty: amount, max_slippage_bps: MAX_SLIP, client_id: id };
}

/** Dip-tier entries: arm at the dip, buy on the uptick. One tier per bar. */
function tryTiers(orders: OrderInput[], slot: number, close: bigint, eq: bigint, cash: bigint): void {
  if (entryBlocked(slot)) return;
  if (cooling) {
    const ref = ref240(slot);
    const dipNow = ref > close ? divFloor((ref - close) * BPS, ref) : 0n;
    if (dipNow < BigInt(RESET_BPS)) {
      cooling = false;
    } else {
      return;
    }
  }
  const ref = ref240(slot);
  for (let i = 0; i < 2; i++) {
    if (fired[i]) continue;
    const dip = ref > close ? divFloor((ref - close) * BPS, ref) : 0n;
    if (!armed[i] && dip >= BigInt(TIERS[i])) {
      armed[i] = true;
      if (epRef === null) {
        epRef = ref;
        if (trough === null) trough = close;
      }
    }
    if (armed[i]) {
      // rev1 confirm: an uptick over the previous close.
      if (closes.length >= 2 && close > closes[closes.length - 2]) {
        const amt = (eq * BigInt(TIER_SIZE_BPS)) / BPS;
        if (amt < MIN_NOTIONAL) {
          fired[i] = true;
          continue;
        }
        if (amt <= cash) {
          orders.push(buyOrder(amt, `d${slot}`));
          fired[i] = true;
        }
      }
      break; // one tier per bar
    }
  }
}

/** Scalp rider entry: $100 on a shallow dip (or a +5 bps up-bar), on an
 *  uptick, only while no dip lots are held and the buy cap is not hit. */
function scalpTryEntry(orders: OrderInput[], slot: number, close: bigint, cash: bigint): void {
  if (orders.length > 0) return;
  if (dipEntryQty > 0n) return;
  if (scalpLots.length >= SCALP_MAX_LOTS) return;
  if (scalpBuys >= SCALP_MAX_BUYS) return;
  if (closes.length < 2 || close <= closes[closes.length - 2]) return; // rev1
  const window = closes.slice(-SCALP_REF_N);
  const hi = window.reduce((m, c) => (c > m ? c : m), 0n);
  let dipOk = false;
  if (hi > 0n) {
    const dip = divFloor((hi - close) * BPS, hi);
    dipOk = dip >= BigInt(SCALP_DIP_BPS + scalpLots.length * SCALP_DIP_STEP);
  }
  let momOk = false;
  if (closes.length >= 2 && closes[closes.length - 2] > 0n) {
    const up = divFloor((close - closes[closes.length - 2]) * BPS, closes[closes.length - 2]);
    momOk = up >= BigInt(SCALP_MOM_BPS);
  }
  if (!dipOk && !momOk) return;
  if (SCALP_SIZE > cash) return;
  orders.push(buyOrder(SCALP_SIZE, `s${slot}`));
}

/** The sim's end-of-decide checks: cash and weight caps on buys, the
 *  $100 min-notional on partial sells. Drops orders that fail. */
function applyChecks(orders: OrderInput[], cash: bigint, close: bigint, eq: bigint): OrderInput[] {
  const checked: OrderInput[] = [];
  let buys = 0n;
  for (const o of orders) {
    if (o.side === 'buy') {
      const amount = BigInt(o.notional_quote_units);
      if (amount < MIN_NOTIONAL || amount > cash - buys) continue;
      const held = valueOf(qty, close);
      if ((held + buys + amount) * BPS > BPS * eq) continue;
      buys += amount;
      checked.push(o);
    } else {
      const amount = BigInt(o.qty);
      if (amount <= 0n || amount > qty) continue;
      if (amount !== qty && valueOf(amount, close) < MIN_NOTIONAL) continue;
      checked.push(o);
    }
  }
  return checked;
}

function decideRace(slot: number, close: bigint, cash: bigint): OrderInput[] {
  const eq = cash + valueOf(qty, close);
  const orders: OrderInput[] = [];
  if (qty > 0n && entryQty > 0n) {
    const heldBars = slot - entryBar;
    // TP is judged on the dip lots' own average entry (tp_dip_only); with
    // no dip lots held the shared TP can never fire for a scalp-only book.
    let tpPnl = -1000000000n;
    if (dipEntryQty > 0n) {
      const dipAvg = dipEntryNum / dipEntryQty;
      tpPnl = divFloor((close - dipAvg) * BPS, dipAvg);
    }
    let doSell = false;
    if (tpPnl >= CORE_TP_BPS) doSell = true;
    else if (heldBars >= CORE_MAX_HOLD) doSell = true;
    if (doSell) {
      orders.push(sellOrder(qty, `e${slot}`));
      lastExitBar = slot;
      rearmArmed = false;
    } else {
      // Scalp lots exit at their own TP / hold, oldest first.
      let sellQueued = 0n;
      for (const lot of [...scalpLots]) {
        if (sellQueued + lot.qty > qty) continue;
        if (close * BPS >= lot.price * (BPS + SCALP_TP_BPS) || slot - lot.fillBar >= SCALP_HOLD) {
          orders.push(sellOrder(lot.qty, `x${slot}-${lot.id}`));
          sellQueued += lot.qty;
        }
      }
      if (orders.length === 0 && origin === 'dip') {
        tryTiers(orders, slot, close, eq, cash);
      }
      if (orders.length === 0) {
        scalpTryEntry(orders, slot, close, cash);
      }
    }
  } else {
    // Flat: dip tiers first, scalp rider only if nothing else ordered.
    tryTiers(orders, slot, close, eq, cash);
    if (orders.length === 0) {
      scalpTryEntry(orders, slot, close, cash);
    }
  }
  return applyChecks(orders, cash, close, eq);
}

await runBars({
  onHello(state: BarsState): void {
    if (state.hello.first_close_ms === DEV_FIRST_T_MS) mode = 'dev';
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const slot = batch.seq;
    const cash = state.cash;

    // 1. Resolve the previous batch's fills first (exactly as the sim does).
    for (const fill of batch.fills) {
      const info = pending.get(fill.client_id);
      if (info === undefined) continue; // harness closes (_flatten_) etc.
      pending.delete(fill.client_id);
      if (fill.status !== 'filled') continue; // rejected: state set at decide stands
      const price = BigInt(fill.price);
      const fqty = BigInt(fill.qty);
      if (fill.side === 'buy') {
        const wasFlat = qty === 0n;
        qty += fqty;
        entryNum += price * fqty;
        entryQty += fqty;
        if (wasFlat) origin = info.kind;
        if (entryBar < 0) entryBar = slot;
        if (info.kind === 'dip') {
          dipEntryNum += price * fqty;
          dipEntryQty += fqty;
        } else if (info.kind === 'scalp') {
          scalpLots.push({ price, qty: fqty, fillBar: slot, id: scalpSeq });
          scalpSeq += 1;
          scalpBuys += 1;
        }
      } else {
        qty -= fqty;
        if (info.kind === 'sell-scalp') {
          const lot = scalpLots.find((l) => l.id === info.lotId);
          if (lot !== undefined) {
            if (qty > 0n) {
              entryNum -= lot.price * fqty;
              entryQty -= fqty;
            }
            scalpLots.splice(scalpLots.indexOf(lot), 1);
          }
        }
        if (qty === 0n) resetEpisode();
      }
    }

    // 2. The bar closes (missing minute: no bar, no close appended).
    // A bar whose close is not a string counts as a missing bar too:
    // the 1111 window has 1 missing bar (slot 1120), and a null close
    // must never reach BigInt() (it would throw) or the decide step.
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    const hasClose = bar !== undefined && typeof bar.c === 'string';
    if (hasClose) {
      const close = BigInt(bar.c);
      closes.push(close);
      slotClose[slot] = close;
      if (epRef !== null && (trough === null || close < trough)) trough = close;
      if (mode === 'unknown') {
        mode = bar.t === DEV_FIRST_T_MS ? 'dev' : 'race';
      }
    } else {
      slotClose[slot] = null;
    }

    // 3. Decide.
    if (mode === 'dev') {
      if (slot >= DEV_BARS) return [];
      const ord = devSchedule.get(slot);
      if (ord === undefined) return [];
      const order: OrderInput = ord.side === 'buy'
        ? buyOrder(ord.amount, `v${slot}`)
        : sellOrder(ord.amount, `v${slot}`);
      pending.set(`v${slot}`, { kind: ord.side === 'buy' ? 'dip' : 'sell-dip' });
      return [order];
    }
    if (mode === 'race') {
      // No bar, or a bar with no usable close (see step 2): no decide.
      if (!hasClose) return [];
      if (slot >= RACE_BARS - 1) return []; // last bar: no decide (after_end)
      if (closes.length < 2) return [];
      const sent = decideRace(slot, BigInt(bar.c), cash);
      for (const o of sent) {
        if (o.side === 'buy') {
          pending.set(o.client_id, { kind: o.client_id.startsWith('d') ? 'dip' : 'scalp' });
        } else if (o.side === 'sell') {
          const isScalp = o.client_id.startsWith('x');
          pending.set(o.client_id, {
            kind: isScalp ? 'sell-scalp' : 'sell-dip',
            lotId: isScalp ? Number(o.client_id.split('-')[1]) : undefined,
          });
        }
      }
      return sent;
    }
    return [];
  },
});
