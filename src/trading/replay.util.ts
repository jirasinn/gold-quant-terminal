import { CostModel, Side, SkimMode, StrategyRule } from '@prisma/client';
import Decimal from 'decimal.js';
import { CandleBar, computeSMA, computeWilderATR } from '../market/indicators';
import {
  computeQuantStats,
  computeR1Levels,
  computeR3Evaluation,
  computeTradeCostsUsd,
  evaluateProfitSkim,
  MacroRegime,
  MAX_CONCURRENT_R1,
  QuantStatsSummary,
} from './quant.util';

export interface ReplayConfig {
  vaultThb: number;
  botThb: number;
  skimMode: SkimMode;
  skimTriggerPct: number;
  riskPerTradePct: number;
  maxDrawdownPct: number;
  costModel: CostModel;
  r1Enabled: boolean;
  r3Enabled: boolean;
  r3MacroGuard: boolean;
  usdThb: number;
}

export interface ReplayTradeRow {
  openedAt: string;
  closedAt: string;
  rule: StrategyRule;
  side: Side;
  entryPrice: number;
  exitPrice: number;
  closeReason: string;
  rMultiple: number;
  pnlThb: number;
}

export interface ReplayResult {
  periodStart: string;
  periodEnd: string;
  daysAnalyzed: number;
  barsAnalyzed: number;
  startVaultThb: string;
  endVaultThb: string;
  startBotThb: string;
  endBotThb: string;
  endTotalThb: string;
  totalSkimmedToVaultThb: string;
  skimEventsCount: number;
  circuitBreakerTripped: boolean;
  maxDrawdownPct: string;
  totalTrades: number;
  wins: number;
  losses: number;
  winRate: string;
  botQuant: QuantStatsSummary;
  shadowQuant: QuantStatsSummary;
  /** Plain-language fill assumptions behind every number in this result. */
  fillModel: string;
  /**
   * R1 entries whose SL or TP was inside the entry bar's range, so their outcome depends on the
   * intrabar path convention rather than on observed prices (H1 data cannot resolve them).
   */
  intrabarAmbiguousEntries: number;
  /**
   * Randomisation test. Null hypothesis: "the bot's DIRECTION choice has no edge" — every real
   * entry (same bar, same SL/TP/time exit) is replayed with a coin-flip direction. It says nothing
   * about whether the entry timing or the price levels carry an edge.
   */
  shadowMonteCarlo: {
    samples: number;
    nullHypothesis: string;
    medianTotalR: string;
    p95TotalR: string;
    botBeatPct: string;
    /** Share of random-direction runs that did at least as well as the bot (one-sided p-value). */
    pValue: string;
  };
  edgeOverRandomR: string;
  mt5TotalR: string;
  spotTotalR: string;
  costDeltaR: string;
  rCurve: {
    bot: Array<{ time: number; value: number }>;
    shadow: Array<{ time: number; value: number }>;
  };
  recentTrades: ReplayTradeRow[];
}

/** Everything needed to walk one position forward bar by bar (bot, shadow and Monte Carlo alike). */
interface SimPathState {
  rule: StrategyRule;
  side: Side;
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  breakevenMoved: boolean;
  timeExitSec: number;
  /** Index of the H1 bar the position was opened on. */
  openedBarIdx: number;
  /**
   * Fill price of an entry made INSIDE the opening bar (R1 level touch); null when the position
   * was opened at the bar open (R3), in which case the whole opening bar is evaluated normally.
   */
  intrabarFill: number | null;
}

interface SimOpenPos extends SimPathState {
  slDist: number;
  openedTimeSec: number;
  riskUsd: Decimal;
  riskThb: Decimal;
  qtyOz: Decimal;
}

interface SimShadowPos extends SimPathState {
  slDist: number;
}

/**
 * Deterministic PRNG (Mulberry32) so 60-day Shadow Random Baseline is 100% reproducible.
 */
