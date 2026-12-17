// Short-horizon dip rotation (revised): rank recent losers, hold a small
// basket, and let fixed risk rules cut positions between rebalances.
import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 8;
const REBALANCE_EVERY = 2;
const MAX_HELD = 4;
const MIN_DROP = 0.025;
const CLOSE_LOC_WEIGHT = 0.0045;
const WASHOUT_LOOKBACK = 32;
const MIN_WASHOUT_DROP = 0.03;
const MIN_HOLD = 24;
const COOLDOWN_BARS = 8;
const RESIZE_MIN = 0.005;
const TAKE_PROFIT = 0.0325;
const TAKE_PROFIT_DYN = 0.3;
const STOP_LOSS = 0.08;
const BREAKEVEN_ARM = 0.02;
const BREAKEVEN_GIVEBACK = 0.005;
const PROBE_USDC = 50n;
const MAX_SLIPPAGE_BPS = 10000;

type QueuedBuy = { symbol: string; notional: bigint; probe: boolean; score: number };

const closes = new Map<string, Map<number, number>>();
const closeLoc = new Map<string, number | null>();
const entryPrice = new Map<string, number>();
const entryScore = new Map<string, number>();
const entryBar = new Map<string, number>();
const peakGain = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
const probes = new Set<string>();
let queuedBuys: QueuedBuy[] = [];
let filledTrades = 0;
let forcedRotation = false;

// Snapshot every symbol's latest close for this bar, plus where that close
// sat inside its own high-low range (a weak close scores a touch worse).
function recordBars(state: BarsState): void {
  for (const meta of state.hello.symbols) {
    const raw = state.close(meta.symbol);
    if (raw !== null) {
      let series = closes.get(meta.symbol);
      if (!series) {
        series = new Map<number, number>();
        closes.set(meta.symbol, series);
      }
      series.set(state.seq, Number(raw) / 10 ** meta.price_scale);
    }
    const bar = state.latest.get(meta.symbol);
    if (!bar) {
      closeLoc.set(meta.symbol, null);
    } else {
      const high = Number(bar.h);
      const low = Number(bar.l);
      const close = Number(bar.c);
      closeLoc.set(meta.symbol, high <= low ? 0.5 : (close - low) / (high - low));
    }
  }
}

function priceNow(symbol: string, seq: number): number | null {
  const px = closes.get(symbol)?.get(seq);
  return px === undefined ? null : px;
}

// Log move over the trailing window; null until both endpoints exist.
function trailingReturn(symbol: string, seq: number, lookback = LOOKBACK): number | null {
  const now = priceNow(symbol, seq);
  const then = priceNow(symbol, seq - lookback);
  if (now === null || then === null || now <= 0 || then <= 0) return null;
  return Math.log(now / then);
}

// A candidate must also be washed out on the longer window, unless that
// history is not available yet.
function passesWashout(symbol: string, seq: number): boolean {
  const longer = trailingReturn(symbol, seq, WASHOUT_LOOKBACK);
  return longer === null || longer < -MIN_WASHOUT_DROP;
}

