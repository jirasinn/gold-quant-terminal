import Decimal from 'decimal.js';
import { calculateThaiGold965Baht, classifyBangkokSession } from '../config/assets.config';
import { computeEMA, computeRSI, computeSMA, computeWilderATR } from '../market/indicators';
import { checkStopTrigger, computePositionPnl } from './pnl.util';
import {
  checkBreakevenTrigger,
  computeD1MacroRegime,
  computeQuantStats,
  computeR1Levels,
  computeR1TimeExit,
  computeR3Evaluation,
  computeR3TimeExit,
  computeTradeCostsUsd,
  evaluateProfitSkim,
} from './quant.util';
import { runHistoricalReplay } from './replay.util';
import {
  buildLineBridgeBody,
  buildLineFlexPushBody,
  buildWebhookBody,
  isDiscordWebhookUrl,
} from './webhook.util';

describe('Gold Quant Terminal — Core Math, Indicators & Deterministic Rules', () => {
  it('computes exact Decimal P&L for LONG and SHORT positions', () => {
    expect(computePositionPnl('LONG', '3600', '3636', '0.5').toFixed(2)).toBe('18.00');
    expect(computePositionPnl('SHORT', '3600', '3564', '0.5').toFixed(2)).toBe('18.00');
    expect(computePositionPnl('LONG', '3600', '3580', '0.5').toFixed(2)).toBe('-10.00');
  });

  it('triggers STOP_LOSS and TAKE_PROFIT accurately for LONG and SHORT', () => {
    expect(checkStopTrigger('LONG', '3590', '3595', '3650')).toBe('STOP_LOSS');
    expect(checkStopTrigger('LONG', '3650', '3595', '3650')).toBe('TAKE_PROFIT');
    expect(checkStopTrigger('LONG', '3620', '3595', '3650')).toBeNull();

    expect(checkStopTrigger('SHORT', '3610', '3605', '3550')).toBe('STOP_LOSS');
    expect(checkStopTrigger('SHORT', '3549', '3605', '3550')).toBe('TAKE_PROFIT');
  });

  it('computes Thai Gold 96.5% baht-weight fair value accurately', () => {
    expect(calculateThaiGold965Baht('2700', '34.00')).toBe('43417');
  });

  it('classifies Bangkok market sessions accurately', () => {
    expect(classifyBangkokSession(new Date('2026-12-02T03:00:00Z'))).toBe('ASIA');
    expect(classifyBangkokSession(new Date('2026-12-02T08:00:00Z'))).toBe('LONDON');
    expect(classifyBangkokSession(new Date('2026-12-02T13:30:00Z'))).toBe('NEW_YORK');
  });

  it('computes EMA, SMA, RSI and Wilder ATR(14) accurately', () => {
    const bars = Array.from({ length: 40 }, (_, i) => ({
      time: 1700000000 + i * 3600,
      open: 3500 + i * 2,
      high: 3510 + i * 2,
      low: 3495 + i * 2,
      close: 3500 + i * 2,
      volume: 100,
    }));
    const ema20 = computeEMA(bars, 20);
    const sma20 = computeSMA(bars, 20);
    const rsi14 = computeRSI(bars, 14);
    const atr14 = computeWilderATR(bars, 14);

    expect(ema20.length).toBe(21);
    expect(sma20.length).toBe(21);
    expect(rsi14[rsi14.length - 1].value).toBe(100);
    // Constant TR = 15 (high - low = 15, prevClose within bar) -> Wilder ATR converges to 15
    expect(atr14[atr14.length - 1].value).toBeCloseTo(15, 2);
  });

  it('computes exact R1 ($50 Round-Number Breakout) levels matching gold-ai-source spec', () => {
    // p0 = 4320, a = 16 -> p0+0.25a = 4324 -> floor(4324/50)+1 = 87 -> B = 4350
    // p0-0.25a = 4316 -> ceil(4316/50)-1 = 86 -> S = 4300
    const r1 = computeR1Levels(4320, 16);
    expect(r1.buyLevel).toBe(4350);
    expect(r1.sellLevel).toBe(4300);
    expect(r1.slDistance).toBe(24); // 1.5 * 16
    expect(r1.tpDistance).toBe(48); // 2R

    // When p0 is very close to 4350 (e.g. 4348, a = 16 -> 4348+4 = 4352), B skips to 4400
    const r1Close = computeR1Levels(4348, 16);
    expect(r1Close.buyLevel).toBe(4400);
    // Minimum SL clamp = $2.5
    const r1LowVol = computeR1Levels(4320, 1);
    expect(r1LowVol.slDistance).toBe(2.5);
  });

  it('computes exact R3 (London Morning Momentum) move & signal', () => {
    const bull = computeR3Evaluation(4352.95, 4315.01, 20.18);
    expect(bull.moveInAtr).toBeCloseTo(1.88, 2);
    expect(bull.signal).toBe('LONG');
    expect(bull.slDistance).toBe(40.36);
    expect(bull.tpDistance).toBe(80.72);

    const flat = computeR3Evaluation(4320, 4315, 20);
    expect(flat.signal).toBeNull();

    const bear = computeR3Evaluation(4280, 4315, 20);
    expect(bear.signal).toBe('SHORT');
  });

  it('classifies D1 Macro Regime (BULL / BEAR / MIXED)', () => {
    const bullBars = Array.from({ length: 210 }, (_, i) => ({
      time: i * 86400,
      open: 2000 + i * 5,
      high: 2010 + i * 5,
      low: 1990 + i * 5,
      close: 2005 + i * 5,
      volume: 1000,
    }));
    expect(computeD1MacroRegime(bullBars).regime).toBe('BULL');

    const bearBars = Array.from({ length: 210 }, (_, i) => ({
      time: i * 86400,
      open: 4000 - i * 5,
      high: 4010 - i * 5,
      low: 3990 - i * 5,
      close: 3995 - i * 5,
      volume: 1000,
    }));
    expect(computeD1MacroRegime(bearBars).regime).toBe('BEAR');
  });

  it('triggers 90%-to-TP Breakeven strictly at >= 90% progress', () => {
    // Entry 4000, TP 4100 -> 90% = 4090
    expect(checkBreakevenTrigger('LONG', '4089.99', '4000', '4100')).toBe(false);
    expect(checkBreakevenTrigger('LONG', '4090.00', '4000', '4100')).toBe(true);

    // SHORT Entry 4000, TP 3900 -> 90% = 3910
    expect(checkBreakevenTrigger('SHORT', '3910.01', '4000', '3900')).toBe(false);
    expect(checkBreakevenTrigger('SHORT', '3910.00', '4000', '3900')).toBe(true);
  });

  it('computes R1 (6h or 19:55 UTC) and R3 (20:00 UTC) zero-overnight-swap time exits', () => {
    const earlyOpen = new Date('2026-12-02T08:00:00Z');
    expect(computeR1TimeExit(earlyOpen).toISOString()).toBe('2026-12-02T14:00:00.000Z');

    const lateOpen = new Date('2026-12-02T16:30:00Z');
    expect(computeR1TimeExit(lateOpen).toISOString()).toBe('2026-12-02T19:55:00.000Z');

    expect(computeR3TimeExit(earlyOpen).toISOString()).toBe('2026-12-02T20:00:00.000Z');
  });

  it('computes MT5 Raw vs Binance Spot cost drag accurately', () => {
    const costs = computeTradeCostsUsd('MT5_RAW', '4500', '4550', '0.01');
    // MT5: 0.01 * $0.25 = $0.0025; Spot: 0.01 * $4525 * 0.002 = $0.0905 (~36x higher!)
    expect(costs.mt5CostUsd.toFixed(4)).toBe('0.0025');
    expect(costs.spotCostUsd.toFixed(4)).toBe('0.0905');
    expect(costs.activeCostUsd.toFixed(4)).toBe('0.0025');
  });

  it('evaluates +5% Portfolio Profit Skim cleanly across HYBRID_50_50, SKIM_100 and COMPOUND', () => {
    // Below +5% target (1049 < 1050) -> no skim
    const noSkim = evaluateProfitSkim(
      new Decimal('1049'),
      new Decimal('1000'),
      new Decimal('5'),
      'HYBRID_50_50',
    );
    expect(noSkim.triggered).toBe(false);

    // Hit +5% (1060 vs HWM 1000 -> excess 60): HYBRID sends 30 to Vault, compounds 30 -> HWM 1030
    const hybrid = evaluateProfitSkim(
      new Decimal('1060'),
      new Decimal('1000'),
      new Decimal('5'),
      'HYBRID_50_50',
    );
    expect(hybrid.triggered).toBe(true);
    expect(hybrid.toVaultThb.toFixed(2)).toBe('30.00');
    expect(hybrid.newHighWaterMarkThb.toFixed(2)).toBe('1030.00');

    // SKIM_100 sends all 60 to Vault, keeps HWM at 1000
    const skim100 = evaluateProfitSkim(
      new Decimal('1060'),
      new Decimal('1000'),
      new Decimal('5'),
      'SKIM_100',
    );
    expect(skim100.toVaultThb.toFixed(2)).toBe('60.00');
    expect(skim100.newHighWaterMarkThb.toFixed(2)).toBe('1000.00');

    // COMPOUND keeps all 60 in Bot, advances HWM to 1060
    const comp = evaluateProfitSkim(
      new Decimal('1060'),
      new Decimal('1000'),
      new Decimal('5'),
      'COMPOUND',
    );
    expect(comp.toVaultThb.toFixed(2)).toBe('0.00');
    expect(comp.newHighWaterMarkThb.toFixed(2)).toBe('1060.00');
  });

  it('computes R-multiple t-statistic and verdict accurately', () => {
    const sample = Array.from({ length: 20 }, (_, i) => (i % 3 === 0 ? -1 : 1.5));
    const stats = computeQuantStats(sample);
    expect(stats.sampleCount).toBe(20);
    expect(Number(stats.avgR)).toBeGreaterThan(0.5);
    expect(stats.tStatNum).toBeGreaterThan(2);
  });

  it('formats Discord Webhook URLs as rich embeds and generic URLs as flat JSON', () => {
    const discordUrl = 'https://discord.com/api/webhooks/123456/abcdef';
    const genericUrl = 'https://webhook.site/test-uuid';
    expect(isDiscordWebhookUrl(discordUrl)).toBe(true);
    expect(isDiscordWebhookUrl(genericUrl)).toBe(false);

    const discordBody = buildWebhookBody(discordUrl, {
      event: 'POSITION_CLOSED',
      title: 'Test Close',
      description: 'R1 TP',
      color: 'good',
      fields: [{ name: 'Result', value: '+2.00R' }],
    });
    expect(Array.isArray(discordBody.embeds)).toBe(true);

    const genericBody = buildWebhookBody(genericUrl, {
      event: 'TEST',
      title: 'Ping',
      description: 'OK',
      color: 'blue',
    });
    expect(genericBody.event).toBe('TEST');
    expect(genericBody.text).toContain('Ping');

    const lineBridge = buildLineBridgeBody('U12345', {
      event: 'POSITION_CLOSED',
      title: 'ปิดไม้ R1 LONG',
      description: 'TP 2R',
      color: 'good',
      fields: [{ name: 'ผลลัพธ์', value: '+1.99R' }],
    });
    expect(lineBridge.toUserId).toBe('U12345');
    expect(lineBridge.event).toBe('POSITION_CLOSED');

    const lineDirect = buildLineFlexPushBody('U12345', {
      event: 'DAILY_SUMMARY',
      title: 'สรุปพอร์ตประจำวัน',
      description: 'ตู้เซฟ ฿1,057.66',
      color: 'gold',
      fields: [{ name: 'ตู้เซฟ', value: '฿1,057.66' }],
    });
    expect(lineDirect.to).toBe('U12345');
    const msgs = lineDirect.messages as Array<{ type: string; altText: string }>;
    expect(msgs[0].type).toBe('flex');
    expect(msgs[0].altText).toContain('สรุปพอร์ตประจำวัน');
  });

  it('runs deterministic 60-day replay with Dual-Wallet, Profit Skim, Shadow Baseline & Cost comparison', () => {
    // Synthesize 400 hourly bars (~16 days) starting Monday 2026-10-05 00:00 UTC with clear upward breakout moves
    const startSec = Math.floor(Date.UTC(2026, 9, 5, 0, 0, 0) / 1000);
    const h1Bars = Array.from({ length: 400 }, (_, i) => {
      const hour = i % 24;
      const base = 3600 + Math.floor(i / 24) * 35 + (hour >= 7 && hour <= 17 ? (hour - 6) * 7 : 0);
      return {
        time: startSec + i * 3600,
        open: base,
        high: base + 14,
        low: base - 6,
        close: base + 5,
        volume: 500,
      };
    });

    const d1Start = startSec - 220 * 86400;
    const d1Bars = Array.from({ length: 240 }, (_, i) => ({
      time: d1Start + i * 86400,
      open: 3000 + i * 3,
      high: 3020 + i * 3,
      low: 2990 + i * 3,
      close: 3010 + i * 3,
      volume: 10000,
    }));

    const res = runHistoricalReplay(h1Bars, d1Bars, {
      vaultThb: 1000,
      botThb: 1000,
      skimMode: 'HYBRID_50_50',
      skimTriggerPct: 5,
      riskPerTradePct: 1,
      maxDrawdownPct: 15,
      costModel: 'MT5_RAW',
      r1Enabled: true,
      r3Enabled: true,
      r3MacroGuard: true,
      usdThb: 34,
    });

    expect(res.totalTrades).toBeGreaterThan(0);
    expect(res.rCurve.bot.length).toBeGreaterThan(1);
    expect(Number(res.mt5TotalR)).toBeGreaterThan(Number(res.spotTotalR));
    expect(Number(res.endVaultThb)).toBeGreaterThanOrEqual(1000);
  });
});