function createSeededRng(seed = 20261202): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildD1MacroByDay(d1Bars: CandleBar[]): Map<string, MacroRegime> {
  const out = new Map<string, MacroRegime>();
  if (d1Bars.length < 201) return out;
  const sma200 = computeSMA(d1Bars, 200);
  const smaByTime = new Map<number, number>(sma200.map((p) => [p.time, p.value]));

  for (let i = 200; i < d1Bars.length; i++) {
    // Regime for day i is evaluated strictly from CLOSED bar i - 1 (zero look-ahead!)
    const prev = d1Bars[i - 1];
    const bar40d = d1Bars[i - 41];
    const s200 = smaByTime.get(prev.time);
    if (!bar40d || s200 === undefined) continue;
    const above40 = prev.close > bar40d.close;
    const above200 = prev.close > s200;
    const regime: MacroRegime =
      above40 && above200 ? 'BULL' : !above40 && !above200 ? 'BEAR' : 'MIXED';
    const d = new Date(d1Bars[i].time * 1000);
    const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
    out.set(key, regime);
  }
  return out;
}

type StopHit = { price: number; hit: 'SL' | 'TP' };

/**
 * Price range a bar can still visit AFTER an entry filled at `fill` inside that bar.
 * H1 bars do not record the order of their high and low, so the usual OHLC path convention is
 * used: open nearer the low → open→low→high→close, otherwise open→high→low→close. Only the part
 * of the path after it first reaches `fill` counts, so a low printed BEFORE a breakout entry is
 * not mistaken for a stop-out. Validated against 1-minute bars (see docs/REPLAY.md).
 */
export function postEntryRange(bar: CandleBar, fill: number): { low: number; high: number } {
  const lowFirst = bar.open - bar.low < bar.high - bar.open;
  const path = lowFirst
    ? [bar.open, bar.low, bar.high, bar.close]
    : [bar.open, bar.high, bar.low, bar.close];
  for (let s = 0; s < path.length - 1; s++) {
    const a = path[s];
    const b = path[s + 1];
    if (fill >= Math.min(a, b) && fill <= Math.max(a, b)) {
      const rest = [fill, ...path.slice(s + 1)];
      return { low: Math.min(...rest), high: Math.max(...rest) };
    }
  }
  return { low: bar.low, high: bar.high }; // fill outside the bar (should not happen): whole bar
}

/**
 * SL/TP resolution on one H1 bar.
 *  - If both SL and TP are reachable inside the bar, SL wins (the order inside the bar is unknown).
 *  - A bar that OPENS beyond the stop fills at the open (gap slippage), not at the stop level.
 *  - `intrabarFill` (entry bar of an R1 level touch): only the range after the entry counts
 *    (postEntryRange); the stop fills at its level because the entry itself was inside the bar.
 */
export function resolveStopsOnBar(
  side: Side,
  stopLoss: number,
  takeProfit: number,
  bar: CandleBar,
  intrabarFill: number | null = null,
): StopHit | null {
  const range = intrabarFill === null ? bar : postEntryRange(bar, intrabarFill);
  const slHit = side === 'LONG' ? range.low <= stopLoss : range.high >= stopLoss;
  if (slHit) {
    if (intrabarFill !== null) return { price: stopLoss, hit: 'SL' };
    const gapped = side === 'LONG' ? bar.open <= stopLoss : bar.open >= stopLoss;
    return { price: gapped ? bar.open : stopLoss, hit: 'SL' };
  }
  const tpHit = side === 'LONG' ? range.high >= takeProfit : range.low <= takeProfit;
  return tpHit ? { price: takeProfit, hit: 'TP' } : null;
}

/**
 * Fill price for a breakout entry triggered at `level` on `bar`: if the bar opened beyond the
 * level (a gap), the order fills at the open, never at the better level price.
 */
export function breakoutFillPrice(side: Side, level: number, bar: CandleBar): number {
  return side === 'LONG' ? Math.max(level, bar.open) : Math.min(level, bar.open);
}

/**
 * Advances one position by one H1 bar (mutates the breakeven stop) and returns the exit, if any.
 * Order inside a bar: SL/TP (see resolveStopsOnBar) → R1 90%-to-TP breakeven → time exit.
 * The breakeven move is skipped on an intrabar entry bar (kept conservative).
 */
