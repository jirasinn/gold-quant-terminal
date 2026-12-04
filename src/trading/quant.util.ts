import { CostModel, Side, SkimMode } from '@prisma/client';
import Decimal from 'decimal.js';
import { CandleBar, computeSMA } from '../market/indicators';

export const MT5_RAW_SPREAD_USD_PER_OZ = new Decimal('0.25');
export const BINANCE_SPOT_ROUNDTRIP_RATE = new Decimal('0.002'); // 0.10% entry + 0.10% exit
/** R1 never holds more than this many positions at once (live bot and historical replay). */
export const MAX_CONCURRENT_R1 = 2;

export interface R1Levels {
  anchorPrice: number;
  atrWilder: number;
  buyLevel: number;
  sellLevel: number;
  slDistance: number;
  tpDistance: number;
}

/**
 * Exact R1 ($50 Round-Number Breakout) formula verified from gold-ai-source:
 *   B = 50 * (floor((p0 + 0.25 * a) / 50) + 1)
 *   S = 50 * (ceil((p0 - 0.25 * a) / 50) - 1)
 *   SL = max(1.5 * a, 2.5), TP = 2 * SL
 */
export function computeR1Levels(p0: number, atrWilder: number): R1Levels {
  const safeAtr = Math.max(atrWilder, 0.5);
  const buyLevel = 50 * (Math.floor((p0 + 0.25 * safeAtr) / 50) + 1);
  const sellLevel = 50 * (Math.ceil((p0 - 0.25 * safeAtr) / 50) - 1);
  const slDistance = Number(Math.max(1.5 * safeAtr, 2.5).toFixed(2));
  const tpDistance = Number((2 * slDistance).toFixed(2));
  return {
    anchorPrice: Number(p0.toFixed(2)),
    atrWilder: Number(safeAtr.toFixed(2)),
    buyLevel,
    sellLevel,
    slDistance,
    tpDistance,
  };
}

export interface R3Evaluation {
  dayOpen: number;
  barClose: number;
  atrWilder: number;
  moveInAtr: number;
  signal: Side | null;
  slDistance: number;
  tpDistance: number;
}

/**
 * Exact R3 (London Morning Momentum) formula verified from gold-ai-source:
 *   move = (closed H1 Close - Day Open 00:00 UTC) / ATR_Wilder
 *   move > +1 => LONG, move < -1 => SHORT
 *   SL = 2 * ATR_Wilder, TP = 2 * SL
 */
export function computeR3Evaluation(
  barClose: number,
  dayOpen: number,
  atrWilder: number,
): R3Evaluation {
  const safeAtr = Math.max(atrWilder, 0.5);
  const moveInAtr = (barClose - dayOpen) / safeAtr;
  let signal: Side | null = null;
  if (moveInAtr > 1) signal = 'LONG';
  else if (moveInAtr < -1) signal = 'SHORT';
  const slDistance = Number((2 * safeAtr).toFixed(2));
  const tpDistance = Number((2 * slDistance).toFixed(2));
  return {
    dayOpen: Number(dayOpen.toFixed(2)),
    barClose: Number(barClose.toFixed(2)),
    atrWilder: Number(safeAtr.toFixed(2)),
    moveInAtr: Number(moveInAtr.toFixed(2)),
    signal,
    slDistance,
    tpDistance,
  };
}

export type MacroRegime = 'BULL' | 'MIXED' | 'BEAR' | 'INSUFFICIENT_DATA';

export interface D1MacroState {
  regime: MacroRegime;
  lastClosedClose: number | null;
  close40dAgo: number | null;
  sma200: number | null;
  above40d: boolean | null;
  aboveSma200: boolean | null;
}

/**
 * D1 Macro Regime Filter verified from gold-ai-source:
 *   BULL  = closed D1 > close 40 trading days ago AND closed D1 > SMA200(D1)
 *   BEAR  = closed D1 < both
 *   MIXED = split
 */
export function computeD1MacroRegime(d1Bars: CandleBar[]): D1MacroState {
  // Exclude currently forming last bar so we only evaluate closed D1 candles
  const closed = d1Bars.length > 1 ? d1Bars.slice(0, -1) : [];
  if (closed.length < 200) {
    return {
      regime: 'INSUFFICIENT_DATA',
      lastClosedClose: closed.length > 0 ? closed[closed.length - 1].close : null,
      close40dAgo: null,
      sma200: null,
      above40d: null,
      aboveSma200: null,
    };
  }

  const last = closed[closed.length - 1];
  const bar40d = closed[closed.length - 41];
  const sma200Series = computeSMA(closed, 200);
  const sma200 = sma200Series[sma200Series.length - 1].value;

  const above40d = last.close > bar40d.close;
  const aboveSma200 = last.close > sma200;

  let regime: MacroRegime = 'MIXED';
  if (above40d && aboveSma200) regime = 'BULL';
  else if (!above40d && !aboveSma200) regime = 'BEAR';

  return {
    regime,
    lastClosedClose: Number(last.close.toFixed(2)),
    close40dAgo: Number(bar40d.close.toFixed(2)),
    sma200: Number(sma200.toFixed(2)),
    above40d,
    aboveSma200,
  };
}

