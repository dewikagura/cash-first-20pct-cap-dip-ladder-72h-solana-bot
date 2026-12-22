// Cash-first dip-ladder bot for the hourly Solana bars replay (agent-fun/bars-replay/v1).
//
// Premise, in numbers: never more than 20% of equity in one symbol, cash is the
// majority position unless at least 3 of the 7 symbols show an intact hourly
// trend, and exposure is built in tranches instead of one full-size entry.
// A trend sleeve concentrates in the strongest names (top 5 at 20/19/18/16/13%
// when breadth is broad, top 4 at 18/16/14/11% when it is mixed), while a dip
// ladder adds 6/10/14/18% targets at -2/-4/-7/-11% below the 24-bar EMA when
// the trend is not broken. Winners are trimmed by a half take-profit at +10%
// and a 7% trailing exit; losers are cut by a volatility-scaled stop and a
// trend-break exit. A drawdown guard halves targets past -10% from peak
// equity and flattens past -20%, keeping max drawdown far inside 25%.
//
// Wire handling is written for this bot: hello, then one batch per bar, one
// reply of orders per batch echoing its seq, then done. Orders decided on a
// bar fill at the next bar's open, so every target is re-derived from the
// account the harness reports rather than from assumed fills. The bot reads
// no clock, no environment, no network and no randomness: the same bars
// always produce byte-identical orders.

import { createInterface } from 'node:readline';

interface SymbolMeta { symbol: string; priceScale: number; qtyScale: number }
interface BarMsg { symbol: string; o: string; c: string; c_depth: string[] }
interface PositionMsg { symbol: string; qty: string; cost_quote_units: string }
interface AccountMsg { cash_quote_units: string; equity_quote_units: string; positions: PositionMsg[] }
interface OrderOut {
  side: 'buy' | 'sell';
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

const SYMBOL_CAP = 0.20;          // self cap per symbol, inside the 2500 bps rule
const MAX_ORDERS = 14;            // self cap per bar, inside the 16-per-bar rule
const MIN_ORDER_USD = 60;         // below this, fees and impact eat the trade
const HYSTERESIS = 0.03;          // rebalance only past a 3%-of-equity gap
const BUY_SLIPPAGE_BPS = 400;     // refuse to chase a >4% gap-up open
const SELL_SLIPPAGE_BPS = 700;    // exits must fill even on a gap down
const DIP_LEVELS: Array<[number, number]> = [
  [-0.11, 0.18], [-0.07, 0.14], [-0.04, 0.10], [-0.02, 0.06],
];
const SLEEVE_BROAD = [0.20, 0.19, 0.18, 0.16, 0.13];
const SLEEVE_MIXED = [0.18, 0.16, 0.14, 0.11];
const SLEEVE_THIN = [0.14, 0.10];
const PROBE_TOP = [0.14, 0.12, 0.10, 0.08];

const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));

function ema(values: number[], period: number): number {
  const p = Math.min(period, values.length);
  const k = 2 / (p + 1);
  let acc = values[0] ?? 0;
  for (let i = 1; i < values.length; i++) acc += k * ((values[i] ?? acc) - acc);
  return acc;
}

function stdev(xs: number[]): number {
  if (xs.length < 2) return 0;
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, b) => a + (b - mean) * (b - mean), 0) / xs.length);
}

interface Track {
  closes: number[];
  firstOpen: number;
  depthUsd: number;
  peakSinceEntry: number;
  entrySeq: number;
  tookProfit: boolean;
  cooldownUntil: number;
  seenSeq: number;
}

interface Features {
  symbol: string;
  price: number;
  intact: boolean;
  broken: boolean;
  score: number;
  dip: number;
  vol: number;
  emaSlow: number;
  emaFast: number;
  bars: number;
}

let metas: SymbolMeta[] = [];
let warmupBars = 0;
let quoteScale = 6;
const tracks = new Map<string, Track>();
let equityPeakUsd = 0;
let ordersSent = 0;
const smoothedTargets = new Map<string, number>();
let tradableBars = 0;