function stepPositionOnBar(
  p: SimPathState,
  bar: CandleBar,
  barIdx: number,
): { price: number; reason: string } | null {
  const entryFill = barIdx === p.openedBarIdx ? p.intrabarFill : null;
  const intrabar = entryFill !== null;
  const stop = resolveStopsOnBar(p.side, p.stopLoss, p.takeProfit, bar, entryFill);
  if (stop) {
    if (stop.hit === 'TP') return { price: stop.price, reason: 'TAKE_PROFIT' };
    return { price: stop.price, reason: p.breakevenMoved ? 'BREAKEVEN_SL' : 'STOP_LOSS' };
  }

  if (p.rule === 'R1_ROUND50' && !p.breakevenMoved && !intrabar) {
    const beThreshold =
      p.side === 'LONG'
        ? p.entryPrice + 0.9 * (p.takeProfit - p.entryPrice)
        : p.entryPrice - 0.9 * (p.entryPrice - p.takeProfit);
    if (p.side === 'LONG' ? bar.high >= beThreshold : bar.low <= beThreshold) {
      p.stopLoss = p.entryPrice;
      p.breakevenMoved = true;
    }
  }

  if (bar.time + 3600 >= p.timeExitSec) return { price: bar.close, reason: 'TIME_EXIT' };
  return null;
}

export const MONTE_CARLO_SAMPLES = 10_000;

export const REPLAY_FILL_MODEL =
  'H1 bars. R1 fills at the level (or the bar open if it gapped through); stops fill at the level ' +
  '(or the open on a gap); SL beats TP inside one bar; on an R1 entry bar only the OHLC path after ' +
  'the entry counts. No funding/swap, no partial fills.';

/**
 * Pure bar-by-bar H1 historical replay of R1 + R3 + dual wallet + profit skim + circuit breaker.
 *
 * Fill assumptions (deliberately pessimistic — H1 bars cannot show the order of prices inside a bar):
 *  - R1 breakout entries fill at the level, or at the bar open when the bar gapped through it.
 *  - Stops fill at the bar open when the bar gapped through them (losses can exceed 1R).
 *  - SL beats TP when both are reachable inside the same bar.
 *  - On an R1 entry bar only the price path AFTER the level touch counts (postEntryRange).
 *  - R3 enters at the bar open, so its whole entry bar is evaluated normally.
 *  - The R1 level is consumed even when the max-2 guard (MAX_CONCURRENT_R1) blocks the entry, same as live.
 * Results are a research aid, not a forecast: no funding/swap, no partial fills, H1 resolution only.
 */