/**
 * Verified 90%-to-TP Breakeven Rule (R1 only; DO NOT apply to R3):
 * Moves SL to entry price once unrealized progress hits >= 90% of distance to TP.
 */
export function checkBreakevenTrigger(
  side: Side,
  currentPrice: string,
  entryPrice: string,
  takeProfit: string | null,
): boolean {
  if (!takeProfit) return false;
  const price = new Decimal(currentPrice);
  const entry = new Decimal(entryPrice);
  const tp = new Decimal(takeProfit);

  if (side === 'LONG') {
    const dist = tp.minus(entry);
    if (dist.lte(0)) return false;
    const threshold = entry.plus(dist.mul('0.90'));
    return price.gte(threshold);
  } else {
    const dist = entry.minus(tp);
    if (dist.lte(0)) return false;
    const threshold = entry.minus(dist.mul('0.90'));
    return price.lte(threshold);
  }
}

/**
 * R1 Time Exit: min(openedAt + 6h, same UTC day 19:55 UTC = 02:55 BKK).
 */
export function computeR1TimeExit(openedAt: Date): Date {
  const plus6h = new Date(openedAt.getTime() + 6 * 60 * 60 * 1000);
  const cutoff = new Date(
    Date.UTC(
      openedAt.getUTCFullYear(),
      openedAt.getUTCMonth(),
      openedAt.getUTCDate(),
      19,
      55,
      0,
      0,
    ),
  );
  // If opened after 19:55 UTC (e.g. manual simulation test), give 6h window
  if (openedAt.getTime() >= cutoff.getTime()) {
    return plus6h;
  }
  return plus6h.getTime() <= cutoff.getTime() ? plus6h : cutoff;
}

/**
 * R3 Time Exit: same UTC day 20:00 UTC (= 03:00 BKK).
 */
export function computeR3TimeExit(openedAt: Date): Date {
  const cutoff = new Date(
    Date.UTC(
      openedAt.getUTCFullYear(),
      openedAt.getUTCMonth(),
      openedAt.getUTCDate(),
      20,
      0,
      0,
      0,
    ),
  );
  if (openedAt.getTime() >= cutoff.getTime()) {
    return new Date(openedAt.getTime() + 6 * 60 * 60 * 1000);
  }
  return cutoff;
}

/**
 * Computes round-trip execution cost in USD for both MT5 Raw ($0.25/oz) and Binance Spot (0.20%).
 */
export function computeTradeCostsUsd(
  costModel: CostModel,
  entryPrice: string,
  exitPrice: string,
  quantityOz: string,
): { mt5CostUsd: Decimal; spotCostUsd: Decimal; activeCostUsd: Decimal } {
  const qty = new Decimal(quantityOz);
  const avgPrice = new Decimal(entryPrice).plus(exitPrice).div(2);
  const mt5CostUsd = qty.mul(MT5_RAW_SPREAD_USD_PER_OZ);
  const spotCostUsd = qty.mul(avgPrice).mul(BINANCE_SPOT_ROUNDTRIP_RATE);
  const activeCostUsd = costModel === 'MT5_RAW' ? mt5CostUsd : spotCostUsd;
  return { mt5CostUsd, spotCostUsd, activeCostUsd };
}

export interface ProfitSkimResult {
  triggered: boolean;
  excessThb: Decimal;
  toVaultThb: Decimal;
  toCompoundThb: Decimal;
  newHighWaterMarkThb: Decimal;
}

/**
 * Portfolio-level +5% Profit Skimming — runs ONLY after a trade closes (never shrinks in-trade TP!).
 */