function trackOf(symbol: string): Track {
  let t = tracks.get(symbol);
  if (!t) {
    t = { closes: [], firstOpen: 0, depthUsd: 0, peakSinceEntry: 0, entrySeq: -1, tookProfit: false, cooldownUntil: -1, seenSeq: -1 };
    tracks.set(symbol, t);
  }
  return t;
}

function featuresOf(meta: SymbolMeta): Features | null {
  const t = trackOf(meta.symbol);
  const closes = t.closes;
  const n = closes.length;
  if (n === 0) return null;
  const price = closes[n - 1] ?? 0;
  if (!(price > 0)) return null;
  const emaFast = ema(closes, 12);
  const emaSlow = ema(closes, 48);
  const emaMid = ema(closes, 24);
  const back24 = closes[Math.max(0, n - 1 - 24)] ?? price;
  const back6 = closes[Math.max(0, n - 1 - 6)] ?? price;
  const mom24 = price / back24 - 1;
  const mom6 = price / back6 - 1;
  const rets: number[] = [];
  for (let i = Math.max(1, n - 24); i < n; i++) {
    const prev = closes[i - 1] ?? 0;
    if (prev > 0) rets.push(Math.log((closes[i] ?? prev) / prev));
  }
  const vol = stdev(rets);
  const sinceStart = t.firstOpen > 0 ? price / t.firstOpen - 1 : 0;
  const intact = n >= 6
    ? emaFast > emaSlow * 0.999 && price > emaSlow * 0.98
    : sinceStart >= 0;
  const broken = n >= 12 && emaFast < emaSlow * 0.97;
  const score = n >= 6 ? 0.6 * mom24 + 0.4 * mom6 - 0.5 * vol : sinceStart;
  return { symbol: meta.symbol, price, intact, broken, score, dip: price / emaMid - 1, vol, emaSlow, emaFast, bars: n };
}

function dipTarget(f: Features): number {
  if (f.bars < 8) return 0;
  let target = 0;
  for (const [level, weight] of DIP_LEVELS) {
    if (f.dip <= level) { target = weight; break; }
  }
  if (target === 0) return 0;
  // A broken trend only earns a halved probe, and only on a deep dip: the
  // ladder must not catch a falling knife one small tranche at a time.
  if (f.broken) return f.dip <= -0.07 ? Math.min(target / 2, 0.08) : 0;
  return target;
}

