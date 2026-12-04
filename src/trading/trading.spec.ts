import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import Decimal from 'decimal.js';
import { ApiKeyGuard, productionApiKeyProblem } from '../common/api-key.guard';
import { calculateThaiGold965Baht, classifyBangkokSession } from '../config/assets.config';
import { computeEMA, computeRSI, computeSMA, computeWilderATR } from '../market/indicators';
import { buildBalancedJournalRows, buildPositionCloseLegs } from './ledger.util';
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
import {
  breakoutFillPrice,
  MONTE_CARLO_SAMPLES,
  postEntryRange,
  REPLAY_FILL_MODEL,
  resolveStopsOnBar,
  runHistoricalReplay,
} from './replay.util';
import { TradingService } from './trading.service';
import {
  buildLineBridgeBody,
  buildLineFlexPushBody,
  buildWebhookBody,
  isDiscordWebhookUrl,
  maskWebhookUrl,
  resolveLineBridgeUrl,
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

    const replayCfg = {
      vaultThb: 1000,
      botThb: 1000,
      skimMode: 'HYBRID_50_50' as const,
      skimTriggerPct: 5,
      riskPerTradePct: 1,
      maxDrawdownPct: 15,
      costModel: 'MT5_RAW' as const,
      r1Enabled: true,
      r3Enabled: true,
      r3MacroGuard: true,
      usdThb: 34,
    };
    const res = runHistoricalReplay(h1Bars, d1Bars, replayCfg);

    expect(res.totalTrades).toBeGreaterThan(0);
    expect(res.rCurve.bot.length).toBeGreaterThan(1);
    expect(Number(res.mt5TotalR)).toBeGreaterThan(Number(res.spotTotalR));
    expect(Number(res.endVaultThb)).toBeGreaterThanOrEqual(1000);
    expect(res.shadowMonteCarlo.samples).toBe(MONTE_CARLO_SAMPLES);
    expect(res.fillModel).toBe(REPLAY_FILL_MODEL);
    expect(res.intrabarAmbiguousEntries).toBeGreaterThanOrEqual(0);
    expect(res.intrabarAmbiguousEntries).toBeLessThanOrEqual(res.totalTrades);
    expect(res.shadowMonteCarlo.nullHypothesis).toMatch(/coin-flip direction/);
    expect(Number(res.shadowMonteCarlo.botBeatPct)).toBeGreaterThanOrEqual(0);
    expect(Number(res.shadowMonteCarlo.botBeatPct)).toBeLessThanOrEqual(100);
    const p = Number(res.shadowMonteCarlo.pValue);
    expect(p).toBeGreaterThan(0);
    expect(p).toBeLessThanOrEqual(1);

    // Deterministic: the same input gives the same result, Monte Carlo included
    expect(runHistoricalReplay(h1Bars, d1Bars, replayCfg)).toEqual(res);
  });

  it('replay fills: SL beats TP in one bar, gaps fill at the open, R1 entry bar uses the post-entry path', () => {
    const bar = (open: number, high: number, low: number, close = open) => ({ time: 0, open, high, low, close, volume: 1 });

    // Both SL (100) and TP (110) inside the bar → SL
    expect(resolveStopsOnBar('LONG', 100, 110, bar(105, 111, 99))).toEqual({ price: 100, hit: 'SL' });
    // Bar opens below the LONG stop → filled at the open, not at the stop (loss bigger than 1R)
    expect(resolveStopsOnBar('LONG', 100, 110, bar(97, 101, 96))).toEqual({ price: 97, hit: 'SL' });
    // Bar opens above the SHORT stop → filled at the open
    expect(resolveStopsOnBar('SHORT', 100, 90, bar(103, 104, 99))).toEqual({ price: 103, hit: 'SL' });
    // TP only
    expect(resolveStopsOnBar('LONG', 100, 110, bar(105, 112, 101))).toEqual({ price: 110, hit: 'TP' });
    expect(resolveStopsOnBar('LONG', 100, 110, bar(105, 108, 101))).toBeNull();

    // Intrabar (R1) entry bar, LONG filled at 106:
    // open nearer the low → path O→L→H→C: the low (99) printed BEFORE the entry is not a stop-out
    expect(postEntryRange(bar(104, 112, 99, 111), 106)).toEqual({ low: 106, high: 112 });
    expect(resolveStopsOnBar('LONG', 100, 110, bar(104, 112, 99, 111), 106)).toEqual({ price: 110, hit: 'TP' });
    // open nearer the high → path O→H→L→C: the entry happens on the way up, the low comes after it
    expect(postEntryRange(bar(104, 108, 99, 107), 106)).toEqual({ low: 99, high: 108 });
    expect(resolveStopsOnBar('LONG', 100, 110, bar(104, 108, 99, 107), 106)).toEqual({ price: 100, hit: 'SL' });
    // After the entry both are reachable → SL still wins
    expect(resolveStopsOnBar('LONG', 100, 110, bar(104, 112, 99, 99.5), 106)).toEqual({ price: 100, hit: 'SL' });
    // Neither reachable after the entry
    expect(resolveStopsOnBar('LONG', 100, 110, bar(105, 108, 104, 107), 106)).toBeNull();
    // SHORT mirror: open nearer the high → O→H→L→C, the high (101) before the entry at 95 does not count
    expect(resolveStopsOnBar('SHORT', 100, 90, bar(97, 101, 89, 90), 95)).toEqual({ price: 90, hit: 'TP' });

    // Breakout entries: a gap through the level fills at the open, never at the better level price
    expect(breakoutFillPrice('LONG', 4500, bar(4510, 4520, 4505))).toBe(4510);
    expect(breakoutFillPrice('LONG', 4500, bar(4490, 4520, 4485))).toBe(4500);
    expect(breakoutFillPrice('SHORT', 4450, bar(4440, 4445, 4430))).toBe(4440);
    expect(breakoutFillPrice('SHORT', 4450, bar(4460, 4462, 4440))).toBe(4450);
  });

  it('enforces True Double-Entry Ledger conservation (SUM === 0.0000) and rejects unbalanced journals', () => {
    // Unbalanced legs must throw synchronously before DB write
    expect(() =>
      buildBalancedJournalRows('acc-1', [
        { wallet: 'BOT_FREE', type: 'DEPOSIT', amountThb: new Decimal('100.0000'), memo: 'debit' },
        { wallet: 'EXTERNAL', type: 'DEPOSIT', amountThb: new Decimal('-99.9999'), memo: 'bad credit' },
      ]),
    ).toThrow(/Unbalanced double-entry journal/);

    expect(() =>
      buildBalancedJournalRows('acc-1', [
        { wallet: 'BOT_FREE', type: 'DEPOSIT', amountThb: new Decimal('0'), memo: 'single leg' },
      ]),
    ).toThrow(/at least 2 legs/);

    // Profit, loss, and sub-satang fractional closes must all sum strictly to 0.0000
    const scenarios = [
      { margin: '10.0000', gross: '20.12345', cost: '0.18765', net: '19.9358' },
      { margin: '15.2500', gross: '-15.2500', cost: '0.3125', net: '-15.5625' },
      { margin: '10.0000', gross: '0.0000', cost: '0.0000', net: '0.0000' },
    ];
    for (const sc of scenarios) {
      const legs = buildPositionCloseLegs({
        marginThb: new Decimal(sc.margin),
        grossPnlThb: new Decimal(sc.gross),
        costThb: new Decimal(sc.cost),
        netPnlThb: new Decimal(sc.net),
        botAfterRelease: new Decimal('1000'),
        botFinalFree: new Decimal('1000').plus(sc.net),
        releaseMemo: 'release',
        closeMemo: 'close',
      });
      const rows = buildBalancedJournalRows('acc-1', legs, 'pos-1');
      const total = rows.reduce((s, r) => s.plus(r.amountThb.toString()), new Decimal(0));
      expect(total.isZero()).toBe(true);
      // Every leg in the journal shares one journalId
      expect(new Set(rows.map((r) => r.journalId)).size).toBe(1);
    }
  });

  it('ApiKeyGuard rejects missing/wrong keys with 401 when API_KEY is set and allows valid keys', () => {
    const guard = new ApiKeyGuard();
    const prevKey = process.env.API_KEY;
    const prevEnv = process.env.NODE_ENV;
    const makeCtx = (headers: Record<string, string>) =>
      ({
        switchToHttp: () => ({
          getRequest: () => ({ headers }),
        }),
      }) as unknown as ExecutionContext;

    try {
      process.env.NODE_ENV = 'test';
      delete process.env.API_KEY;
      // Local development without a key: allowed (bootstrap logs a warning)
      expect(guard.canActivate(makeCtx({}))).toBe(true);

      process.env.API_KEY = 'super-secret-quant-key';
      expect(() => guard.canActivate(makeCtx({}))).toThrow(UnauthorizedException);
      expect(() => guard.canActivate(makeCtx({ 'x-api-key': 'wrong-key' }))).toThrow(
        UnauthorizedException,
      );
      expect(guard.canActivate(makeCtx({ 'x-api-key': 'super-secret-quant-key' }))).toBe(true);
      expect(
        guard.canActivate(makeCtx({ authorization: 'Bearer super-secret-quant-key' })),
      ).toBe(true);
    } finally {
      if (prevKey === undefined) delete process.env.API_KEY;
      else process.env.API_KEY = prevKey;
      process.env.NODE_ENV = prevEnv;
    }
  });

  it('ApiKeyGuard fails closed in production when API_KEY is missing, and bootstrap refuses weak keys', () => {
    const guard = new ApiKeyGuard();
    const prevKey = process.env.API_KEY;
    const prevEnv = process.env.NODE_ENV;
    const ctx = {
      switchToHttp: () => ({ getRequest: () => ({ headers: {} }) }),
    } as unknown as ExecutionContext;

    try {
      process.env.NODE_ENV = 'production';
      delete process.env.API_KEY;
      expect(() => guard.canActivate(ctx)).toThrow(UnauthorizedException);
      expect(productionApiKeyProblem()).toMatch(/not set/);

      process.env.API_KEY = 'short';
      expect(productionApiKeyProblem()).toMatch(/shorter than/);

      process.env.API_KEY = '0123456789abcdef0123456789abcdef';
      expect(productionApiKeyProblem()).toBeNull();
    } finally {
      if (prevKey === undefined) delete process.env.API_KEY;
      else process.env.API_KEY = prevKey;
      process.env.NODE_ENV = prevEnv;
    }
  });

  it('never exposes a stored webhook URL and resolves the LINE bridge URL from server config only', () => {
    expect(maskWebhookUrl('https://discord.com/api/webhooks/123/SECRET-TOKEN')).toBe(
      'https://discord.com/…',
    );
    expect(maskWebhookUrl(null)).toBeNull();

    const prev = process.env.LINE_BRIDGE_URL;
    try {
      delete process.env.LINE_BRIDGE_URL;
      expect(resolveLineBridgeUrl()).toBe('http://127.0.0.1:8081/api/notify');
      process.env.LINE_BRIDGE_URL = 'http://line-bot:8081/api/notify';
      expect(resolveLineBridgeUrl()).toBe('http://line-bot:8081/api/notify');
    } finally {
      if (prev === undefined) delete process.env.LINE_BRIDGE_URL;
      else process.env.LINE_BRIDGE_URL = prev;
    }
  });

  it('evaluates auto SL/TP strictly on Bid (LONG) / Ask (SHORT) and ignores last-price wicks', async () => {
    const longPos = {
      id: 'pos-long-1',
      accountId: 'personal-gold-account',
      symbol: 'PAXGUSDT',
      rule: 'R1_ROUND50',
      side: 'LONG',
      status: 'OPEN',
      isSimulated: false,
      entryPrice: new Decimal('4500'),
      stopLoss: new Decimal('4490'),
      takeProfit: new Decimal('4520'),
      breakevenMoved: false,
      timeExitAt: null,
    };

    const prismaMock = {
      position: { findMany: jest.fn().mockResolvedValue([longPos]), update: jest.fn() },
      shadowTrade: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const svc = new TradingService(
      prismaMock as never,
      {} as never,
      { emit: jest.fn() } as never,
    );
    const closeSpy = jest.spyOn(svc, 'closePosition').mockResolvedValue({} as never);

    // Last price (4488) crosses SL (4490), but executable bestBid (4491) has NOT -> MUST NOT close!
    await svc.evaluateOpenPositions({
      symbol: 'PAXGUSDT',
      price: '4488.00',
      bestBid: '4491.00',
      bestAsk: '4492.00',
      spreadUsd: '1.00',
      hasBook: true,
      open24h: '4500.00',
      high24h: '4530',
      low24h: '4470',
      volume24hQuote: '1000000',
      changePct24h: '0.1',
      usdThb: '34.0',
      thaiGold965Baht: '72000',
      session: 'LONDON',
      updatedAt: new Date().toISOString(),
    });
    expect(closeSpy).not.toHaveBeenCalled();

    // Now bestBid (4489.50) crosses SL (4490) even though last price is 4495 -> MUST close at bestBid!
    await svc.evaluateOpenPositions({
      symbol: 'PAXGUSDT',
      price: '4495.00',
      bestBid: '4489.50',
      bestAsk: '4490.50',
      spreadUsd: '1.00',
      hasBook: true,
      open24h: '4500.00',
      high24h: '4530',
      low24h: '4470',
      volume24hQuote: '1000000',
      changePct24h: '0.1',
      usdThb: '34.0',
      thaiGold965Baht: '72000',
      session: 'LONDON',
      updatedAt: new Date().toISOString(),
    });
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledWith('pos-long-1', 'STOP_LOSS', '4489.50');
  });

  it('never triggers or fills an exit before a real order-book quote exists (hasBook=false)', async () => {
    const longPos = {
      id: 'pos-long-nobook',
      side: 'LONG',
      rule: 'R1_ROUND50',
      isSimulated: false,
      entryPrice: new Decimal('4500'),
      stopLoss: new Decimal('4490'),
      takeProfit: new Decimal('4520'),
      breakevenMoved: false,
      timeExitAt: null,
    };
    const prismaMock = {
      position: { findMany: jest.fn().mockResolvedValue([longPos]) },
      shadowTrade: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const svc = new TradingService(prismaMock as never, {} as never, { emit: jest.fn() } as never);
    const closeSpy = jest.spyOn(svc, 'closePosition').mockResolvedValue({} as never);

    // Without a book, bid/ask are just the last trade (4480 < SL) — must be ignored entirely
    await svc.evaluateOpenPositions({
      symbol: 'PAXGUSDT',
      price: '4480.00',
      bestBid: '4480.00',
      bestAsk: '4480.00',
      spreadUsd: '0.00',
      hasBook: false,
      open24h: '4500.00',
      high24h: '4530',
      low24h: '4470',
      volume24hQuote: '1000000',
      changePct24h: '0.1',
      usdThb: '34.0',
      thaiGold965Baht: '72000',
      session: 'LONDON',
      updatedAt: new Date().toISOString(),
    });
    expect(prismaMock.position.findMany).not.toHaveBeenCalled();
    expect(closeSpy).not.toHaveBeenCalled();
  });
});