export function evaluateProfitSkim(
  realizedBotEquityThb: Decimal,
  highWaterMarkThb: Decimal,
  skimTriggerPct: Decimal,
  skimMode: SkimMode,
): ProfitSkimResult {
  if (highWaterMarkThb.lte(0) || skimTriggerPct.lte(0)) {
    return {
      triggered: false,
      excessThb: new Decimal(0),
      toVaultThb: new Decimal(0),
      toCompoundThb: new Decimal(0),
      newHighWaterMarkThb: highWaterMarkThb,
    };
  }

  const target = highWaterMarkThb.mul(new Decimal(1).plus(skimTriggerPct.div(100)));
  if (realizedBotEquityThb.lt(target)) {
    return {
      triggered: false,
      excessThb: new Decimal(0),
      toVaultThb: new Decimal(0),
      toCompoundThb: new Decimal(0),
      newHighWaterMarkThb: highWaterMarkThb,
    };
  }

  const excessThb = realizedBotEquityThb.minus(highWaterMarkThb);
  if (skimMode === 'SKIM_100') {
    return {
      triggered: true,
      excessThb,
      toVaultThb: excessThb,
      toCompoundThb: new Decimal(0),
      newHighWaterMarkThb: highWaterMarkThb,
    };
  }

  if (skimMode === 'HYBRID_50_50') {
    const toVaultThb = excessThb.mul('0.5').toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const toCompoundThb = excessThb.minus(toVaultThb);
    return {
      triggered: true,
      excessThb,
      toVaultThb,
      toCompoundThb,
      newHighWaterMarkThb: highWaterMarkThb.plus(toCompoundThb),
    };
  }

  // COMPOUND: keep 100% in Bot Wallet, advance HWM to new equity
  return {
    triggered: true,
    excessThb,
    toVaultThb: new Decimal(0),
    toCompoundThb: excessThb,
    newHighWaterMarkThb: realizedBotEquityThb,
  };
}

export interface QuantStatsSummary {
  sampleCount: number;
  totalR: string;
  avgR: string;
  stdDevR: string;
  tStat: string;
  tStatNum: number;
  verdictKey: 'LOW_SAMPLE' | 'STRONG' | 'PROMISING' | 'NOISE';
}

/**
 * Computes R-multiple and t-statistic (the core statistical metric from gold-ai-source).
 * t = mean(R) / (sampleStdDev(R) / sqrt(n))
 */
export function computeQuantStats(rValues: number[]): QuantStatsSummary {
  const n = rValues.length;
  if (n === 0) {
    return {
      sampleCount: 0,
      totalR: '0.00',
      avgR: '0.000',
      stdDevR: '0.000',
      tStat: '0.00',
      tStatNum: 0,
      verdictKey: 'LOW_SAMPLE',
    };
  }

  const total = rValues.reduce((acc, v) => acc + v, 0);
  const mean = total / n;

  let stdDev = 0;
  let tStat = 0;
  if (n >= 2) {
    const variance =
      rValues.reduce((acc, v) => acc + Math.pow(v - mean, 2), 0) / (n - 1);
    stdDev = Math.sqrt(variance);
    if (stdDev > 0) {
      tStat = mean / (stdDev / Math.sqrt(n));
    }
  }

  let verdictKey: QuantStatsSummary['verdictKey'] = 'NOISE';
  if (n < 15) verdictKey = 'LOW_SAMPLE';
  else if (tStat >= 3) verdictKey = 'STRONG';
  else if (tStat >= 2) verdictKey = 'PROMISING';

  return {
    sampleCount: n,
    totalR: total.toFixed(2),
    avgR: mean.toFixed(3),
    stdDevR: stdDev.toFixed(3),
    tStat: tStat.toFixed(2),
    tStatNum: Number(tStat.toFixed(2)),
    verdictKey,
  };
}

export interface BangkokClockState {
  bkkTime: string;
  utcTime: string;
  bkkHour: number;
  bkkMinute: number;
  utcDayKey: string;
  isWeekdayUtc: boolean;
  r1WindowActive: boolean;
  r3MorningPhase: 'BEFORE' | 'SLOT_14' | 'SLOT_16' | 'AFTER';
  dayProgressPct: number;
}

export function computeBangkokClockState(now: Date = new Date()): BangkokClockState {
  const utcDay = now.getUTCDay(); // 0 Sun .. 6 Sat
  const isWeekdayUtc = utcDay >= 1 && utcDay <= 5;
  const utcHour = now.getUTCHours();
  const utcMin = now.getUTCMinutes();

  const bkkMs = now.getTime() + 7 * 60 * 60 * 1000;
  const bkk = new Date(bkkMs);
  const bkkHour = bkk.getUTCHours();
  const bkkMinute = bkk.getUTCMinutes();

  const pad = (v: number) => String(v).padStart(2, '0');
  const utcDayKey = `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())}`;

  const r1WindowActive = isWeekdayUtc && utcHour >= 7 && utcHour <= 17;

  let r3MorningPhase: BangkokClockState['r3MorningPhase'] = 'BEFORE';
  if (utcHour < 7) r3MorningPhase = 'BEFORE';
  else if (utcHour < 9) r3MorningPhase = 'SLOT_14';
  else if (utcHour < 20) r3MorningPhase = 'SLOT_16';
  else r3MorningPhase = 'AFTER';

  const dayProgressPct = Number((((bkkHour * 60 + bkkMinute) / 1440) * 100).toFixed(2));

  return {
    bkkTime: `${pad(bkkHour)}:${pad(bkkMinute)}`,
    utcTime: `${pad(utcHour)}:${pad(utcMin)}`,
    bkkHour,
    bkkMinute,
    utcDayKey,
    isWeekdayUtc,
    r1WindowActive,
    r3MorningPhase,
    dayProgressPct,
  };
}
