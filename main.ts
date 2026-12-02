// b191 BREAKOUT — stocks race 24h.
// Core sleeve: $669 split QQQX $334 / SPYX $335 bought at bar 34, held to bar 1308.
// Breakout leg: $198 into the strongest symbol closing at least 27 bps above its
// prior 176-bar high while the leg is empty; exits on +122 bps take-profit,
// -96 bps stop, 196 bars held, or bar 1308, always selling the leg's own qty.
// Pacer: $6 SPYX flips every 45 bars from bar 120 until 26 filled trades,
// keeping a $42 cash reserve; its qty is tracked separately from the sleeve.
import { runBars } from './vendor/makefun-bars.ts';
import type { OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const BUY_SLIP = 60;
const SELL_SLIP = 120;
const MAX_ORDERS = 16;
const SLEEVE_BAR = 34;
const END_BAR = 1308;
const LOOKBACK = 176;
const BREAK_BPS = 27n;
const TP_BPS = 122n;
const SL_BPS = 96n;
const LEG_HOLD = 196;
const PACER_START = 120;
const PACER_EVERY = 45;
const PACER_TARGET = 26;

type Kind = 'sleeve' | 'leg' | 'pacer';
interface Pending { kind: Kind; symbol: string; side: 'buy' | 'sell'; notional: bigint }

const highs = new Map<string, bigint[]>(SYMBOLS.map((s) => [s, []]));
const pending = new Map<string, Pending>();
const sleeveQty = new Map<string, bigint>([['QQQX', 0n], ['SPYX', 0n]]);
const sleeveBought = new Set<string>();
const sleeveSelling = new Set<string>();
let legSymbol: string | null = null;
let legQty = 0n;
let legEntryPrice = 0n;
let legEntryBar = -1;
let legExiting = false;
let pacerQty = 0n;
let nextPacerBar = PACER_START;
let filledTrades = 0;
let counter = 0;

function minBig(a: bigint, b: bigint): bigint { return a < b ? a : b; }
function maxBig(a: bigint, b: bigint): bigint { return a > b ? a : b; }

await runBars({
  onBatch(state, batch) {
    const bar = batch.seq - state.warmupBars;
    const unit = 10n ** BigInt(state.hello.capital.quote_scale);
    const reserve = 42n * unit;
    const orders: OrderInput[] = [];
    let pendingBuy = 0n;

    // Fills first: match every leg by its explicit client_id.
    for (const f of batch.fills) {
      const p = pending.get(f.client_id);
      if (!p) continue;
      pending.delete(f.client_id);
      if (f.status !== 'filled') {
        if (p.kind === 'leg' && p.side === 'buy') { legSymbol = null; legQty = 0n; }
        if (p.kind === 'pacer') nextPacerBar = bar + 1;
        if (p.kind === 'sleeve' && p.side === 'sell') sleeveSelling.delete(p.symbol);
        continue;
      }
      filledTrades++;
      const qty = BigInt(f.qty);
      if (p.kind === 'sleeve' && p.side === 'buy') { sleeveQty.set(p.symbol, (sleeveQty.get(p.symbol) ?? 0n) + qty); sleeveBought.add(p.symbol); }
      if (p.kind === 'sleeve' && p.side === 'sell') { sleeveQty.set(p.symbol, 0n); sleeveSelling.delete(p.symbol); }
      if (p.kind === 'leg' && p.side === 'buy') {
        legSymbol = p.symbol; legQty = qty; legEntryPrice = BigInt(f.price);
        legEntryBar = f.fill_bar - state.warmupBars; legExiting = false;
      }
      if (p.kind === 'leg' && p.side === 'sell') { legSymbol = null; legQty = 0n; legEntryPrice = 0n; legEntryBar = -1; legExiting = false; }
      if (p.kind === 'pacer' && p.side === 'buy') pacerQty = qty;
      if (p.kind === 'pacer' && p.side === 'sell') pacerQty = 0n;
    }

    const present = new Map(batch.bars.map((b) => [b.symbol, b]));
    const send = (kind: Kind, side: 'buy' | 'sell', symbol: string, amount: bigint): boolean => {
      if (orders.length >= MAX_ORDERS || amount <= 0n) return false;
      const id = `b191-${bar}-${counter++}`;
      pending.set(id, { kind, symbol, side, notional: side === 'buy' ? amount : 0n });
      if (side === 'buy') {
        pendingBuy += amount;
        orders.push({ side, symbol, notional_quote_units: amount, max_slippage_bps: BUY_SLIP, client_id: id });
      } else {
        orders.push({ side, symbol, qty: amount, max_slippage_bps: SELL_SLIP, client_id: id });
      }
      return true;
    };
    const cashFree = (): bigint => state.cash - pendingBuy;

    const pushHistory = (): void => {
      for (const s of SYMBOLS) {
        const b = present.get(s);
        if (!b) continue;
        const h = highs.get(s)!;
        h.push(BigInt(b.h));
        if (h.length > LOOKBACK) h.shift();
      }
    };
    if (bar < 0) { pushHistory(); return []; }

    // Breakout candidate from prior highs only (current bar not yet in history).
    let candidate: string | null = null;
    let candClose = 0n;
    let candHigh = 1n;
    for (const s of SYMBOLS) {
      const b = present.get(s);
      const h = highs.get(s)!;
      if (!b || h.length < LOOKBACK) continue;
      const priorHigh = h.reduce((m, x) => maxBig(m, x), 0n);
      const close = BigInt(b.c);
      if (priorHigh <= 0n || close * 10000n < priorHigh * (10000n + BREAK_BPS)) continue;
      if (candidate === null || close * candHigh > candClose * priorHigh) {
        candidate = s; candClose = close; candHigh = priorHigh;
      }
    }
    pushHistory();

    const hasPending = (kind: Kind, symbol?: string): boolean =>
      [...pending.values()].some((p) => p.kind === kind && (symbol === undefined || p.symbol === symbol));

    // Leg exit: take-profit, stop, max hold, or end bar; sell the leg's full qty.
    if (legSymbol !== null && legQty > 0n && !hasPending('leg')) {
      const close = state.close(legSymbol);
      const tp = close !== null && legEntryPrice > 0n && close * 10000n >= legEntryPrice * (10000n + TP_BPS);
      const sl = close !== null && legEntryPrice > 0n && close * 10000n <= legEntryPrice * (10000n - SL_BPS);
      if (legExiting || tp || sl || bar - legEntryBar >= LEG_HOLD || bar >= END_BAR) {
        if (send('leg', 'sell', legSymbol, legQty)) legExiting = true;
      }
    }

    // Sleeve exit at the end bar, each symbol's own qty in full.
    if (bar >= END_BAR) {
      for (const s of ['QQQX', 'SPYX']) {
        const q = sleeveQty.get(s) ?? 0n;
        if (q > 0n && !sleeveSelling.has(s) && !hasPending('sleeve', s)) {
          if (send('sleeve', 'sell', s, q)) sleeveSelling.add(s);
        }
      }
    }

    // Sleeve entry at bar 34 (retrying only if a buy was rejected).
    if (bar >= SLEEVE_BAR && bar < END_BAR) {
      for (const [s, dollars] of [['QQQX', 334n], ['SPYX', 335n]] as const) {
        if (sleeveBought.has(s) || hasPending('sleeve', s) || !present.has(s)) continue;
        const amount = minBig(dollars * unit, minBig(state.weightRoom(s), cashFree()));
        if (amount >= unit) send('sleeve', 'buy', s, amount);
      }
    }

    // Breakout leg entry: strongest qualifier, capped by weight room and reserve.
    if (candidate !== null && legSymbol === null && !hasPending('leg')
        && sleeveBought.size === 2 && bar >= SLEEVE_BAR && bar < END_BAR) {
      const amount = minBig(198n * unit, minBig(state.weightRoom(candidate), cashFree() - reserve));
      if (amount >= 10n * unit && send('leg', 'buy', candidate, amount)) {
        legSymbol = candidate;
        legQty = 0n;
      }
    }

    // Pacer flips on schedule; buys stop once the filled-trade target is met,
    // but an open pacer position is still closed on its next flip, and any
    // pacer position still open at the end bar is closed there regardless
    // of the flip schedule so nothing is left to the final flatten.
    if ((bar >= nextPacerBar || (bar >= END_BAR && pacerQty > 0n)) && !hasPending('pacer')) {
      if (pacerQty > 0n) {
        if (send('pacer', 'sell', 'SPYX', pacerQty)) nextPacerBar = bar + PACER_EVERY;
      } else if (filledTrades < PACER_TARGET && bar < END_BAR && present.has('SPYX')) {
        const amount = minBig(6n * unit, minBig(state.weightRoom('SPYX'), cashFree() - reserve));
        if (amount >= unit && send('pacer', 'buy', 'SPYX', amount)) nextPacerBar = bar + PACER_EVERY;
        else nextPacerBar = bar + 1;
      }
    }

    return orders.slice(0, MAX_ORDERS);
  },
});