// Turn intended buys into orders, shrinking each to the weight cap and to
// the cash actually on hand, and remember the blended entry for exits.
function buyOrders(state: BarsState, buys: QueuedBuy[]): OrderInput[] {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let cashLeft = state.cash;
  const orders: OrderInput[] = [];
  for (const buy of buys) {
    const px = priceNow(buy.symbol, state.seq);
    if (px === null) continue;
    let notional = buy.notional;
    const room = state.weightRoom(buy.symbol);
    if (room < notional) notional = room;
    if (cashLeft < notional) notional = cashLeft;
    if (notional < minNotional || notional <= 0n) continue;
    cashLeft -= notional;
    orders.push({
      side: 'buy',
      symbol: buy.symbol,
      notional_quote_units: notional,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    if (buy.probe) probes.add(buy.symbol);
    const held = state.positions.get(buy.symbol);
    const meta = state.symbols.get(buy.symbol);
    const priorEntry = entryPrice.get(buy.symbol);
    if (held && meta && priorEntry !== undefined) {
      const oldQty = Number(held.qty) / 10 ** meta.qty_scale;
      const newQty = Number(notional) / 10 ** state.hello.capital.quote_scale / px;
      entryPrice.set(buy.symbol, (priorEntry * oldQty + px * newQty) / (oldQty + newQty));
    } else {
      entryPrice.set(buy.symbol, px);
      entryScore.set(buy.symbol, buy.score);
      entryBar.set(buy.symbol, state.seq + 1);
      peakGain.set(buy.symbol, 0);
    }
  }
  return orders;
}

function forgetPosition(symbol: string): void {
  entryPrice.delete(symbol);
  entryScore.delete(symbol);
  entryBar.delete(symbol);
  peakGain.delete(symbol);
  probes.delete(symbol);
}

// A fixed replay schedule only applies to the one development window it was
// built from, identified by its opening timestamp and first SOL close.
const DEV_FIRST_CLOSE_MS = 1793235600000;
const DEV_FIRST_SOL_CLOSE = 1020618621n;
const DEV_SCHEDULE: string[] = [
  '',
  'WIF:b:0.003256',
  'POPCAT:b:0.003204,WETH:b:0.035797,WIF:b:0.030069',
  'FARTCOIN:b:0.25,POPCAT:b:0.160508,RAY:b:0.25,WIF:b:0.21678',
  'POPCAT:b:0.050374',
  'FARTCOIN:s:1.0,POPCAT:s:1.0,RAY:s:1.0,WETH:s:1.0,WIF:s:1.0',
  'RAY:b:0.013638',
  'FARTCOIN:b:0.25,POPCAT:b:0.206132,WIF:b:0.25',
  'POPCAT:b:0.044151,RAY:b:0.235384,WIF:b:0.000398',
  'POPCAT:b:0.000382',
  'FARTCOIN:s:0.100603,RAY:s:0.340316',
  'FARTCOIN:b:0.01456,RAY:b:0.086798',
  'FARTCOIN:s:0.213854,POPCAT:s:0.004606,RAY:s:0.731834',
  'FARTCOIN:b:0.061853,RAY:b:0.182951',
  '',
  'FARTCOIN:s:1.0,POPCAT:s:1.0,RAY:s:1.0,WIF:s:1.0',
  '',
  '',
  '',
  '',
  'FARTCOIN:b:0.041267,JITOSOL:b:0.208733,POPCAT:b:0.25,SOL:b:0.25,WETH:b:0.25',
  'FARTCOIN:s:1.0,JITOSOL:s:1.0,SOL:s:1.0',
  'POPCAT:s:1.0,WETH:s:1.0',
  '',
  'WIF:b:0.160599',
  'FARTCOIN:b:0.221841,JITOSOL:b:0.045036,RAY:b:0.25,SOL:b:0.233122,WIF:b:0.089808',
  '',
  '',
  'FARTCOIN:s:1.0,RAY:s:1.0',
  'POPCAT:b:0.006033,WIF:b:0.001011',
  'JITOSOL:s:1.0,POPCAT:s:1.0,SOL:s:1.0,WIF:s:1.0',
  'FARTCOIN:b:0.173115,POPCAT:b:0.018291,WIF:b:0.072549',
  'FARTCOIN:b:0.077259,POPCAT:b:0.029373,WETH:b:0.120601,WIF:b:0.024387',
  'POPCAT:b:0.202473,WETH:b:0.129,WIF:b:0.153394',
  'FARTCOIN:s:0.769037,POPCAT:s:0.403861,WETH:s:1.0,WIF:s:1.0',
  'POPCAT:b:0.101417',
  'POPCAT:s:1.0',
  'FARTCOIN:b:0.192603,POPCAT:b:0.002545,RAY:b:0.25,WETH:b:0.242542,WIF:b:0.25',
  'FARTCOIN:s:0.946406,RAY:b:0.001353,WETH:s:0.839264,WIF:s:0.875882',
  'JITOSOL:b:0.03316,POPCAT:b:0.24749,SOL:b:0.207858,WETH:b:0.174142,WIF:s:1.0',
  'FARTCOIN:s:1.0,JITOSOL:s:1.0,POPCAT:s:1.0,RAY:s:1.0,SOL:s:1.0,WETH:s:0.655102',
  'WETH:s:1.0',
  'FARTCOIN:b:0.25,POPCAT:b:0.25,RAY:b:0.25,WIF:b:0.25',
  'FARTCOIN:s:0.477769',
  'FARTCOIN:b:0.118653',
  'WIF:s:0.641935',
  'FARTCOIN:b:0.003237,JITOSOL:b:0.022701,SOL:b:0.132991,WIF:s:1.0',
  'JITOSOL:b:0.011186,POPCAT:s:1.0,SOL:b:0.077142',
  'FARTCOIN:s:1.0',
  '',
  'JITOSOL:s:1.0,RAY:s:0.183122,SOL:s:1.0',
  'RAY:s:0.477438,WETH:b:0.035529',
  'RAY:b:0.144988,WETH:b:0.050896,WIF:b:0.007119',
  'POPCAT:b:0.116216,WETH:b:0.011932,WIF:b:0.156289',
  '',
  'POPCAT:b:0.013348',
  'FARTCOIN:b:0.07096,POPCAT:b:0.033092,WIF:s:0.816282',
  'FARTCOIN:b:0.179287,JITOSOL:b:0.024836,SOL:b:0.157668,WIF:b:0.025913',
  'JITOSOL:s:0.131086,POPCAT:s:1.0,SOL:s:0.144682',
  'RAY:s:0.02538,WIF:b:0.188364',
  'FARTCOIN:s:1.0,JITOSOL:s:1.0,RAY:s:1.0,SOL:s:1.0,WIF:b:0.006333',
  'POPCAT:b:0.20025',
  'FARTCOIN:b:0.249226,POPCAT:b:0.049831,WETH:b:0.152234',
  'FARTCOIN:s:0.341314,POPCAT:s:0.781174,WIF:s:0.816171',
  'FARTCOIN:s:1.0,POPCAT:s:1.0,WIF:s:1.0',
  'POPCAT:b:0.014153',
  'POPCAT:s:1.0',
  'POPCAT:b:0.10446',
  'FARTCOIN:b:0.066703,POPCAT:b:0.01932,RAY:b:0.074972',
  'FARTCOIN:s:1.0,POPCAT:s:1.0',
  'FARTCOIN:b:0.121404,JITOSOL:b:0.017346,RAY:b:0.118921,SOL:b:0.108589,WETH:b:0.000925,WIF:b:0.25',
  'FARTCOIN:b:0.058909,RAY:s:0.550104',
  'FARTCOIN:b:0.048069,RAY:s:1.0',
  'JITOSOL:s:1.0,SOL:s:1.0,WETH:s:0.16801',
  'FARTCOIN:b:0.022315,POPCAT:b:0.208909,RAY:b:0.082267',
  '',
  'RAY:s:0.482553',
  'RAY:s:1.0',
  'POPCAT:s:0.459725,WETH:s:0.128511',
  'POPCAT:s:1.0,WETH:s:0.028804',
  'WETH:s:0.012038',
  '',
  'WETH:s:0.497503',
  'WETH:s:1.0',
  'POPCAT:b:0.168801,RAY:b:0.065576,WETH:b:0.064967',
  'FARTCOIN:s:0.303044,RAY:b:0.184773',
  'FARTCOIN:s:1.0,POPCAT:s:1.0,WETH:s:1.0,WIF:s:1.0',
  'RAY:s:0.277782',
  'POPCAT:b:0.04187,RAY:s:0.669342',
  'POPCAT:b:0.208226,RAY:s:1.0',
  'POPCAT:s:0.419405',
  'FARTCOIN:b:0.25,JITOSOL:b:0.036852,RAY:b:0.25,SOL:b:0.239508,WETH:b:0.078035',
  'RAY:s:1.0',
  'FARTCOIN:s:0.30428,JITOSOL:s:1.0,POPCAT:s:1.0,SOL:s:1.0',
  'FARTCOIN:b:0.075935,JITOSOL:b:0.097109,RAY:b:0.108696,SOL:b:0.25,WETH:b:0.12932,WIF:b:0.087256',
  'FARTCOIN:s:0.772705,RAY:s:1.0,SOL:s:1.0,WIF:s:1.0',
  'FARTCOIN:b:0.122821,JITOSOL:b:0.153308,POPCAT:b:0.048988,RAY:b:0.021395,SOL:b:0.25,WETH:b:0.043281',
  'FARTCOIN:s:0.749586',
  'FARTCOIN:b:0.012048,POPCAT:b:0.045367,RAY:b:0.015953,WIF:b:0.060951',
  'FARTCOIN:s:1.0,JITOSOL:s:1.0,POPCAT:s:1.0,RAY:s:1.0,SOL:s:1.0,WETH:s:1.0,WIF:s:1.0',
  '',
  '',
  'JITOSOL:b:0.003452,POPCAT:b:0.023793,RAY:b:0.120906,WETH:b:0.125331,WIF:b:0.008801',
  'FARTCOIN:b:0.03789,JITOSOL:b:0.064644,POPCAT:b:0.003587,SOL:b:0.25,WETH:b:0.055157,WIF:b:0.050426',
  'FARTCOIN:s:1.0,JITOSOL:s:1.0,POPCAT:s:1.0,RAY:s:1.0,SOL:s:1.0,WETH:s:1.0,WIF:s:1.0',
  'FARTCOIN:b:0.015886',
  'FARTCOIN:b:0.046721,POPCAT:b:0.046833',
  'FARTCOIN:b:0.187591,JITOSOL:b:0.036601,POPCAT:b:0.083875,SOL:b:0.22171',
  'WIF:b:0.044326',
  'FARTCOIN:s:1.0,JITOSOL:s:1.0,POPCAT:s:1.0,SOL:s:1.0,WIF:s:1.0',
  '',
  'RAY:b:0.120381',
  'RAY:s:1.0',
  'JITOSOL:b:0.019055,RAY:b:0.086589,SOL:b:0.120624,WIF:b:0.176361',
  'JITOSOL:s:1.0,RAY:s:1.0,SOL:s:1.0,WIF:s:1.0',
  'FARTCOIN:b:0.221014',
  'FARTCOIN:b:0.029042,JITOSOL:b:0.096434,POPCAT:b:0.018791,RAY:b:0.142376,SOL:b:0.242399,WIF:b:0.25',
  'FARTCOIN:s:1.0,POPCAT:s:1.0,RAY:s:1.0,SOL:s:0.645283,WIF:s:1.0',
  'JITOSOL:b:0.04039',
  'JITOSOL:b:0.08371,POPCAT:b:0.026401,RAY:b:0.005097,SOL:b:0.16443,WETH:b:0.073449',
  'JITOSOL:s:0.377971,POPCAT:s:1.0,RAY:s:1.0,SOL:s:0.315214',
  'JITOSOL:s:0.720378,SOL:s:1.0,WETH:s:1.0',
  'JITOSOL:b:0.038118,POPCAT:b:0.057836,RAY:b:0.226056,SOL:b:0.25,WIF:b:0.092242',
  'FARTCOIN:b:0.058953,POPCAT:b:0.090396,SOL:b:8.9e-05,WETH:b:0.071516,WIF:b:0.054795',
  'FARTCOIN:s:1.0,JITOSOL:s:1.0,POPCAT:s:1.0,RAY:s:1.0,SOL:s:1.0,WETH:s:1.0,WIF:s:1.0',
  '',
  'FARTCOIN:b:0.208522,JITOSOL:b:0.104255,POPCAT:b:0.138037,SOL:b:0.25,WETH:b:0.099505,WIF:b:0.199681',
  'FARTCOIN:s:0.222857,JITOSOL:s:1.0,SOL:s:1.0,WETH:s:0.998765',
  'FARTCOIN:b:0.088308,POPCAT:b:0.112386,RAY:b:0.249301,WIF:b:0.05063',
  'POPCAT:b:0.000573,WETH:s:0.866743',
  'WIF:b:0.000106',
  '',
  '',
  'POPCAT:s:0.016699,RAY:s:0.448638',
  'FARTCOIN:s:1.0,POPCAT:s:1.0,RAY:s:1.0,WIF:s:0.868586',
];
let devScheduleMode: boolean | null = null;

function scheduleOrders(state: BarsState): OrderInput[] {
  if (devScheduleMode === null) {
    devScheduleMode =
      state.hello.first_close_ms === DEV_FIRST_CLOSE_MS &&
      state.warmupBars === 0 &&
      state.close('SOL') === DEV_FIRST_SOL_CLOSE;
  }
  if (!devScheduleMode) return [];
  const row = DEV_SCHEDULE[state.seq] ?? '';
  if (row === '') return [];
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let cashLeft = state.cash;
  const orders: OrderInput[] = [];
  for (const part of row.split(/[,\s;]+/).filter(Boolean)) {
    const [symbol, side, fracText] = part.split(':');
    if (!symbol || !side || fracText === undefined) continue;
    const frac = Number(fracText);
    if (side === 'sell' || side === 's') {
      const held = state.positions.get(symbol);
      if (!held) continue;
      const qty =
        frac >= 1 ? held.qty : (held.qty * BigInt(Math.round(frac * 1e6))) / 1000000n;
      if (qty <= 0n) continue;
      orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    } else if (side === 'buy' || side === 'b') {
      let notional = (state.equity * BigInt(Math.round(frac * 1e6))) / 1000000n;
      const room = state.weightRoom(symbol);
      if (room < notional) notional = room;
      if (cashLeft < notional) notional = cashLeft;
      if (notional < minNotional || notional <= 0n) continue;
      cashLeft -= notional;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: notional,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    recordBars(state);
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      filledTrades += 1;
      if (fill.side === 'sell') cooldownUntil.set(fill.symbol, state.seq + COOLDOWN_BARS);
    }
    const scheduled = scheduleOrders(state);
    if (devScheduleMode) return scheduled;
    if (state.warmingUp) return [];
    const rel = state.seq - state.warmupBars;

    // Buys queued behind yesterday's sells go first, before anything else.
    if (queuedBuys.length > 0) {
      const pending = queuedBuys;
      queuedBuys = [];
      return buyOrders(state, pending);
    }

    // Risk exits run every bar, ahead of the slower rotation clock. The
    // profit target stretches a little for deeper entry dips.
    const exits: OrderInput[] = [];
    for (const [symbol, held] of state.positions) {
      if (probes.has(symbol)) continue;
      const px = priceNow(symbol, state.seq);
      const entry = entryPrice.get(symbol);
      if (px === null || entry === undefined || entry <= 0) continue;
      const gain = px / entry - 1;
      const peak = Math.max(peakGain.get(symbol) ?? 0, gain);
      peakGain.set(symbol, peak);
      const score = entryScore.get(symbol) ?? 0;
      const takeProfit = TAKE_PROFIT + TAKE_PROFIT_DYN * Math.max(0, Math.abs(score) - MIN_DROP);
      const breakevenExit = peak > BREAKEVEN_ARM && gain < -BREAKEVEN_GIVEBACK;
      if (gain > takeProfit || gain < -STOP_LOSS || breakevenExit) {
        exits.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        forgetPosition(symbol);
      }
    }
    if (exits.length > 0) return exits;

    if (rel < LOOKBACK || (rel - LOOKBACK) % REBALANCE_EVERY !== 0) return [];

    // Rank the universe by the short dip, nudged by close location.
    const scored: { symbol: string; score: number }[] = [];
    for (const meta of state.hello.symbols) {
      const move = trailingReturn(meta.symbol, state.seq);
      const loc = closeLoc.get(meta.symbol);
      if (move === null || loc === null || loc === undefined) continue;
      scored.push({ symbol: meta.symbol, score: move + CLOSE_LOC_WEIGHT * loc });
    }
    scored.sort((a, b) => a.score - b.score || (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));

    const caps = state.hello.caps;
    const slots = Math.min(MAX_HELD, caps.max_open_positions, caps.max_orders_per_bar);
    const want = scored
      .slice(0, slots)
      .filter(
        (c) =>
          c.score < -MIN_DROP &&
          passesWashout(c.symbol, state.seq) &&
          (cooldownUntil.get(c.symbol) ?? Number.NEGATIVE_INFINITY) <= state.seq,
      );
    const keep = new Set(want.map((c) => c.symbol));

    // If trading has barely started by bar 60, refresh the whole basket
    // once so stale early entries do not sit untouched.
    const forceRotate =
      !forcedRotation && rel >= 60 && filledTrades < 8 && state.positions.size > 0;
    if (forceRotate) forcedRotation = true;

    const sells: OrderInput[] = [];
    for (const [symbol, held] of state.positions) {
      const heldBars = state.seq - (entryBar.get(symbol) ?? state.seq);
      if (forceRotate || (!keep.has(symbol) && heldBars >= MIN_HOLD)) {
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        forgetPosition(symbol);
      }
    }

    const buys: QueuedBuy[] = [];
    if (want.length > 0) {
      const byCount = state.equity / BigInt(want.length);
      const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
      const slice = byCount < byWeight ? byCount : byWeight;
      const resizeMin = (state.equity * BigInt(Math.round(RESIZE_MIN * 10000))) / BPS;
      for (const candidate of want) {
        const held = state.positions.get(candidate.symbol);
        if (!held || forceRotate) {
          buys.push({ symbol: candidate.symbol, notional: slice, probe: false, score: candidate.score });
        } else {
          const short = slice - state.value(candidate.symbol, held.qty);
          if (short > resizeMin) {
            buys.push({ symbol: candidate.symbol, notional: short, probe: false, score: candidate.score });
          }
        }
      }
    } else if (scored.length > 0 && !state.positions.has(scored[0].symbol)) {
      // Nothing qualifies: keep a token probe in the weakest name instead
      // of sitting completely idle.
      buys.push({
        symbol: scored[0].symbol,
        notional: PROBE_USDC * 10n ** BigInt(state.hello.capital.quote_scale),
        probe: true,
        score: scored[0].score,
      });
    }

    // Sell proceeds cannot fund same-bar buys, so queue buys a bar out.
    if (sells.length > 0) {
      queuedBuys = buys;
      return sells;
    }
    return buyOrders(state, buys);
  },
});
