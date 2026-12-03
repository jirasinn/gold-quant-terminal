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
  shadowMonteCarlo: {
    seeds: number;
    medianTotalR: string;
    p95TotalR: string;
    botBeatPct: string;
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

interface SimOpenPos {
  rule: StrategyRule;
  side: Side;
  entryPrice: number;
  slDist: number;
  stopLoss: number;
  takeProfit: number;
  breakevenMoved: boolean;
  openedTimeSec: number;
  timeExitSec: number;
  riskUsd: Decimal;
  riskThb: Decimal;
  qtyOz: Decimal;
}

interface SimShadowPos {
  rule: StrategyRule;
  side: Side;
  entryPrice: number;
  slDist: number;
  stopLoss: number;
  takeProfit: number;
  breakevenMoved: boolean;
  timeExitSec: number;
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

/**
 * Pure bar-by-bar 60-Day H1 Historical Replay of R1 + R3 + Dual-Wallet + Profit Skim + Circuit Breaker.
 * Conservative intrabar assumption: if both SL and TP fall within the same H1 bar, SL triggers first.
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

    botFree = Decimal.max(new Decimal(0), botFree.plus(pos.riskThb).plus(netThb));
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
      hwm = skim.newHighWaterMarkThb;
      if (skim.toVaultThb.gt(0) && botFree.gte(skim.toVaultThb)) {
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

  // Track both LONG and SHORT hypothetical outcomes at every entry bar for 100-seed Monte Carlo shadow baseline
  const mcEntrySnapshots: Array<{
    rule: StrategyRule;
    entryBarIdx: number;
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
      riskUsd,
      riskThb,
      qtyOz,
    });

    mcEntrySnapshots.push({
      rule,
      entryBarIdx: barIdx,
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
    });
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

    // 1. Manage existing open Bot positions on this H1 bar
    for (let idx = openPos.length - 1; idx >= 0; idx--) {
      const p = openPos[idx];
      // Conservative intrabar order: SL check first, then BE move, then TP, then Time Exit
      const slHit = p.side === 'LONG' ? bar.low <= p.stopLoss : bar.high >= p.stopLoss;
      const tpHit = p.side === 'LONG' ? bar.high >= p.takeProfit : bar.low <= p.takeProfit;

      if (slHit) {
        closeSimPos(idx, p.stopLoss, p.breakevenMoved ? 'BREAKEVEN_SL' : 'STOP_LOSS', bar.time);
        continue;
      }
      if (tpHit) {
        closeSimPos(idx, p.takeProfit, 'TAKE_PROFIT', bar.time);
        continue;
      }

      // Check 90%-to-TP Breakeven for R1
      if (p.rule === 'R1_ROUND50' && !p.breakevenMoved) {
        const beThreshold =
          p.side === 'LONG'
            ? p.entryPrice + 0.9 * (p.takeProfit - p.entryPrice)
            : p.entryPrice - 0.9 * (p.entryPrice - p.takeProfit);
        const reachedBe = p.side === 'LONG' ? bar.high >= beThreshold : bar.low <= beThreshold;
        if (reachedBe) {
          p.stopLoss = p.entryPrice;
          p.breakevenMoved = true;
        }
      }

      if (bar.time + 3600 >= p.timeExitSec) {
        closeSimPos(idx, bar.close, 'TIME_EXIT', bar.time);
      }
    }

    // 2. Manage open Shadow Random positions
    for (let idx = openShadows.length - 1; idx >= 0; idx--) {
      const sh = openShadows[idx];
      const slHit = sh.side === 'LONG' ? bar.low <= sh.stopLoss : bar.high >= sh.stopLoss;
      const tpHit = sh.side === 'LONG' ? bar.high >= sh.takeProfit : bar.low <= sh.takeProfit;
      let exitPx: number | null = null;
      if (slHit) exitPx = sh.stopLoss;
      else if (tpHit) exitPx = sh.takeProfit;
      else {
        if (sh.rule === 'R1_ROUND50' && !sh.breakevenMoved) {
          const beTh =
            sh.side === 'LONG'
              ? sh.entryPrice + 0.9 * (sh.takeProfit - sh.entryPrice)
              : sh.entryPrice - 0.9 * (sh.entryPrice - sh.takeProfit);
          if (sh.side === 'LONG' ? bar.high >= beTh : bar.low <= beTh) {
            sh.stopLoss = sh.entryPrice;
            sh.breakevenMoved = true;
          }
        }
        if (bar.time + 3600 >= sh.timeExitSec) exitPx = bar.close;
      }

      if (exitPx !== null) {
        openShadows.splice(idx, 1);
        const diff = sh.side === 'LONG' ? exitPx - sh.entryPrice : sh.entryPrice - exitPx;
        const { activeCostUsd } = computeTradeCostsUsd(
          cfg.costModel,
          String(sh.entryPrice),
          String(exitPx),
          '1',
        );
        const rVal = sh.slDist > 0 ? (diff - Number(activeCostUsd.toString())) / sh.slDist : 0;
        shadowRValues.push(rVal);
        runShadowR += rVal;
        pushPoint(shadowCurve, bar.time, runShadowR);
      }
    }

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
          );
        }
      }
    }

    // 5. Evaluate R1 Breakout during 07:00–17:59 UTC
    if (cfg.r1Enabled && r1Levels && utcHour >= 7 && utcHour <= 17) {
      const openR1Count = openPos.filter((p) => p.rule === 'R1_ROUND50').length;
      if (openR1Count < 2 && bar.high >= r1Buy && !r1Used.has(r1Buy)) {
        r1Used.add(r1Buy);
        const trig = r1Buy;
        r1Buy += 50;
        const exitSec = Math.min(bar.time + 6 * 3600, dayStartSec + 19 * 3600 + 55 * 60);
        openSimPair(
          'R1_ROUND50',
          'LONG',
          trig,
          r1Levels.slDistance,
          r1Levels.tpDistance,
          bar.time,
          exitSec,
          i,
        );
      } else if (openR1Count < 2 && bar.low <= r1Sell && !r1Used.has(r1Sell)) {
        r1Used.add(r1Sell);
        const trig = r1Sell;
        r1Sell -= 50;
        const exitSec = Math.min(bar.time + 6 * 3600, dayStartSec + 19 * 3600 + 55 * 60);
        openSimPair(
          'R1_ROUND50',
          'SHORT',
          trig,
          r1Levels.slDistance,
          r1Levels.tpDistance,
          bar.time,
          exitSec,
          i,
        );
      }
    }
  }

  // Mark any remaining open position at the final bar close so ending equity is exact
  const finalBar = h1Bars[h1Bars.length - 1];
  while (openPos.length > 0 && finalBar) {
    closeSimPos(openPos.length - 1, finalBar.close, 'TIME_EXIT', finalBar.time);
  }

  // Evaluate 100-seed Monte Carlo Random Direction Baseline over the exact same entry bars
  const simSideR = (snap: (typeof mcEntrySnapshots)[number], side: Side): number => {
    const halfSpread = cfg.costModel === 'MT5_RAW' ? 0.125 : snap.rawEntry * 0.001;
    const entry = side === 'LONG' ? snap.rawEntry + halfSpread : snap.rawEntry - halfSpread;
    let sl = side === 'LONG' ? entry - snap.slDist : entry + snap.slDist;
    const tp = side === 'LONG' ? entry + snap.tpDist : entry - snap.tpDist;
    let beMoved = false;
    let exitPx = finalBar ? finalBar.close : entry;

    for (let k = snap.entryBarIdx + 1; k < h1Bars.length; k++) {
      const b = h1Bars[k];
      const slHit = side === 'LONG' ? b.low <= sl : b.high >= sl;
      const tpHit = side === 'LONG' ? b.high >= tp : b.low <= tp;
      if (slHit) {
        exitPx = sl;
        break;
      }
      if (tpHit) {
        exitPx = tp;
        break;
      }
      if (snap.rule === 'R1_ROUND50' && !beMoved) {
        const beTh =
          side === 'LONG' ? entry + 0.9 * (tp - entry) : entry - 0.9 * (entry - tp);
        if (side === 'LONG' ? b.high >= beTh : b.low <= beTh) {
          sl = entry;
          beMoved = true;
        }
      }
      if (b.time + 3600 >= snap.timeExitSec) {
        exitPx = b.close;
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

  const mcSeeds = 100;
  const mcTotals: number[] = [];
  for (let s = 0; s < mcSeeds; s++) {
    const r = createSeededRng(100003 + s * 7919);
    let tot = 0;
    for (const pair of pairedOutcomes) {
      tot += r() < 0.5 ? pair.longR : pair.shortR;
    }
    mcTotals.push(tot);
  }
  mcTotals.sort((a, b) => a - b);
  const mcMedian = mcTotals.length > 0 ? mcTotals[Math.floor(mcTotals.length / 2)] : 0;
  const mcP95 = mcTotals.length > 0 ? mcTotals[Math.floor(mcTotals.length * 0.95)] : 0;

  const botQuant = computeQuantStats(botRValues);
  const botTotalNum = Number(botQuant.totalR);
  const beatCount = mcTotals.filter((v) => botTotalNum > v).length;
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
    shadowMonteCarlo: {
      seeds: mcSeeds,
      medianTotalR: mcMedian.toFixed(2),
      p95TotalR: mcP95.toFixed(2),
      botBeatPct: ((beatCount / mcSeeds) * 100).toFixed(0),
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