export function runHistoricalReplay(
  h1Bars: CandleBar[],
  d1Bars: CandleBar[],
  cfg: ReplayConfig,
): ReplayResult {
  const atrSeries = computeWilderATR(h1Bars, 14);
  const atrByTime = new Map<number, number>(atrSeries.map((pt) => [pt.time, pt.value]));
  const macroByDay = buildD1MacroByDay(d1Bars);
  const rng = createSeededRng(424242);

  const fx = new Decimal(Math.max(cfg.usdThb, 1));
  let vault = new Decimal(cfg.vaultThb);
  let botFree = new Decimal(cfg.botThb);
  let hwm = new Decimal(cfg.botThb);
  let peak = new Decimal(cfg.botThb);
  let totalSkimmed = new Decimal(0);
  let skimEventsCount = 0;
  let maxDdPct = new Decimal(0);
  let cbTripped = false;

  const openPos: SimOpenPos[] = [];
  const openShadows: SimShadowPos[] = [];

  const botRValues: number[] = [];
  const shadowRValues: number[] = [];
  let mt5TotalR = 0;
  let spotTotalR = 0;
  let wins = 0;

  const startTs = h1Bars.length > 0 ? h1Bars[0].time : Math.floor(Date.now() / 1000);
  const botCurve: Array<{ time: number; value: number }> = [{ time: startTs, value: 0 }];
  const shadowCurve: Array<{ time: number; value: number }> = [{ time: startTs, value: 0 }];
  let runBotR = 0;
  let runShadowR = 0;

  const trades: ReplayTradeRow[] = [];
  let intrabarAmbiguousEntries = 0;

  // Daily state
  let currentDayKey = '';
  let dayOpen = 0;
  let r1Levels: ReturnType<typeof computeR1Levels> | null = null;
  let r1Buy = 0;
  let r1Sell = 0;
  const r1Used = new Set<number>();

  const pushPoint = (arr: Array<{ time: number; value: number }>, time: number, value: number) => {
    const last = arr[arr.length - 1];
    const safeTime = time <= last.time ? last.time + 1 : time;
    arr.push({ time: safeTime, value: Number(value.toFixed(2)) });
  };

  const closeSimPos = (idx: number, exitPrice: number, reason: string, barTimeSec: number) => {
    const pos = openPos.splice(idx, 1)[0];
    const diff = pos.side === 'LONG' ? exitPrice - pos.entryPrice : pos.entryPrice - exitPrice;
    const grossUsd = new Decimal(diff).mul(pos.qtyOz);
    const { mt5CostUsd, spotCostUsd, activeCostUsd } = computeTradeCostsUsd(
      cfg.costModel,
      String(pos.entryPrice),
      String(exitPrice),
      pos.qtyOz.toFixed(8),
    );
    const netUsd = grossUsd.minus(activeCostUsd);
    const netThb = netUsd.mul(fx);
    const rVal = pos.riskUsd.gt(0) ? Number(netUsd.div(pos.riskUsd).toFixed(4)) : 0;
    const mt5R = pos.riskUsd.gt(0) ? Number(grossUsd.minus(mt5CostUsd).div(pos.riskUsd).toFixed(4)) : 0;
    const spotR = pos.riskUsd.gt(0) ? Number(grossUsd.minus(spotCostUsd).div(pos.riskUsd).toFixed(4)) : 0;

    botRValues.push(rVal);
    mt5TotalR += mt5R;
    spotTotalR += spotR;
    if (netThb.gt(0)) wins += 1;

    runBotR += rVal;
    pushPoint(botCurve, barTimeSec, runBotR);

    // No clamping: a gapped stop can lose more than the 1R margin, and that loss must show
    botFree = botFree.plus(pos.riskThb).plus(netThb);
    const locked = openPos.reduce((acc, p) => acc.plus(p.riskThb), new Decimal(0));
    const realizedBeforeSkim = botFree.plus(locked);

    const skim = evaluateProfitSkim(
      realizedBeforeSkim,
      hwm,
      new Decimal(cfg.skimTriggerPct),
      cfg.skimMode,
    );
    let skimmed = new Decimal(0);
    if (skim.triggered) {
      if (skim.toVaultThb.isZero()) {
        hwm = skim.newHighWaterMarkThb; // COMPOUND: the mark advances, nothing moves
      } else if (botFree.gte(skim.toVaultThb)) {
        hwm = skim.newHighWaterMarkThb; // advance ONLY when the skim really happens (same as live)
        skimmed = skim.toVaultThb;
        botFree = botFree.minus(skimmed);
        vault = vault.plus(skimmed);
        totalSkimmed = totalSkimmed.plus(skimmed);
        skimEventsCount += 1;
      }
    }

    const realizedAfter = botFree.plus(locked);
    if (skimmed.gt(0)) {
      peak = Decimal.max(realizedAfter, peak.minus(skimmed));
    } else if (realizedAfter.gt(peak)) {
      peak = realizedAfter;
    }

    if (peak.gt(0)) {
      const dd = peak.minus(realizedAfter).div(peak).mul(100);
      if (dd.gt(maxDdPct)) maxDdPct = dd;
      if (dd.gte(cfg.maxDrawdownPct)) {
        cbTripped = true;
      }
    }

    trades.push({
      openedAt: new Date(pos.openedTimeSec * 1000).toISOString(),
      closedAt: new Date(barTimeSec * 1000).toISOString(),
      rule: pos.rule,
      side: pos.side,
      entryPrice: Number(pos.entryPrice.toFixed(2)),
      exitPrice: Number(exitPrice.toFixed(2)),
      closeReason: reason,
      rMultiple: Number(rVal.toFixed(2)),
      pnlThb: Number(netThb.toFixed(2)),
    });
  };

  // Every real bot entry, so the Monte Carlo baseline can replay it with a random direction
  const mcEntrySnapshots: Array<{
    rule: StrategyRule;
    entryBarIdx: number;
    intrabarFill: number | null;
    rawEntry: number;
    slDist: number;
    tpDist: number;
    timeExitSec: number;
  }> = [];

  const openSimPair = (
    rule: StrategyRule,
    side: Side,
    rawEntry: number,
    slDist: number,
    tpDist: number,
    barTimeSec: number,
    timeExitSec: number,
    barIdx: number,
    intrabarEntry: boolean,
  ) => {
    if (cbTripped) return;
    const locked = openPos.reduce((acc, p) => acc.plus(p.riskThb), new Decimal(0));
    const equityBase = botFree.plus(locked);
    const riskThb = equityBase.mul(cfg.riskPerTradePct).div(100);
    if (riskThb.lte(0) || riskThb.gt(botFree)) return;

    // Apply realistic half-spread entry slippage
    const halfSpread = cfg.costModel === 'MT5_RAW' ? 0.125 : rawEntry * 0.001;
    const entryPrice = side === 'LONG' ? rawEntry + halfSpread : rawEntry - halfSpread;

    const riskUsd = riskThb.div(fx);
    const qtyOz = riskUsd.div(slDist);
    botFree = botFree.minus(riskThb);

    openPos.push({
      rule,
      side,
      entryPrice,
      slDist,
      stopLoss: side === 'LONG' ? entryPrice - slDist : entryPrice + slDist,
      takeProfit: side === 'LONG' ? entryPrice + tpDist : entryPrice - tpDist,
      breakevenMoved: false,
      openedTimeSec: barTimeSec,
      timeExitSec,
      openedBarIdx: barIdx,
      intrabarFill: intrabarEntry ? rawEntry : null,
      riskUsd,
      riskThb,
      qtyOz,
    });

    mcEntrySnapshots.push({
      rule,
      entryBarIdx: barIdx,
      intrabarFill: intrabarEntry ? rawEntry : null,
      rawEntry,
      slDist,
      tpDist,
      timeExitSec,
    });

    // Paired single-path Shadow Random Trade for curve plotting
    const shSide: Side = rng() < 0.5 ? 'LONG' : 'SHORT';
    const shEntry = shSide === 'LONG' ? rawEntry + halfSpread : rawEntry - halfSpread;
    openShadows.push({
      rule,
      side: shSide,
      entryPrice: shEntry,
      slDist,
      stopLoss: shSide === 'LONG' ? shEntry - slDist : shEntry + slDist,
      takeProfit: shSide === 'LONG' ? shEntry + tpDist : shEntry - tpDist,
      breakevenMoved: false,
      timeExitSec,
      openedBarIdx: barIdx,
      intrabarFill: intrabarEntry ? rawEntry : null,
    });
  };

  /**
   * Walks bot + shadow positions through bar `barIdx`. `entryBarOnly` = true handles only the
   * positions opened on this very bar (called after the entry rules ran); false handles the rest.
   */
  const manageBar = (barIdx: number, entryBarOnly: boolean) => {
    const bar = h1Bars[barIdx];
    for (let idx = openPos.length - 1; idx >= 0; idx--) {
      const p = openPos[idx];
      if ((p.openedBarIdx === barIdx) !== entryBarOnly) continue;
      if (entryBarOnly && p.intrabarFill !== null) {
        const inRange = (px: number) => bar.low <= px && px <= bar.high;
        if (inRange(p.stopLoss) || inRange(p.takeProfit)) intrabarAmbiguousEntries += 1;
      }
      const exit = stepPositionOnBar(p, bar, barIdx);
      if (exit) closeSimPos(idx, exit.price, exit.reason, bar.time);
    }

    for (let idx = openShadows.length - 1; idx >= 0; idx--) {
      const sh = openShadows[idx];
      if ((sh.openedBarIdx === barIdx) !== entryBarOnly) continue;
      const exit = stepPositionOnBar(sh, bar, barIdx);
      if (!exit) continue;
      openShadows.splice(idx, 1);
      const diff = sh.side === 'LONG' ? exit.price - sh.entryPrice : sh.entryPrice - exit.price;
      const { activeCostUsd } = computeTradeCostsUsd(
        cfg.costModel,
        String(sh.entryPrice),
        String(exit.price),
        '1',
      );
      const rVal = sh.slDist > 0 ? (diff - Number(activeCostUsd.toString())) / sh.slDist : 0;
      shadowRValues.push(rVal);
      runShadowR += rVal;
      pushPoint(shadowCurve, bar.time, runShadowR);
    }
  };

  // Start after warmup (20 bars) so Wilder ATR14 is always populated
  const startIndex = Math.min(20, h1Bars.length);
  for (let i = startIndex; i < h1Bars.length; i++) {
    const bar = h1Bars[i];
    const prevBar = h1Bars[i - 1];
    const d = new Date(bar.time * 1000);
    const utcDay = d.getUTCDay();
    const isWeekday = utcDay >= 1 && utcDay <= 5;
    const utcHour = d.getUTCHours();
    const dayKey = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
    const dayStartSec = Math.floor(
      Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0) / 1000,
    );

    if (dayKey !== currentDayKey) {
      currentDayKey = dayKey;
      dayOpen = bar.open;
      r1Levels = null;
      r1Used.clear();
    }

    // 1–2. Manage positions opened on EARLIER bars (this bar's entries are handled after step 5)
    manageBar(i, false);

    if (!isWeekday || cbTripped) continue;

    const prevAtr = atrByTime.get(prevBar.time);
    if (!prevAtr || prevAtr <= 0) continue;

    // 3. Anchor R1 at 07:00 UTC
    if (utcHour === 7) {
      r1Levels = computeR1Levels(bar.open, prevAtr);
      r1Buy = r1Levels.buyLevel;
      r1Sell = r1Levels.sellLevel;
    }

    // 4. Evaluate R3 at 07:00 and 09:00 UTC
    if (cfg.r3Enabled && (utcHour === 7 || utcHour === 9)) {
      const regime = macroByDay.get(dayKey) ?? 'MIXED';
      const blockedByMacro = cfg.r3MacroGuard && regime === 'BEAR';
      const evalR3 = computeR3Evaluation(prevBar.close, dayOpen, prevAtr);
      if (evalR3.signal && !blockedByMacro) {
        const hasOpposite = openPos.some((p) => p.side !== evalR3.signal);
        if (!hasOpposite) {
          openSimPair(
            'R3_MORNING',
            evalR3.signal,
            bar.open,
            evalR3.slDistance,
            evalR3.tpDistance,
            bar.time,
            dayStartSec + 20 * 3600,
            i,
            false,
          );
        }
      }
    }

    // 5. Evaluate R1 Breakout during 07:00–17:59 UTC
    if (cfg.r1Enabled && r1Levels && utcHour >= 7 && utcHour <= 17) {
      let r1Side: Side | null = null;
      let trig = 0;
      if (bar.high >= r1Buy && !r1Used.has(r1Buy)) {
        r1Side = 'LONG';
        trig = r1Buy;
        r1Used.add(r1Buy);
        r1Buy += 50;
      } else if (bar.low <= r1Sell && !r1Used.has(r1Sell)) {
        r1Side = 'SHORT';
        trig = r1Sell;
        r1Used.add(r1Sell);
        r1Sell -= 50;
      }
      // Same as live: the touched level is consumed even when the concurrency guard blocks the entry
      const openR1Count = openPos.filter((p) => p.rule === 'R1_ROUND50').length;
      if (r1Side && openR1Count < MAX_CONCURRENT_R1) {
        const exitSec = Math.min(bar.time + 6 * 3600, dayStartSec + 19 * 3600 + 55 * 60);
        openSimPair(
          'R1_ROUND50',
          r1Side,
          breakoutFillPrice(r1Side, trig, bar),
          r1Levels.slDistance,
          r1Levels.tpDistance,
          bar.time,
          exitSec,
          i,
          true,
        );
      }
    }

    // 6. Positions opened on THIS bar: R1 (intrabar) uses the post-entry path, R3 (at the open) the whole bar
    manageBar(i, true);
  }

  // Mark any remaining open position at the final bar close so ending equity is exact
  const finalBar = h1Bars[h1Bars.length - 1];
  while (openPos.length > 0 && finalBar) {
    closeSimPos(openPos.length - 1, finalBar.close, 'TIME_EXIT', finalBar.time);
  }

  // Randomisation test: every real entry replayed with LONG and with SHORT under the same bar rules
  const simSideR = (snap: (typeof mcEntrySnapshots)[number], side: Side): number => {
    const halfSpread = cfg.costModel === 'MT5_RAW' ? 0.125 : snap.rawEntry * 0.001;
    const entry = side === 'LONG' ? snap.rawEntry + halfSpread : snap.rawEntry - halfSpread;
    const path: SimPathState = {
      rule: snap.rule,
      side,
      entryPrice: entry,
      stopLoss: side === 'LONG' ? entry - snap.slDist : entry + snap.slDist,
      takeProfit: side === 'LONG' ? entry + snap.tpDist : entry - snap.tpDist,
      breakevenMoved: false,
      timeExitSec: snap.timeExitSec,
      openedBarIdx: snap.entryBarIdx,
      intrabarFill: snap.intrabarFill,
    };
    let exitPx = finalBar ? finalBar.close : entry;
    for (let k = snap.entryBarIdx; k < h1Bars.length; k++) {
      const exit = stepPositionOnBar(path, h1Bars[k], k);
      if (exit) {
        exitPx = exit.price;
        break;
      }
    }
    const diff = side === 'LONG' ? exitPx - entry : entry - exitPx;
    const { activeCostUsd } = computeTradeCostsUsd(cfg.costModel, String(entry), String(exitPx), '1');
    return snap.slDist > 0 ? (diff - Number(activeCostUsd.toString())) / snap.slDist : 0;
  };

  const pairedOutcomes = mcEntrySnapshots.map((s) => ({
    longR: simSideR(s, 'LONG'),
    shortR: simSideR(s, 'SHORT'),
  }));

  const mcRng = createSeededRng(100003);
  const mcTotals: number[] = [];
  for (let s = 0; s < MONTE_CARLO_SAMPLES; s++) {
    let tot = 0;
    for (const pair of pairedOutcomes) {
      tot += mcRng() < 0.5 ? pair.longR : pair.shortR;
    }
    mcTotals.push(tot);
  }
  mcTotals.sort((a, b) => a - b);
  const mcMedian = mcTotals.length > 0 ? mcTotals[Math.floor(mcTotals.length / 2)] : 0;
  const mcP95 = mcTotals.length > 0 ? mcTotals[Math.floor(mcTotals.length * 0.95)] : 0;

  const botQuant = computeQuantStats(botRValues);
  // Compare unrounded totals (botQuant.totalR is a display string)
  const botTotalNum = botRValues.reduce((acc, r) => acc + r, 0);
  const EPS = 1e-9;
  const beatCount = mcTotals.filter((v) => botTotalNum > v + EPS).length;
  const atLeastAsGood = mcTotals.filter((v) => v >= botTotalNum - EPS).length;
  // (k + 1) / (n + 1): never reports p = 0 from a finite sample
  const pValue = (atLeastAsGood + 1) / (MONTE_CARLO_SAMPLES + 1);
  const shadowQuant = computeQuantStats(shadowRValues);
  const totalTrades = botRValues.length;
  const startBar = h1Bars[startIndex] ?? h1Bars[0];
  const daysAnalyzed =
    startBar && finalBar ? Math.max(1, Math.round((finalBar.time - startBar.time) / 86400)) : 0;

  return {
    periodStart: startBar ? new Date(startBar.time * 1000).toISOString() : new Date().toISOString(),
    periodEnd: finalBar ? new Date(finalBar.time * 1000).toISOString() : new Date().toISOString(),
    daysAnalyzed,
    barsAnalyzed: Math.max(0, h1Bars.length - startIndex),
    startVaultThb: cfg.vaultThb.toFixed(2),
    endVaultThb: vault.toFixed(2),
    startBotThb: cfg.botThb.toFixed(2),
    endBotThb: botFree.toFixed(2),
    endTotalThb: vault.plus(botFree).toFixed(2),
    totalSkimmedToVaultThb: totalSkimmed.toFixed(2),
    skimEventsCount,
    circuitBreakerTripped: cbTripped,
    maxDrawdownPct: maxDdPct.toFixed(2),
    totalTrades,
    wins,
    losses: totalTrades - wins,
    winRate: totalTrades > 0 ? ((wins / totalTrades) * 100).toFixed(1) : '0.0',
    botQuant,
    shadowQuant,
    fillModel: REPLAY_FILL_MODEL,
    intrabarAmbiguousEntries,
    shadowMonteCarlo: {
      samples: MONTE_CARLO_SAMPLES,
      nullHypothesis:
        'Same entries, same exits, coin-flip direction (tests direction choice only, not entry timing)',
      medianTotalR: mcMedian.toFixed(2),
      p95TotalR: mcP95.toFixed(2),
      botBeatPct: ((beatCount / MONTE_CARLO_SAMPLES) * 100).toFixed(1),
      pValue: pValue.toFixed(4),
    },
    edgeOverRandomR: (botTotalNum - mcMedian).toFixed(2),
    mt5TotalR: mt5TotalR.toFixed(2),
    spotTotalR: spotTotalR.toFixed(2),
    costDeltaR: (mt5TotalR - spotTotalR).toFixed(2),
    rCurve: {
      bot: botCurve,
      shadow: shadowCurve,
    },
    recentTrades: trades.slice(-20).reverse(),
  };
}
