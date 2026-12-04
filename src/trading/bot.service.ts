import {
  BadRequestException,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { Side } from '@prisma/client';
import { CandleBar, computeWilderATR } from '../market/indicators';
import { GOLD_TICK_EVENT, GoldTick, MarketService } from '../market/market.service';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import { SimulateSignalDto } from './dto/trading.dto';
import {
  BangkokClockState,
  computeBangkokClockState,
  computeD1MacroRegime,
  computeR1Levels,
  computeR3Evaluation,
  D1MacroState,
  MAX_CONCURRENT_R1,
  R1Levels,
  R3Evaluation,
} from './quant.util';
import { ReplayResult, runHistoricalReplay } from './replay.util';
import { PERSONAL_ACCOUNT_ID, TradingService } from './trading.service';

export interface BotDecisionLog {
  at: string;
  rule: 'R1' | 'R3' | 'SYSTEM';
  level: 'INFO' | 'SIGNAL' | 'WARN';
  messageTh: string;
  messageEn: string;
}

interface PersistedDailyBotState {
  utcDayKey: string;
  r1Anchor: R1Levels | null;
  r1IsPreview: boolean;
  r1BuyLevel: number | null;
  r1SellLevel: number | null;
  r1UsedLevels: number[];
  r3FiredSlots: Array<'07' | '09'>;
}

const DAILY_STATE_KEY_PREFIX = 'gt:bot:daily:';
const MT5_REFERENCE_MAX_SPREAD_USD = 0.6;
const PAXG_FEED_ABNORMAL_SPREAD_USD = 2.5;
export const MAX_CONCURRENT_LIVE_R1 = MAX_CONCURRENT_R1;
const DAILY_SUMMARY_RETRY_BACKOFF_SEC = 300;

@Injectable()
export class BotService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BotService.name);
  private refreshTimer: NodeJS.Timeout | null = null;
  private processingTick = false;

  private utcDayKey = '';
  private r1Anchor: R1Levels | null = null;
  private r1IsPreview = true;
  private r1BuyLevel: number | null = null;
  private r1SellLevel: number | null = null;
  private readonly r1UsedLevels = new Set<number>();

  private r3LatestEval: R3Evaluation | null = null;
  private readonly r3FiredSlots = new Set<'07' | '09'>();

  private d1Macro: D1MacroState = {
    regime: 'INSUFFICIENT_DATA',
    lastClosedClose: null,
    close40dAgo: null,
    sma200: null,
    above40d: null,
    aboveSma200: null,
  };

  private latestH1Atr = 15;
  private readonly logs: BotDecisionLog[] = [];

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly market: MarketService,
    private readonly trading: TradingService,
  ) {}

  onModuleInit(): void {
    const enabled = this.config.get<string>('MARKET_STREAM_ENABLED', 'true') !== 'false';
    if (!enabled) return;

    void this.refreshMarketContext();
    this.refreshTimer = setInterval(() => void this.refreshMarketContext(), 20_000);
  }

  onModuleDestroy(): void {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
  }

  private pushLog(
    rule: BotDecisionLog['rule'],
    level: BotDecisionLog['level'],
    messageTh: string,
    messageEn: string,
  ): void {
    this.logs.unshift({
      at: new Date().toISOString(),
      rule,
      level,
      messageTh,
      messageEn,
    });
    if (this.logs.length > 25) this.logs.pop();
  }

  private async persistDailyState(): Promise<void> {
    if (!this.utcDayKey) return;
    const payload: PersistedDailyBotState = {
      utcDayKey: this.utcDayKey,
      r1Anchor: this.r1Anchor,
      r1IsPreview: this.r1IsPreview,
      r1BuyLevel: this.r1BuyLevel,
      r1SellLevel: this.r1SellLevel,
      r1UsedLevels: Array.from(this.r1UsedLevels),
      r3FiredSlots: Array.from(this.r3FiredSlots),
    };
    await this.redis.setJson(`${DAILY_STATE_KEY_PREFIX}${this.utcDayKey}`, payload, 129_600);
  }

  private async hydrateOrResetDailyState(dayKey: string): Promise<void> {
    if (this.utcDayKey === dayKey) return;
    this.utcDayKey = dayKey;
    this.r1Anchor = null;
    this.r1IsPreview = true;
    this.r1BuyLevel = null;
    this.r1SellLevel = null;
    this.r1UsedLevels.clear();
    this.r3FiredSlots.clear();

    const saved = await this.redis.getJson<PersistedDailyBotState>(
      `${DAILY_STATE_KEY_PREFIX}${dayKey}`,
    );
    if (saved && saved.utcDayKey === dayKey) {
      this.r1Anchor = saved.r1Anchor;
      this.r1IsPreview = saved.r1IsPreview;
      this.r1BuyLevel = saved.r1BuyLevel;
      this.r1SellLevel = saved.r1SellLevel;
      for (const lvl of saved.r1UsedLevels ?? []) this.r1UsedLevels.add(lvl);
      for (const slot of saved.r3FiredSlots ?? []) this.r3FiredSlots.add(slot);
      this.pushLog(
        'SYSTEM',
        'INFO',
        `กู้คืนสถานะบอทประจำวัน (${dayKey}) จาก Redis สำเร็จ (ใช้แล้ว ${this.r1UsedLevels.size} แนว R1 · เช็กแล้ว ${this.r3FiredSlots.size} รอบ R3)`,
        `Hydrated daily state (${dayKey}) from Redis (${this.r1UsedLevels.size} R1 levels used, ${this.r3FiredSlots.size} R3 slots checked)`,
      );
      return;
    }

    this.pushLog(
      'SYSTEM',
      'INFO',
      `เริ่มต้นรอบวันใหม่ (${dayKey} UTC) · เตรียมคำนวณระดับ R1 ตอน 14:00 ไทย`,
      `Started new UTC trading day (${dayKey}) · Awaiting 07:00 UTC R1 anchor`,
    );
  }

  async refreshMarketContext(): Promise<void> {
    const now = new Date();
    const clock = computeBangkokClockState(now);
    await this.hydrateOrResetDailyState(clock.utcDayKey);

    const [h1Bars, d1Bars] = await Promise.all([
      this.market.getRawKlines('1h', 120),
      this.market.getRawKlines('1d', 230),
    ]);

    if (d1Bars.length > 0) {
      this.d1Macro = computeD1MacroRegime(d1Bars);
    }

    if (h1Bars.length < 20) return;

    const atrSeries = computeWilderATR(h1Bars, 14);
    const atrByTime = new Map<number, number>(atrSeries.map((pt) => [pt.time, pt.value]));
    if (atrSeries.length > 0) {
      const closedAtrIdx = Math.max(0, atrSeries.length - 2);
      this.latestH1Atr = atrSeries[closedAtrIdx].value;
    }

    const dayStartUtcSec = Math.floor(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0) / 1000,
    );
    const bar00 = h1Bars.find((b) => b.time === dayStartUtcSec);
    const bar06 = h1Bars.find((b) => b.time === dayStartUtcSec + 6 * 3600);
    const bar07 = h1Bars.find((b) => b.time === dayStartUtcSec + 7 * 3600);
    const bar08 = h1Bars.find((b) => b.time === dayStartUtcSec + 8 * 3600);

    // 1. Anchor R1 strictly from today's 07:00 UTC open (p0) + 06:00 UTC Wilder ATR
    if (bar07 && bar06) {
      const atr06 = atrByTime.get(bar06.time) ?? this.latestH1Atr;
      const computed = computeR1Levels(bar07.open, atr06);
      if (!this.r1Anchor || this.r1IsPreview) {
        this.r1Anchor = computed;
        this.r1IsPreview = false;
        this.r1BuyLevel = computed.buyLevel;
        this.r1SellLevel = computed.sellLevel;
        await this.persistDailyState();
        this.pushLog(
          'R1',
          'INFO',
          `ล็อกแผน R1 ประจำวันแล้ว: p0=$${computed.anchorPrice} · ATR(Wilder)=$${computed.atrWilder} · แนวซื้อ B=$${computed.buyLevel} / แนวขาย S=$${computed.sellLevel}`,
          `Locked R1 daily plan: p0=$${computed.anchorPrice} · Wilder ATR=$${computed.atrWilder} · Buy B=$${computed.buyLevel} / Sell S=$${computed.sellLevel}`,
        );
      }
    } else if (!this.r1Anchor || this.r1IsPreview) {
      const refBar = h1Bars[h1Bars.length - 1];
      const preview = computeR1Levels(refBar.close, this.latestH1Atr);
      this.r1Anchor = preview;
      this.r1IsPreview = true;
      this.r1BuyLevel = preview.buyLevel;
      this.r1SellLevel = preview.sellLevel;
    }

    // 2. Compute live R3 Morning Momentum reading
    const closedBar = h1Bars[h1Bars.length - 2] ?? h1Bars[h1Bars.length - 1];
    const dayOpen = bar00?.open ?? closedBar.open;
    const closedAtr = atrByTime.get(closedBar.time) ?? this.latestH1Atr;
    this.r3LatestEval = computeR3Evaluation(closedBar.close, dayOpen, closedAtr);

    // 3. Evaluate R3 scheduled triggers (07:00 & 09:00 UTC = 14:00 & 16:00 BKK)
    const utcHour = now.getUTCHours();
    if (clock.isWeekdayUtc && bar00) {
      if (utcHour === 7 && bar06 && !this.r3FiredSlots.has('07')) {
        const atr06 = atrByTime.get(bar06.time) ?? this.latestH1Atr;
        await this.tryTriggerR3Slot('07', bar06, bar00.open, atr06);
      }
      if (utcHour === 9 && bar08 && !this.r3FiredSlots.has('09')) {
        const atr08 = atrByTime.get(bar08.time) ?? this.latestH1Atr;
        await this.tryTriggerR3Slot('09', bar08, bar00.open, atr08);
      }
    }

    // 4. Daily Summary at 20:05 UTC (03:05 BKK, right after all R1/R3 trades auto-close)
    if (clock.isWeekdayUtc && utcHour === 20 && now.getUTCMinutes() >= 5) {
      await this.maybeSendDailySummary(clock.utcDayKey);
    }
  }

  /**
   * Sends the daily summary at most once per UTC day, retrying failures with a back-off.
   *  - "sent" marker is written only AFTER a successful send (a crash mid-send means a retry,
   *    never a silently lost summary).
   *  - an "attempt" claim (SET NX, 5-minute TTL) serialises attempts and spaces out retries, so a
   *    failing webhook is retried ~11 times in the hour instead of on every 20-second refresh.
   */
  async maybeSendDailySummary(utcDayKey: string): Promise<void> {
    const sentKey = `gt:bot:daily-summary:sent:${utcDayKey}`;
    const attemptKey = `gt:bot:daily-summary:attempt:${utcDayKey}`;
    if (await this.redis.hasKey(sentKey)) return;
    if (!(await this.redis.acquireOnceKey(attemptKey, DAILY_SUMMARY_RETRY_BACKOFF_SEC))) return;

    try {
      const res = await this.trading.sendDailySummary(false);
      if (res.sent || res.skipped === 'DISABLED') {
        await this.redis.acquireOnceKey(sentKey, 129_600);
      }
      if (res.sent) {
        this.pushLog(
          'SYSTEM',
          'INFO',
          'ส่งสรุปพอร์ตประจำวัน 03:05 น. เรียบร้อยแล้ว',
          'Sent 03:05 BKK daily portfolio summary',
        );
      } else if (res.skipped !== 'DISABLED') {
        this.logger.warn(`Daily summary not delivered — will retry in ${DAILY_SUMMARY_RETRY_BACKOFF_SEC}s`);
      }
    } catch (err) {
      // The attempt claim expires on its own, so the next try happens after the back-off
      this.logger.error(`Daily summary failed: ${(err as Error).message} — will retry after back-off`);
    }
  }

  private async tryTriggerR3Slot(
    slot: '07' | '09',
    closedBar: CandleBar,
    dayOpen: number,
    atrWilder: number,
  ): Promise<void> {
    this.r3FiredSlots.add(slot);
    await this.persistDailyState();

    const evalR3 = computeR3Evaluation(closedBar.close, dayOpen, atrWilder);
    const account = await this.trading.ensureAccount();
    if (!account.botEnabled || !account.r3Enabled || account.circuitBreakerTripped) return;

    if (!evalR3.signal) {
      this.pushLog(
        'R3',
        'INFO',
        `รอบ R3 (${slot === '07' ? '14:00' : '16:00'} ไทย): แรงส่งเช้า ${evalR3.moveInAtr >= 0 ? '+' : ''}${evalR3.moveInAtr} ATR ยังไม่เกิน ±1.0 → ไม่เข้าไม้`,
        `R3 ${slot}:00 UTC slot: morning move ${evalR3.moveInAtr} ATR within ±1.0 -> skip`,
      );
      return;
    }

    if (account.r3MacroGuard && this.d1Macro.regime === 'BEAR') {
      this.pushLog(
        'R3',
        'WARN',
        `ข้ามสัญญาณ R3 ${evalR3.signal} เพราะตัวกรองภาพใหญ่ D1 อยู่ในโหมดขาลง (BEAR)`,
        `Skipped R3 ${evalR3.signal}: blocked by D1 BEAR macro guard`,
      );
      return;
    }

    const openBotPositions = await this.prisma.position.findMany({
      where: {
        accountId: PERSONAL_ACCOUNT_ID,
        status: 'OPEN',
        isSimulated: false,
        rule: { in: ['R1_ROUND50', 'R3_MORNING'] },
      },
    });
    if (openBotPositions.some((p) => p.side !== evalR3.signal)) {
      this.pushLog(
        'R3',
        'WARN',
        `ข้ามสัญญาณ R3 ${evalR3.signal} เพราะมีไม้ฝั่งตรงข้ามเปิดอยู่ (กฎห้ามสวนไม้ตัวเอง)`,
        `Skipped R3 ${evalR3.signal}: opposite bot position currently open`,
      );
      return;
    }

    const latest = this.market.getLatest();
    if (!latest || !latest.hasBook) {
      this.pushLog(
        'R3',
        'WARN',
        'ข้ามสัญญาณ R3 เพราะยังไม่มีราคา Bid/Ask จริงจากตลาด',
        'Skipped R3: no live order-book quote yet',
      );
      return;
    }

    const spread = Number(latest.spreadUsd || '0');
    if (spread > PAXG_FEED_ABNORMAL_SPREAD_USD) {
      this.pushLog(
        'R3',
        'WARN',
        `ข้ามสัญญาณ R3 เพราะสเปรดฟีดผิดปกติ ($${spread.toFixed(2)} > $${PAXG_FEED_ABNORMAL_SPREAD_USD})`,
        `Skipped R3 due to abnormal spread ($${spread.toFixed(2)})`,
      );
      return;
    }

    // Exact execution side: BUY at Ask, SELL at Bid
    const entryExecPrice = evalR3.signal === 'LONG' ? latest.bestAsk : latest.bestBid;

    try {
      await this.trading.openBotPosition({
        rule: 'R3_MORNING',
        isSimulated: false,
        side: evalR3.signal,
        entryPrice: entryExecPrice,
        slDistanceUsd: evalR3.slDistance,
        tpDistanceUsd: evalR3.tpDistance,
        setupTag: `R3 · แรงส่งเช้า (${slot === '07' ? '14:00' : '16:00'})`,
        entryNote: `R3 auto: move ${evalR3.moveInAtr >= 0 ? '+' : ''}${evalR3.moveInAtr} ATR · spread $${spread.toFixed(2)}`,
        timeExitAt: this.trading.getTimeExitForRule('R3_MORNING'),
        // Re-checked atomically under the account row lock
        liveGuards: { forbidOppositeBotSide: true },
      });
      this.pushLog(
        'R3',
        'SIGNAL',
        `บอทเข้าไม้ R3 ${evalR3.signal} @ $${Number(entryExecPrice).toFixed(2)} (move ${evalR3.moveInAtr} ATR · ปิดไม่เกิน 03:00 ไทย)`,
        `Bot opened R3 ${evalR3.signal} @ $${Number(entryExecPrice).toFixed(2)} (move ${evalR3.moveInAtr} ATR)`,
      );
    } catch (err) {
      this.logger.warn(`R3 auto-entry failed: ${(err as Error).message}`);
    }
  }

  /**
   * Tick-by-tick R1 ($50 Round-Number Breakout) Evaluator with Bid/Ask & Spread Guard.
   */
  @OnEvent(GOLD_TICK_EVENT)
  async onGoldTick(tick: GoldTick): Promise<void> {
    // R1 triggers on the executable bid; without a real order-book quote there is nothing to act on
    if (!tick.hasBook) return;
    if (this.processingTick) return;
    if (this.r1IsPreview || !this.r1Anchor || this.r1BuyLevel === null || this.r1SellLevel === null) {
      return;
    }

    const clock = computeBangkokClockState(new Date());
    if (!clock.r1WindowActive) return;

    const bid = Number(tick.bestBid);
    const ask = Number(tick.bestAsk);
    if (!Number.isFinite(bid) || !Number.isFinite(ask)) return;

    let triggerSide: Side | null = null;
    let triggeredLevel: number | null = null;

    // Verified spec: trigger evaluated on bid >= B or bid <= S
    if (bid >= this.r1BuyLevel && !this.r1UsedLevels.has(this.r1BuyLevel)) {
      triggerSide = 'LONG';
      triggeredLevel = this.r1BuyLevel;
    } else if (bid <= this.r1SellLevel && !this.r1UsedLevels.has(this.r1SellLevel)) {
      triggerSide = 'SHORT';
      triggeredLevel = this.r1SellLevel;
    }

    if (!triggerSide || triggeredLevel === null) return;

    this.processingTick = true;
    try {
      this.r1UsedLevels.add(triggeredLevel);
      if (triggerSide === 'LONG') this.r1BuyLevel += 50;
      else this.r1SellLevel -= 50;
      await this.persistDailyState();

      const account = await this.trading.ensureAccount();
      if (!account.botEnabled || !account.r1Enabled || account.circuitBreakerTripped) {
        return;
      }

      const spread = Number(tick.spreadUsd || '0');
      if (spread > PAXG_FEED_ABNORMAL_SPREAD_USD) {
        this.pushLog(
          'R1',
          'WARN',
          `ราคาแตะแนว $${triggeredLevel} แต่สเปรดถ่างผิดปกติ ($${spread.toFixed(2)}) → ข้ามเพื่อป้องกันราคาหลุด`,
          `Price touched $${triggeredLevel} but spread too wide ($${spread.toFixed(2)}) -> skipped`,
        );
        return;
      }

      const openR1Count = await this.prisma.position.count({
        where: {
          accountId: PERSONAL_ACCOUNT_ID,
          status: 'OPEN',
          isSimulated: false,
          rule: 'R1_ROUND50',
        },
      });
      if (openR1Count >= MAX_CONCURRENT_LIVE_R1) {
        this.pushLog(
          'R1',
          'WARN',
          `ราคาแตะแนว $${triggeredLevel} แต่ถือไม้ R1 จริงครบ 2 ไม้แล้ว → ข้ามเพื่อคุมความเสี่ยง`,
          `Price touched $${triggeredLevel} but max 2 concurrent live R1 positions active -> skipped`,
        );
        return;
      }

      const execPrice = triggerSide === 'LONG' ? tick.bestAsk : tick.bestBid;
      await this.trading.openBotPosition({
        rule: 'R1_ROUND50',
        isSimulated: false,
        side: triggerSide,
        entryPrice: execPrice,
        slDistanceUsd: this.r1Anchor.slDistance,
        tpDistanceUsd: this.r1Anchor.tpDistance,
        setupTag: `R1 · ทะลุ $${triggeredLevel}`,
        entryNote: `R1 auto: ทะลุ ${triggeredLevel} · เข้าที่ ${triggerSide === 'LONG' ? 'Ask' : 'Bid'} · spread ${spread.toFixed(2)}`,
        timeExitAt: this.trading.getTimeExitForRule('R1_ROUND50'),
        // Re-checked atomically under the account row lock (the count above is only for the log)
        liveGuards: { maxOpenSameRule: MAX_CONCURRENT_LIVE_R1 },
      });

      this.pushLog(
        'R1',
        'SIGNAL',
        `บอทเข้าไม้ R1 ${triggerSide} ทะลุเลขกลม $${triggeredLevel} @ $${Number(execPrice).toFixed(2)} · SL $${this.r1Anchor.slDistance} · TP 2R`,
        `Bot opened R1 ${triggerSide} breakout $${triggeredLevel} @ $${Number(execPrice).toFixed(2)}`,
      );
    } catch (err) {
      this.logger.warn(`R1 auto-entry failed: ${(err as Error).message}`);
    } finally {
      this.processingTick = false;
    }
  }

  /**
   * Lets user immediately test-fire an exact R1 or R3 trade — tagged isSimulated=true
   * so it NEVER contaminates live forward-test t-stat metrics!
   */
  async simulateSignal(dto: SimulateSignalDto) {
    const latest = this.market.getLatest();
    if (!latest || !latest.hasBook) {
      throw new BadRequestException('กำลังรอราคาทองคำสดจากตลาด — ลองใหม่อีกครั้งใน 2 วินาที');
    }
    const account = await this.trading.ensureAccount();
    if (account.circuitBreakerTripped) {
      throw new BadRequestException(
        'สวิตช์หยุดฉุกเฉิน (Circuit Breaker) ทำงานอยู่ — กดเปิดบอทใหม่หรือรีเซ็ตพอร์ตก่อนทดสอบ',
      );
    }

    const atr = Math.max(this.latestH1Atr, 5);
    const side: Side =
      dto.side ??
      (dto.rule === 'R3_MORNING' && this.r3LatestEval?.signal
        ? this.r3LatestEval.signal
        : 'LONG');

    const slDist =
      dto.rule === 'R1_ROUND50'
        ? Number(Math.max(1.5 * atr, 2.5).toFixed(2))
        : Number((2 * atr).toFixed(2));
    const tpDist = Number((2 * slDist).toFixed(2));
    const execPrice = side === 'LONG' ? latest.bestAsk : latest.bestBid;

    const pos = await this.trading.openBotPosition({
      rule: dto.rule,
      isSimulated: true,
      side,
      entryPrice: execPrice,
      slDistanceUsd: slDist,
      tpDistanceUsd: tpDist,
      setupTag:
        dto.rule === 'R1_ROUND50'
          ? `R1 · ฝึกซ้อม (${side})`
          : `R3 · ฝึกซ้อม (${side})`,
      entryNote: `ไม้ฝึกซ้อม ${dto.rule} (ไม่ปนสถิติบอทจริง) · ATR $${atr.toFixed(2)} · SL $${slDist} · TP $${tpDist}`,
      timeExitAt: this.trading.getTimeExitForRule(dto.rule),
    });

    this.pushLog(
      dto.rule === 'R1_ROUND50' ? 'R1' : 'R3',
      'SIGNAL',
      `เปิดไม้ฝึกซ้อม ${dto.rule} ${side} @ $${Number(execPrice).toFixed(2)} (แยกจากสถิติบอทจริง)`,
      `Opened SIM ${dto.rule} ${side} @ $${Number(execPrice).toFixed(2)} (excluded from Live stats)`,
    );

    return pos;
  }

  async getBotStatus(): Promise<{
    clock: BangkokClockState;
    macro: D1MacroState;
    persistenceMode: 'redis' | 'memory';
    spreadGuard: {
      liveSpreadUsd: string;
      bestBid: string | null;
      bestAsk: string | null;
      mt5RefMaxUsd: number;
      feedHardCapUsd: number;
    };
    r1: Record<string, unknown>;
    r3: Record<string, unknown>;
    recentLogs: BotDecisionLog[];
  }> {
    const [account, openR1] = await Promise.all([
      this.trading.ensureAccount(),
      this.prisma.position.count({
        where: {
          accountId: PERSONAL_ACCOUNT_ID,
          status: 'OPEN',
          isSimulated: false,
          rule: 'R1_ROUND50',
        },
      }),
    ]);

    const clock = computeBangkokClockState(new Date());
    const tick = this.market.getLatest();
    const latestPrice = tick ? Number(tick.price) : null;

    const buyLevel = this.r1BuyLevel ?? this.r1Anchor?.buyLevel ?? null;
    const sellLevel = this.r1SellLevel ?? this.r1Anchor?.sellLevel ?? null;

    let r1ReasonTh = 'กำลังเฝ้าราคาทะลุเลขกลม $50 แบบเรียลไทม์';
    let r1ReasonEn = 'Actively watching $50 round-number breakout levels';
    let r1State = 'WATCHING';

    if (account.circuitBreakerTripped) {
      r1State = 'HALTED';
      r1ReasonTh = 'หยุดชั่วคราวโดย Circuit Breaker (ขาดทุนสะสมเกินเพดาน)';
      r1ReasonEn = 'Halted by Max Drawdown Circuit Breaker';
    } else if (!account.botEnabled || !account.r1Enabled) {
      r1State = 'PAUSED';
      r1ReasonTh = 'ปิดสวิตช์บอทหรือกฎ R1 อยู่';
      r1ReasonEn = 'Bot or R1 rule is switched OFF';
    } else if (!clock.isWeekdayUtc) {
      r1State = 'WEEKEND';
      r1ReasonTh = 'วันเสาร์-อาทิตย์ (R1 ทำงานเฉพาะ จ-ศ 14:00–00:59 ไทย)';
      r1ReasonEn = 'Weekend — R1 runs Mon–Fri 07:00–17:59 UTC only';
    } else if (!clock.r1WindowActive) {
      r1State = 'WAITING_WINDOW';
      r1ReasonTh = 'นอกช่วงเวลาเข้าไม้ (รอเปิดรอบ 14:00–00:59 น. เวลาไทย)';
      r1ReasonEn = 'Outside active window (14:00–00:59 BKK)';
    } else if (openR1 >= MAX_CONCURRENT_LIVE_R1) {
      r1State = 'MAX_POSITIONS';
      r1ReasonTh = 'ถือไม้ R1 จริงครบโควตา 2 ไม้พร้อมกันแล้ว';
      r1ReasonEn = 'Max 2 concurrent live R1 positions reached';
    }

    const blockedByMacro = account.r3MacroGuard && this.d1Macro.regime === 'BEAR';
    let r3State = 'WATCHING';
    let r3ReasonTh = 'รอเช็กแรงส่งเช้าลอนดอนตอน 14:00 และ 16:00 น. (ไทย)';
    let r3ReasonEn = 'Scheduled check at 14:00 & 16:00 BKK (07:00 & 09:00 UTC)';

    if (account.circuitBreakerTripped) {
      r3State = 'HALTED';
      r3ReasonTh = 'หยุดชั่วคราวโดย Circuit Breaker';
      r3ReasonEn = 'Halted by Circuit Breaker';
    } else if (!account.botEnabled || !account.r3Enabled) {
      r3State = 'PAUSED';
      r3ReasonTh = 'ปิดสวิตช์กฎ R3 อยู่';
      r3ReasonEn = 'R3 rule is switched OFF';
    } else if (blockedByMacro) {
      r3State = 'MACRO_BLOCKED';
      r3ReasonTh = 'พัก R3 อัตโนมัติเพราะภาพใหญ่ D1 เป็นขาลง (BEAR)';
      r3ReasonEn = 'Paused automatically by D1 BEAR macro filter';
    } else if (!clock.isWeekdayUtc) {
      r3State = 'WEEKEND';
      r3ReasonTh = 'วันเสาร์-อาทิตย์ (R3 ทำงานเฉพาะ จ-ศ)';
      r3ReasonEn = 'Weekend — R3 runs Mon–Fri only';
    } else if (this.r3FiredSlots.size >= 2) {
      r3State = 'DONE_TODAY';
      r3ReasonTh = 'ตรวจครบทั้ง 2 รอบวันนี้แล้ว (14:00 & 16:00 น.)';
      r3ReasonEn = 'Both daily R3 slots evaluated today';
    }

    return {
      clock,
      macro: this.d1Macro,
      persistenceMode: this.redis.getMode(),
      spreadGuard: {
        liveSpreadUsd: tick?.spreadUsd ?? '0.00',
        bestBid: tick?.bestBid ?? null,
        bestAsk: tick?.bestAsk ?? null,
        mt5RefMaxUsd: MT5_REFERENCE_MAX_SPREAD_USD,
        feedHardCapUsd: PAXG_FEED_ABNORMAL_SPREAD_USD,
      },
      r1: {
        enabled: account.r1Enabled && account.botEnabled && !account.circuitBreakerTripped,
        state: r1State,
        isPreview: this.r1IsPreview,
        anchorPrice: this.r1Anchor?.anchorPrice ?? null,
        atrWilder: this.r1Anchor?.atrWilder ?? Number(this.latestH1Atr.toFixed(2)),
        buyLevel,
        sellLevel,
        distToBuyUsd:
          latestPrice !== null && buyLevel !== null
            ? Number((buyLevel - latestPrice).toFixed(2))
            : null,
        distToSellUsd:
          latestPrice !== null && sellLevel !== null
            ? Number((latestPrice - sellLevel).toFixed(2))
            : null,
        slDistance: this.r1Anchor?.slDistance ?? null,
        tpDistance: this.r1Anchor?.tpDistance ?? null,
        openCount: openR1,
        maxConcurrent: MAX_CONCURRENT_LIVE_R1,
        usedLevelsToday: Array.from(this.r1UsedLevels),
        reasonTh: r1ReasonTh,
        reasonEn: r1ReasonEn,
      },
      r3: {
        enabled: account.r3Enabled && account.botEnabled && !account.circuitBreakerTripped,
        macroGuard: account.r3MacroGuard,
        blockedByMacro,
        state: r3State,
        dayOpen: this.r3LatestEval?.dayOpen ?? null,
        barClose: this.r3LatestEval?.barClose ?? null,
        atrWilder: this.r3LatestEval?.atrWilder ?? Number(this.latestH1Atr.toFixed(2)),
        moveInAtr: this.r3LatestEval?.moveInAtr ?? null,
        signalDirection: this.r3LatestEval?.signal ?? null,
        slDistance: this.r3LatestEval?.slDistance ?? null,
        tpDistance: this.r3LatestEval?.tpDistance ?? null,
        slotsFiredToday: Array.from(this.r3FiredSlots),
        reasonTh: r3ReasonTh,
        reasonEn: r3ReasonEn,
      },
      recentLogs: this.logs,
    };
  }

  /**
   * Runs a non-destructive 60-day real Binance H1 Replay using the account's current Dual-Wallet & Rule config.
   */
  async runHistoricalReplay(days = 60): Promise<ReplayResult> {
    const [account, h1Bars, d1Bars] = await Promise.all([
      this.trading.ensureAccount(),
      this.market.getHistoricalH1Bars(days),
      this.market.getRawKlines('1d', 300),
    ]);
    if (h1Bars.length < 40) {
      throw new BadRequestException('ไม่สามารถดึงข้อมูลแท่งเทียน H1 ย้อนหลังจาก Binance ได้ในขณะนี้');
    }

    return runHistoricalReplay(h1Bars, d1Bars, {
      vaultThb: Number(account.initialVaultThb.toString()),
      botThb: Number(account.initialBotThb.toString()),
      skimMode: account.skimMode,
      skimTriggerPct: Number(account.skimTriggerPct.toString()),
      riskPerTradePct: Number(account.riskPerTradePct.toString()),
      maxDrawdownPct: Number(account.maxDrawdownPct.toString()),
      costModel: account.costModel,
      r1Enabled: account.r1Enabled,
      r3Enabled: account.r3Enabled,
      r3MacroGuard: account.r3MacroGuard,
      usdThb: Number(this.market.getUsdThb()),
    });
  }
}