function decide(seq: number, account: AccountMsg, present: Set<string>): OrderOut[] {
  const unit = 10 ** quoteScale;
  const equityUsd = Number(BigInt(account.equity_quote_units)) / unit;
  const cashUsd = Number(BigInt(account.cash_quote_units)) / unit;
  if (!(equityUsd > 0)) return [];
  tradableBars += 1;
  equityPeakUsd = Math.max(equityPeakUsd, equityUsd);
  const drawdown = equityPeakUsd > 0 ? 1 - equityUsd / equityPeakUsd : 0;

  const held = new Map<string, { qty: bigint; qtyUnits: number; valueUsd: number; avgEntry: number }>();
  for (const p of account.positions) {
    const meta = metas.find((m) => m.symbol === p.symbol);
    if (!meta) continue;
    const qty = BigInt(p.qty);
    if (qty <= 0n) continue;
    const qtyUnits = Number(qty) / 10 ** meta.qtyScale;
    const f = featuresOf(meta);
    const valueUsd = qtyUnits * (f?.price ?? 0);
    const costUsd = Number(BigInt(p.cost_quote_units)) / unit;
    held.set(p.symbol, { qty, qtyUnits, valueUsd, avgEntry: qtyUnits > 0 ? costUsd / qtyUnits : 0 });
  }
  for (const meta of metas) {
    const t = trackOf(meta.symbol);
    if (!held.has(meta.symbol)) {
      t.peakSinceEntry = 0;
      t.entrySeq = -1;
      t.tookProfit = false;
    } else if (t.entrySeq < 0) {
      t.entrySeq = seq;
      t.peakSinceEntry = featuresOf(meta)?.price ?? 0;
    }
  }

  const feats = metas
    .map((m) => featuresOf(m))
    .filter((f): f is Features => f !== null && present.has(f.symbol));
  const breadth = feats.filter((f) => f.intact).length;
  const ranked = [...feats].sort((a, b) => (b.score - a.score) || (a.symbol < b.symbol ? -1 : 1));

  const targets = new Map<string, number>();
  for (const f of feats) targets.set(f.symbol, 0);
  const maxBars = Math.max(0, ...feats.map((f) => f.bars));
  if (maxBars < 6) {
    // Opening probe: no trend history yet, so stake a cash-first third of
    // equity across the universe, tilted to the strongest first bars. The
    // sleeve and ladder take over as soon as six hourly closes exist.
    ranked.forEach((f, i) => {
      const probe = i < 3 ? 0.07 : 0.035;
      const grown = i < PROBE_TOP.length ? (PROBE_TOP[i] ?? 0) : 0.03;
      const ramp = clamp((maxBars - 1) / 4, 0, 1);
      targets.set(f.symbol, probe + ramp * Math.max(0, grown - probe));
    });
  } else {
    const sleeve = breadth >= 5 ? SLEEVE_BROAD : breadth >= 3 ? SLEEVE_MIXED : breadth >= 1 ? SLEEVE_THIN : [];
    ranked.filter((f) => f.intact).slice(0, sleeve.length)
      .forEach((f, i) => targets.set(f.symbol, sleeve[i] ?? 0));
    for (const f of feats) {
      targets.set(f.symbol, Math.max(targets.get(f.symbol) ?? 0, dipTarget(f)));
    }
  }
  for (const f of feats) {
    const t = trackOf(f.symbol);
    if (!held.has(f.symbol) && seq < t.cooldownUntil) targets.set(f.symbol, 0);
    targets.set(f.symbol, Math.min(SYMBOL_CAP, targets.get(f.symbol) ?? 0));
  }
  const investedCap = breadth >= 5 ? 0.90 : breadth >= 3 ? 0.75 : 0.50;
  let targetSum = [...targets.values()].reduce((a, b) => a + b, 0);
  if (targetSum > investedCap && targetSum > 0) {
    for (const [symbol, w] of targets) targets.set(symbol, (w * investedCap) / targetSum);
    targetSum = investedCap;
  }
  if (drawdown > 0.20) {
    for (const symbol of targets.keys()) targets.set(symbol, 0);
  } else if (drawdown > 0.15) {
    for (const [symbol, w] of targets) targets.set(symbol, Math.min(w, 0.05));
  } else if (drawdown > 0.10) {
    for (const [symbol, w] of targets) targets.set(symbol, w / 2);
  }

  // Smooth toward the desired weights a tranche at a time: sleeve ranks flip
  // hourly, and chasing every flip pays the 15 bps round trip for noise.
  // Entries build at most 4% of equity per bar, exits bleed at most 6%,
  // except a drawdown flatten, which goes straight to cash.
  for (const f of feats) {
    const desired = targets.get(f.symbol) ?? 0;
    const prev = smoothedTargets.get(f.symbol) ?? 0;
    const next = drawdown > 0.20 ? 0 : prev + clamp(desired - prev, -0.06, 0.04);
    smoothedTargets.set(f.symbol, next);
    targets.set(f.symbol, next);
  }

  const hysteresis = ordersSent < 8 && tradableBars >= 30 ? 0.005 : HYSTERESIS;
  const sells: OrderOut[] = [];
  const buys: Array<{ order: OrderOut; weight: number }> = [];
  let cashLeft = cashUsd;

  for (const f of feats) {
    const t = trackOf(f.symbol);
    const pos = held.get(f.symbol);
    const current = pos ? pos.valueUsd / equityUsd : 0;
    let exitAll = false;
    let exitHalf = false;
    if (pos && pos.avgEntry > 0) {
      t.peakSinceEntry = Math.max(t.peakSinceEntry, f.price);
      const ret = f.price / pos.avgEntry - 1;
      const peakRet = t.peakSinceEntry / pos.avgEntry - 1;
      const stopDist = f.bars >= 8 ? clamp(3 * f.vol * Math.sqrt(6), 0.07, 0.12) : 0.08;
      const heldBars = t.entrySeq >= 0 ? seq - t.entrySeq : 0;
      if (ret <= -stopDist) {
        exitAll = true;
        t.cooldownUntil = seq + 12;
      } else if (peakRet >= 0.05 && f.price <= t.peakSinceEntry * 0.93) {
        exitAll = true;
        t.cooldownUntil = seq + 6;
      } else if (ret >= 0.10 && !t.tookProfit) {
        exitHalf = true;
        t.tookProfit = true;
      } else if (f.bars >= 12 && f.price < f.emaSlow * 0.97 && f.emaFast < f.emaSlow && heldBars >= 6 && ret < 0.02) {
        exitAll = true;
        t.cooldownUntil = seq + 8;
      }
    }
    if (pos && (exitAll || exitHalf)) {
      const qty = exitAll ? pos.qty : pos.qty / 2n;
      const notional = exitAll ? pos.valueUsd : pos.valueUsd / 2;
      if (qty > 0n && notional >= 1) {
        sells.push({ side: 'sell', client_id: '', symbol: f.symbol, qty: qty.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
      continue;
    }
    const target = targets.get(f.symbol) ?? 0;
    const gap = target - current;
    if (pos && gap < -hysteresis) {
      const sellUsd = -gap * equityUsd;
      if (sellUsd >= MIN_ORDER_USD) {
        const frac = clamp(sellUsd / Math.max(pos.valueUsd, 1e-9), 0, 1);
        const qty = BigInt(Math.floor(Number(pos.qty) * frac));
        if (qty > 0n) {
          sells.push({ side: 'sell', client_id: '', symbol: f.symbol, qty: qty.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS });
        }
      }
    } else if (gap > hysteresis) {
      let buyUsd = gap * equityUsd;
      // Size against pool depth too: a buy worth over 0.2% of the shallowest
      // hop pays more than ~20 bps of impact before the fee even lands.
      if (t.depthUsd > 0) buyUsd = Math.min(buyUsd, 0.002 * t.depthUsd);
      buyUsd = Math.min(buyUsd, cashLeft);
      if (buyUsd >= MIN_ORDER_USD) {
        cashLeft -= buyUsd;
        buys.push({
          weight: target,
          order: {
            side: 'buy', client_id: '', symbol: f.symbol,
            notional_quote_units: BigInt(Math.floor(buyUsd * unit)).toString(),
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          },
        });
      }
    }
  }

  buys.sort((a, b) => (b.weight - a.weight) || (a.order.symbol < b.order.symbol ? -1 : 1));
  const orders = [...sells, ...buys.map((b) => b.order)].slice(0, MAX_ORDERS);
  orders.forEach((o, i) => { o.client_id = `b${seq}-${i}`; });
  ordersSent += orders.length;
  return orders;
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (msg.type === 'hello') {
      quoteScale = (msg.capital as { quote_scale: number }).quote_scale;
      warmupBars = typeof msg.warmup_bars === 'number' ? msg.warmup_bars : 0;
      metas = (msg.symbols as Array<{ symbol: string; price_scale: number; qty_scale: number }>)
        .map((s) => ({ symbol: s.symbol, priceScale: s.price_scale, qtyScale: s.qty_scale }));
    } else if (msg.type === 'batch') {
      const seq = msg.seq as number;
      const present = new Set<string>();
      for (const bar of msg.bars as BarMsg[]) {
        const meta = metas.find((m) => m.symbol === bar.symbol);
        if (!meta) continue;
        const t = trackOf(bar.symbol);
        if (t.seenSeq === seq) continue;
        t.seenSeq = seq;
        present.add(bar.symbol);
        const scale = 10 ** meta.priceScale;
        if (t.closes.length === 0) t.firstOpen = Number(BigInt(bar.o)) / scale;
        t.closes.push(Number(BigInt(bar.c)) / scale);
        if (t.closes.length > 240) t.closes.splice(0, t.closes.length - 240);
        const depths = bar.c_depth.map((d) => Number(BigInt(d)) / 1e6);
        t.depthUsd = depths.length > 0 ? Math.min(...depths) : 0;
      }
      const orders = seq < warmupBars ? [] : decide(seq, msg.account as AccountMsg, present);
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq, orders })}\n`);
    } else if (msg.type === 'done') {
      return;
    }
  }
}

await main();
