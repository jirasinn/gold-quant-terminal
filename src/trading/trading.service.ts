import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import {
  CloseReason,
  MarketSession,
  PaperAccount,
  Prisma,
  Side,
  StrategyRule,
} from '@prisma/client';
import Decimal from 'decimal.js';
import { classifyBangkokSession, PRIMARY_SYMBOL } from '../config/assets.config';
import { POSITION_CLOSED_EVENT } from '../market/market.gateway';
import { GOLD_TICK_EVENT, GoldTick, MarketService } from '../market/market.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  DepositVaultDto,
  OpenPositionDto,
  ResetAccountDto,
  TestWebhookDto,
  TransferWalletDto,
  UpdateBotConfigDto,
} from './dto/trading.dto';
import { buildBalancedJournalRows, buildPositionCloseLegs } from './ledger.util';
import { checkStopTrigger, computePositionPnl } from './pnl.util';
import {
  checkBreakevenTrigger,
  computeQuantStats,
  computeR1TimeExit,
  computeR3TimeExit,
  computeTradeCostsUsd,
  evaluateProfitSkim,
} from './quant.util';
import {
  buildLineBridgeBody,
  buildLineFlexPushBody,
  buildWebhookBody,
  LINE_PUSH_API_URL,
  maskWebhookUrl,
  resolveLineBridgeUrl,
  resolveNotifyApiKey,
  WebhookAlertPayload,
} from './webhook.util';

export const PERSONAL_ACCOUNT_ID = 'personal';
export const BOT_ACTIVITY_EVENT = 'bot.activity';

export interface OpenBotPositionParams {
  rule: StrategyRule;
  isSimulated?: boolean;
  side: Side;
  entryPrice: string;
  slDistanceUsd: number;
  tpDistanceUsd: number;
  setupTag: string;
  entryNote: string;
  timeExitAt: Date | null;
  /**
   * Live-bot entry rules checked INSIDE the locked transaction, so they stay atomic even if two
   * ticks (or two instances) race. Only BotService passes these, and only for live R1/R3 entries.
   */
  liveGuards?: {
    /** Reject when this many LIVE positions of the same rule are already open. */
    maxOpenSameRule?: number;
    /** Reject when a LIVE R1/R3 position on the opposite side is open (never trade against yourself). */
    forbidOppositeBotSide?: boolean;
  };
}

/** Explicit interactive-transaction limits (Prisma defaults: maxWait 2s, timeout 5s). */
export const MONEY_TX_OPTIONS = { maxWait: 5_000, timeout: 10_000 } as const;

@Injectable()
export class TradingService implements OnModuleInit {
  private readonly logger = new Logger(TradingService.name);
  private evaluating = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly market: MarketService,
    private readonly events: EventEmitter2,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.ensureAccount();
  }

  async ensureAccount() {
    const existing = await this.prisma.paperAccount.findUnique({
      where: { id: PERSONAL_ACCOUNT_ID },
    });
    if (existing) return existing;

    const initialVault = new Decimal('1000');
    const initialBot = new Decimal('1000');
    const seedEntries = buildBalancedJournalRows(PERSONAL_ACCOUNT_ID, [
      {
        wallet: 'VAULT',
        type: 'DEPOSIT',
        amountThb: initialVault,
        balanceAfter: initialVault,
        memo: 'ฝากตั้งต้นเข้าตู้เซฟ (Safe Vault ฿1,000)',
      },
      {
        wallet: 'BOT_FREE',
        type: 'DEPOSIT',
        amountThb: initialBot,
        balanceAfter: initialBot,
        memo: 'จัดสรรทุนให้บอทบริหาร (Bot Wallet ฿1,000 · เสี่ยงไม้ละ 1% = ฿10)',
      },
      {
        wallet: 'EXTERNAL',
        type: 'DEPOSIT',
        amountThb: initialVault.plus(initialBot).neg(),
        memo: 'แหล่งเงินฝากตั้งต้นภายนอก (External Capital)',
      },
    ]);

    return this.prisma.paperAccount.create({
      data: {
        id: PERSONAL_ACCOUNT_ID,
        vaultBalanceThb: new Prisma.Decimal('1000'),
        botBalanceThb: new Prisma.Decimal('1000'),
        initialVaultThb: new Prisma.Decimal('1000'),
        initialBotThb: new Prisma.Decimal('1000'),
        botHighWaterMarkThb: new Prisma.Decimal('1000'),
        botPeakEquityThb: new Prisma.Decimal('1000'),
        skimTriggerPct: new Prisma.Decimal('5'),
        skimMode: 'HYBRID_50_50',
        riskPerTradePct: new Prisma.Decimal('1'),
        maxDrawdownPct: new Prisma.Decimal('15'),
        costModel: 'MT5_RAW',
        botEnabled: true,
        r1Enabled: true,
        r3Enabled: true,
        r3MacroGuard: true,
        ledgerEntries: {
          createMany: {
            data: seedEntries.map(({ accountId: _ignored, ...rest }) => rest),
          },
        },
      },
    });
  }

  async getAccountState() {
    const account = await this.ensureAccount();
    const openPositions = await this.prisma.position.findMany({
      where: { accountId: PERSONAL_ACCOUNT_ID, status: 'OPEN' },
      orderBy: { openedAt: 'desc' },
    });

    const latest = this.market.getLatest();
    const fx = new Decimal(latest?.usdThb ?? this.market.getUsdThb());
    let totalMarginUsedThb = new Decimal(0);
    let totalUnrealizedPnlUsd = new Decimal(0);
    let totalUnrealizedPnlThb = new Decimal(0);

    const enrichedOpen = openPositions.map((p) => {
      // SIM (practice) positions are shown but never count toward real balances or equity
      const countsTowardBalances = !p.isSimulated;
      if (countsTowardBalances) {
        totalMarginUsedThb = totalMarginUsedThb.plus(p.marginUsedThb.toString());
      }

      const unrealizedUsd = latest
        ? computePositionPnl(p.side, p.entryPrice.toString(), latest.price, p.quantity.toString())
        : new Decimal(0);
      const unrealizedThb = unrealizedUsd.mul(fx);

      if (countsTowardBalances) {
        totalUnrealizedPnlUsd = totalUnrealizedPnlUsd.plus(unrealizedUsd);
        totalUnrealizedPnlThb = totalUnrealizedPnlThb.plus(unrealizedThb);
      }

      const initRiskUsd = new Decimal(p.initialRiskUsd.toString());
      const unrealizedR = initRiskUsd.gt(0) ? unrealizedUsd.div(initRiskUsd) : new Decimal(0);

      let progressToTpPct = 0;
      if (latest && p.takeProfit) {
        const entry = new Decimal(p.entryPrice.toString());
        const tp = new Decimal(p.takeProfit.toString());
        const curr = new Decimal(latest.price);
        const totalDist = p.side === 'LONG' ? tp.minus(entry) : entry.minus(tp);
        const moved = p.side === 'LONG' ? curr.minus(entry) : entry.minus(curr);
        if (totalDist.gt(0)) {
          progressToTpPct = Number(moved.div(totalDist).mul(100).toFixed(1));
        }
      }

      return {
        ...p,
        unrealizedPnlUsd: unrealizedUsd.toFixed(4),
        unrealizedPnlThb: unrealizedThb.toFixed(2),
        unrealizedR: unrealizedR.toFixed(2),
        progressToTpPct,
      };
    });

    const vaultThb = new Decimal(account.vaultBalanceThb.toString());
    const botFreeThb = new Decimal(account.botBalanceThb.toString());
    const botRealizedEquityThb = botFreeThb.plus(totalMarginUsedThb);
    const botEquityThb = botRealizedEquityThb.plus(totalUnrealizedPnlThb);
    const totalEquityThb = vaultThb.plus(botEquityThb);

    const hwmThb = new Decimal(account.botHighWaterMarkThb.toString());
    const skimTriggerPct = new Decimal(account.skimTriggerPct.toString());
    const skimTargetThb = hwmThb.mul(new Decimal(1).plus(skimTriggerPct.div(100)));
    const skimSpanThb = skimTargetThb.minus(hwmThb);
    const skimProgressPct = skimSpanThb.gt(0)
      ? Decimal.min(
          new Decimal(100),
          Decimal.max(new Decimal(0), botRealizedEquityThb.minus(hwmThb).div(skimSpanThb).mul(100)),
        )
      : new Decimal(0);

    const peakThb = new Decimal(account.botPeakEquityThb.toString());
    const currentDrawdownPct = peakThb.gt(0)
      ? Decimal.max(new Decimal(0), peakThb.minus(botEquityThb).div(peakThb).mul(100))
      : new Decimal(0);

    const riskPerTradePct = new Decimal(account.riskPerTradePct.toString());
    const oneRThb = botRealizedEquityThb.mul(riskPerTradePct).div(100);
    const oneRUsd = fx.gt(0) ? oneRThb.div(fx) : new Decimal(0);

    return {
      account: {
        id: account.id,
        usdThb: fx.toFixed(2),
        vaultBalanceThb: vaultThb.toFixed(2),
        vaultBalanceUsd: fx.gt(0) ? vaultThb.div(fx).toFixed(2) : '0.00',
        botFreeBalanceThb: botFreeThb.toFixed(2),
        botMarginUsedThb: totalMarginUsedThb.toFixed(2),
        botUnrealizedPnlThb: totalUnrealizedPnlThb.toFixed(2),
        botUnrealizedPnlUsd: totalUnrealizedPnlUsd.toFixed(4),
        botEquityThb: botEquityThb.toFixed(2),
        botEquityUsd: fx.gt(0) ? botEquityThb.div(fx).toFixed(2) : '0.00',
        totalEquityThb: totalEquityThb.toFixed(2),
        totalEquityUsd: fx.gt(0) ? totalEquityThb.div(fx).toFixed(2) : '0.00',
        initialTotalThb: new Decimal(account.initialVaultThb.toString())
          .plus(account.initialBotThb.toString())
          .toFixed(2),
        botHighWaterMarkThb: hwmThb.toFixed(2),
        skimTargetThb: skimTargetThb.toFixed(2),
        skimTriggerPct: skimTriggerPct.toFixed(1),
        skimProgressPct: skimProgressPct.toFixed(1),
        skimMode: account.skimMode,
        riskPerTradePct: riskPerTradePct.toFixed(2),
        oneRThb: oneRThb.toFixed(2),
        oneRUsd: oneRUsd.toFixed(4),
        maxDrawdownPct: new Decimal(account.maxDrawdownPct.toString()).toFixed(1),
        currentDrawdownPct: currentDrawdownPct.toFixed(2),
        costModel: account.costModel,
        botEnabled: account.botEnabled,
        r1Enabled: account.r1Enabled,
        r3Enabled: account.r3Enabled,
        r3MacroGuard: account.r3MacroGuard,
        circuitBreakerTripped: account.circuitBreakerTripped,
        circuitBreakerReason: account.circuitBreakerReason,
        notifyChannel: account.notifyChannel,
        hasNotifyWebhookUrl: Boolean(account.notifyWebhookUrl),
        notifyWebhookUrlMasked: maskWebhookUrl(account.notifyWebhookUrl),
        lineBridgeUrl: resolveLineBridgeUrl(),
        lineUserId: account.lineUserId,
        hasLineToken: Boolean(account.lineChannelToken || process.env.LINE_CHANNEL_ACCESS_TOKEN),
        hasNotifyApiKey: Boolean(resolveNotifyApiKey(account.notifyApiKey)),
        notifyOnOpen: account.notifyOnOpen,
        notifyOnBreakeven: account.notifyOnBreakeven,
        notifyOnClose: account.notifyOnClose,
        notifyOnCircuitBreaker: account.notifyOnCircuitBreaker,
        notifyDailySummary: account.notifyDailySummary,
      },
      openPositions: enrichedOpen,
    };
  }

  /**
   * Opens a deterministic bot position with exact fixed-risk sizing (1R = riskPerTradePct of Bot Wallet).
   */
  async openBotPosition(params: OpenBotPositionParams) {
    const entry = new Decimal(params.entryPrice);
    const slDist = new Decimal(params.slDistanceUsd);
    const tpDist = new Decimal(params.tpDistanceUsd);
    if (entry.lte(0) || slDist.lte(0) || tpDist.lte(0)) {
      throw new BadRequestException('Invalid entry/SL/TP parameters');
    }

    const stopLoss = params.side === 'LONG' ? entry.minus(slDist) : entry.plus(slDist);
    const takeProfit = params.side === 'LONG' ? entry.plus(tpDist) : entry.minus(tpDist);
    const fx = new Decimal(this.market.getUsdThb());
    const session = classifyBangkokSession(new Date());

    const isSimulated = Boolean(params.isSimulated);

    const created = await this.prisma.$transaction(async (tx) => {
      // Row-level lock prevents lost-update races under PostgreSQL READ COMMITTED
      await tx.$queryRaw`SELECT id FROM paper_accounts WHERE id = ${PERSONAL_ACCOUNT_ID} FOR UPDATE`;
      const account = await tx.paperAccount.findUniqueOrThrow({
        where: { id: PERSONAL_ACCOUNT_ID },
      });

      const liveOpen = await tx.position.findMany({
        where: { accountId: PERSONAL_ACCOUNT_ID, status: 'OPEN', isSimulated: false },
        select: { marginUsedThb: true, rule: true, side: true },
      });

      if (!isSimulated && params.liveGuards) {
        const { maxOpenSameRule, forbidOppositeBotSide } = params.liveGuards;
        if (maxOpenSameRule !== undefined) {
          const sameRule = liveOpen.filter((p) => p.rule === params.rule).length;
          if (sameRule >= maxOpenSameRule) {
            throw new BadRequestException(
              `${params.rule}: already ${sameRule} live positions open (max ${maxOpenSameRule})`,
            );
          }
        }
        if (
          forbidOppositeBotSide &&
          liveOpen.some(
            (p) => (p.rule === 'R1_ROUND50' || p.rule === 'R3_MORNING') && p.side !== params.side,
          )
        ) {
          throw new BadRequestException(`${params.rule}: opposite live bot position is open`);
        }
      }

      const botFree = new Decimal(account.botBalanceThb.toString());
      const openMargin = liveOpen.reduce(
        (acc, p) => acc.plus(p.marginUsedThb.toString()),
        new Decimal(0),
      );
      const botEquityBase = botFree.plus(openMargin);

      const riskPct = new Decimal(account.riskPerTradePct.toString());
      const riskThb = botEquityBase.mul(riskPct).div(100).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
      // SIM positions are sized like live ones (so R-multiples are comparable) but never lock money
      if (riskThb.lte(0) || (!isSimulated && riskThb.gt(botFree))) {
        throw new BadRequestException(
          `เงินในพอร์ตบอทไม่พอเปิดไม้ (เหลือ ฿${botFree.toFixed(2)}, ต้องการกันความเสี่ยง ฿${riskThb.toFixed(2)})`,
        );
      }

      const riskUsd = riskThb.div(fx);
      const quantityOz = riskUsd.div(slDist);
      const newBotFree = botFree.minus(riskThb);

      if (!isSimulated) {
        await tx.paperAccount.update({
          where: { id: PERSONAL_ACCOUNT_ID },
          data: { botBalanceThb: new Prisma.Decimal(newBotFree.toFixed(4)) },
        });
      }

      const pos = await tx.position.create({
        data: {
          accountId: PERSONAL_ACCOUNT_ID,
          symbol: PRIMARY_SYMBOL,
          rule: params.rule,
          isSimulated,
          side: params.side,
          status: 'OPEN',
          entryPrice: new Prisma.Decimal(entry.toFixed(8)),
          quantity: new Prisma.Decimal(quantityOz.toFixed(8)),
          marginUsedThb: new Prisma.Decimal(riskThb.toFixed(4)),
          initialRiskUsd: new Prisma.Decimal(riskUsd.toFixed(6)),
          initialRiskThb: new Prisma.Decimal(riskThb.toFixed(4)),
          fxRateAtEntry: new Prisma.Decimal(fx.toFixed(4)),
          initialStopLoss: new Prisma.Decimal(stopLoss.toFixed(8)),
          stopLoss: new Prisma.Decimal(stopLoss.toFixed(8)),
          takeProfit: new Prisma.Decimal(takeProfit.toFixed(8)),
          breakevenMoved: false,
          timeExitAt: params.timeExitAt,
          session,
          setupTag: params.setupTag,
          entryNote: params.entryNote,
        },
      });

      if (!isSimulated) {
        await tx.ledgerEntry.createMany({
          data: buildBalancedJournalRows(
            PERSONAL_ACCOUNT_ID,
            [
              {
                wallet: 'BOT_FREE',
                type: 'MARGIN_LOCK',
                amountThb: riskThb.neg(),
                balanceAfter: newBotFree,
                memo: `เปิดไม้ ${params.rule} ${params.side} @ $${entry.toFixed(2)} (กันความเสี่ยง 1R = ฿${riskThb.toFixed(2)})`,
              },
              {
                wallet: 'BOT_MARGIN',
                type: 'MARGIN_LOCK',
                amountThb: riskThb,
                memo: `ล็อกหลักประกันความเสี่ยง 1R = ฿${riskThb.toFixed(2)}`,
              },
            ],
            pos.id,
          ),
        });
      }

      // Paired Shadow Random Baseline (50/50 coin-flip with identical SL/TP & Time Exit)
      if (params.rule === 'R1_ROUND50' || params.rule === 'R3_MORNING') {
        const shadowSide: Side = Math.random() < 0.5 ? 'LONG' : 'SHORT';
        const shadowSl = shadowSide === 'LONG' ? entry.minus(slDist) : entry.plus(slDist);
        const shadowTp = shadowSide === 'LONG' ? entry.plus(tpDist) : entry.minus(tpDist);
        await tx.shadowTrade.create({
          data: {
            accountId: PERSONAL_ACCOUNT_ID,
            sourcePositionId: pos.id,
            symbol: PRIMARY_SYMBOL,
            rule: params.rule,
            isSimulated,
            side: shadowSide,
            status: 'OPEN',
            entryPrice: new Prisma.Decimal(entry.toFixed(8)),
            slDistanceUsd: new Prisma.Decimal(slDist.toFixed(6)),
            stopLoss: new Prisma.Decimal(shadowSl.toFixed(8)),
            takeProfit: new Prisma.Decimal(shadowTp.toFixed(8)),
            breakevenMoved: false,
            timeExitAt: params.timeExitAt,
          },
        });
      }

      return {
        pos,
        account,
        riskThb: riskThb.toFixed(2),
      };
    }, MONEY_TX_OPTIONS);

    this.events.emit(BOT_ACTIVITY_EVENT, {
      type: 'POSITION_OPENED',
      positionId: created.pos.id,
      rule: created.pos.rule,
      side: created.pos.side,
      entryPrice: created.pos.entryPrice.toString(),
    });

    if (!isSimulated && created.account.notifyOnOpen) {
      void this.dispatchAlert(created.account, {
        event: 'POSITION_OPENED',
        title: `เปิดไม้ใหม่ · ${params.rule} ${params.side}`,
        description: params.setupTag,
        color: 'blue',
        fields: [
          { name: 'ราคาเข้า', value: `$${entry.toFixed(2)}` },
          { name: 'Stop Loss', value: `$${stopLoss.toFixed(2)}` },
          { name: 'Take Profit (2R)', value: `$${takeProfit.toFixed(2)}` },
          { name: 'ความเสี่ยง (1R)', value: `฿${created.riskThb}` },
        ],
      });
    }

    return created.pos;
  }

  /**
   * Manual paper trade (optional override) using exact fixed-risk THB sizing.
   */
  async openPosition(dto: OpenPositionDto) {
    const latest = this.market.getLatest();
    if (!latest || !latest.hasBook) {
      throw new BadRequestException('กำลังรอราคา Bid/Ask สดจากตลาด — ลองใหม่อีกครั้งใน 2 วินาที');
    }

    const entry = new Decimal(dto.side === 'LONG' ? latest.bestAsk : latest.bestBid);
    const defaultSlDist = new Decimal('15');
    const slPrice = dto.stopLoss
      ? new Decimal(dto.stopLoss)
      : dto.side === 'LONG'
        ? entry.minus(defaultSlDist)
        : entry.plus(defaultSlDist);
    const slDist = entry.minus(slPrice).abs();

    if (dto.side === 'LONG' && slPrice.gte(entry)) {
      throw new BadRequestException('ฝั่งซื้อ (LONG) ต้องตั้ง Stop Loss ต่ำกว่าราคาเข้า');
    }
    if (dto.side === 'SHORT' && slPrice.lte(entry)) {
      throw new BadRequestException('ฝั่งขาย (SHORT) ต้องตั้ง Stop Loss สูงกว่าราคาเข้า');
    }

    const tpPrice = dto.takeProfit
      ? new Decimal(dto.takeProfit)
      : dto.side === 'LONG'
        ? entry.plus(slDist.mul(2))
        : entry.minus(slDist.mul(2));
    const tpDist = tpPrice.minus(entry).abs();

    if (dto.side === 'LONG' && tpPrice.lte(entry)) {
      throw new BadRequestException('ฝั่งซื้อ (LONG) ต้องตั้ง Take Profit สูงกว่าราคาเข้า');
    }
    if (dto.side === 'SHORT' && tpPrice.gte(entry)) {
      throw new BadRequestException('ฝั่งขาย (SHORT) ต้องตั้ง Take Profit ต่ำกว่าราคาเข้า');
    }

    return this.openBotPosition({
      rule: 'MANUAL',
      side: dto.side,
      entryPrice: entry.toFixed(8),
      slDistanceUsd: Number(slDist.toFixed(4)),
      tpDistanceUsd: Number(tpDist.toFixed(4)),
      setupTag: dto.setupTag?.trim() || 'Manual Practice',
      entryNote: dto.entryNote?.trim() || 'เปิดไม้ทดลองด้วยตนเอง',
      timeExitAt: null,
    });
  }

  /**
   * Closes one position inside a single DB transaction.
   *
   * Concurrency: the account row lock (SELECT … FOR UPDATE) serialises every balance mutation,
   * and the position is re-read with status = 'OPEN' AFTER the lock is taken, so a second
   * concurrent close of the same position finds nothing and throws NotFound. No external
   * (Redis) lock is needed — and none is used, so a Redis outage can never block a stop-loss.
   */
  async closePosition(positionId: string, reason: CloseReason = 'MANUAL', forcedPrice?: string) {
    const latest = this.market.getLatest();
    if (!forcedPrice && (!latest || !latest.hasBook)) {
      throw new BadRequestException('ยังไม่ได้รับราคา Bid/Ask สดสำหรับปิดไม้');
    }

    const result = await this.prisma.$transaction(async (tx) => {
      // Row-level lock prevents concurrent open/close/transfer lost updates
      await tx.$queryRaw`SELECT id FROM paper_accounts WHERE id = ${PERSONAL_ACCOUNT_ID} FOR UPDATE`;

      const pos = await tx.position.findFirst({
        where: { id: positionId, accountId: PERSONAL_ACCOUNT_ID, status: 'OPEN' },
      });
      if (!pos) {
        throw new NotFoundException('ไม่พบไม้ที่เปิดอยู่');
      }

      // Exact Bid/Ask exit: closing LONG sells at Bid; closing SHORT buys back at Ask
      const exitStr =
        forcedPrice ?? (pos.side === 'LONG' ? latest!.bestBid : latest!.bestAsk);

      const account = await tx.paperAccount.findUniqueOrThrow({
        where: { id: PERSONAL_ACCOUNT_ID },
      });

      const fx = new Decimal(pos.fxRateAtEntry.toString());
      const grossPnlUsd = computePositionPnl(
        pos.side,
        pos.entryPrice.toString(),
        exitStr,
        pos.quantity.toString(),
      );

      const { mt5CostUsd, spotCostUsd, activeCostUsd } = computeTradeCostsUsd(
        account.costModel,
        pos.entryPrice.toString(),
        exitStr,
        pos.quantity.toString(),
      );

      const netPnlUsd = grossPnlUsd.minus(activeCostUsd);
      const costThb = activeCostUsd.mul(fx).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
      const netPnlThb = netPnlUsd.mul(fx).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
      const grossPnlThb = netPnlThb.plus(costThb);

      const initRiskUsd = new Decimal(pos.initialRiskUsd.toString());
      const rMultiple = initRiskUsd.gt(0) ? netPnlUsd.div(initRiskUsd) : new Decimal(0);
      const altMt5R = initRiskUsd.gt(0) ? grossPnlUsd.minus(mt5CostUsd).div(initRiskUsd) : new Decimal(0);
      const altSpotR = initRiskUsd.gt(0) ? grossPnlUsd.minus(spotCostUsd).div(initRiskUsd) : new Decimal(0);

      const marginThb = new Decimal(pos.marginUsedThb.toString()).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
      const afterRelease = new Decimal(account.botBalanceThb.toString()).plus(marginThb);
      // True accounting: never silently clamp negative balances; ledger SUM(BOT_FREE) === botBalanceThb
      let newBotFree = afterRelease.plus(netPnlThb);
      let newVault = new Decimal(account.vaultBalanceThb.toString());
      let newHwm = new Decimal(account.botHighWaterMarkThb.toString());
      let newPeak = new Decimal(account.botPeakEquityThb.toString());

      // Check remaining open positions to compute realized Bot equity
      const otherOpen = await tx.position.findMany({
        where: {
          accountId: PERSONAL_ACCOUNT_ID,
          status: 'OPEN',
          isSimulated: false,
          id: { not: pos.id },
        },
        select: { marginUsedThb: true },
      });
      const otherMargin = otherOpen.reduce(
        (acc, p) => acc.plus(p.marginUsedThb.toString()),
        new Decimal(0),
      );

      const realizedBotEquityBeforeSkim = newBotFree.plus(otherMargin);

      const closed = await tx.position.update({
        where: { id: pos.id },
        data: {
          status: 'CLOSED',
          exitPrice: new Prisma.Decimal(exitStr),
          costUsd: new Prisma.Decimal(activeCostUsd.toFixed(6)),
          costThb: new Prisma.Decimal(costThb.toFixed(4)),
          realizedPnlUsd: new Prisma.Decimal(netPnlUsd.toFixed(6)),
          realizedPnlThb: new Prisma.Decimal(netPnlThb.toFixed(4)),
          rMultiple: new Prisma.Decimal(rMultiple.toFixed(4)),
          altMt5RMultiple: new Prisma.Decimal(altMt5R.toFixed(4)),
          altSpotRMultiple: new Prisma.Decimal(altSpotR.toFixed(4)),
          costModelAtClose: account.costModel,
          closeReason: reason,
          closedAt: new Date(),
        },
      });

      if (pos.isSimulated) {
        // SIM (practice) trades never move real money: no P&L, no skim, no circuit breaker.
        // SIM positions opened by older versions DID lock margin (a MARGIN_LOCK journal exists):
        // release exactly that margin so the ledger stays balanced, but never credit the P&L.
        const legacyLocks = await tx.ledgerEntry.count({
          where: { positionId: pos.id, type: 'MARGIN_LOCK' },
        });
        let simBotFree = new Decimal(account.botBalanceThb.toString());
        if (legacyLocks > 0) {
          simBotFree = simBotFree.plus(marginThb);
          await tx.ledgerEntry.createMany({
            data: buildBalancedJournalRows(
              PERSONAL_ACCOUNT_ID,
              [
                {
                  wallet: 'BOT_MARGIN',
                  type: 'MARGIN_RELEASE',
                  amountThb: marginThb.neg(),
                  memo: 'คืนหลักประกันของไม้ฝึกซ้อม (SIM จากเวอร์ชันเก่า)',
                },
                {
                  wallet: 'BOT_FREE',
                  type: 'MARGIN_RELEASE',
                  amountThb: marginThb,
                  balanceAfter: simBotFree,
                  memo: 'คืนหลักประกันของไม้ฝึกซ้อม (SIM จากเวอร์ชันเก่า) · ไม่นับกำไร/ขาดทุน',
                },
              ],
              pos.id,
            ),
          });
          await tx.paperAccount.update({
            where: { id: PERSONAL_ACCOUNT_ID },
            data: { botBalanceThb: new Prisma.Decimal(simBotFree.toFixed(4)) },
          });
        }
        return {
          closed,
          exitStr,
          account,
          pnlThb: netPnlThb.toFixed(2),
          rMultiple: rMultiple.toFixed(2),
          skimmedToVaultThb: '0.00',
          vaultAfterThb: new Decimal(account.vaultBalanceThb.toString()).toFixed(2),
          botAfterThb: simBotFree.plus(otherMargin).toFixed(2),
          circuitBreakerTripped: account.circuitBreakerTripped,
          newlyTripped: false,
          tripReason: account.circuitBreakerReason,
        };
      }

      // True Double-Entry journal (SUM === 0.0000 across BOT_MARGIN, BOT_FREE, MARKET_PNL, FEES)
      const closeLegs = buildPositionCloseLegs({
        marginThb,
        grossPnlThb,
        costThb,
        netPnlThb,
        botAfterRelease: afterRelease,
        botFinalFree: newBotFree,
        releaseMemo: `คืนเงินกันความเสี่ยง (${reason})`,
        closeMemo: `ปิดไม้ ${pos.rule} ${pos.side} @ $${Number(exitStr).toFixed(2)} (${rMultiple.gte(0) ? '+' : ''}${rMultiple.toFixed(2)}R หลังหักต้นทุน ฿${costThb.toFixed(2)})`,
      });
      await tx.ledgerEntry.createMany({
        data: buildBalancedJournalRows(PERSONAL_ACCOUNT_ID, closeLegs, pos.id),
      });

      // Evaluate portfolio-level +5% Profit Skim ONLY after trade closes
      const skim = evaluateProfitSkim(
        realizedBotEquityBeforeSkim,
        newHwm,
        new Decimal(account.skimTriggerPct.toString()),
        account.skimMode,
      );

      let skimmedToVault = new Decimal(0);
      if (skim.triggered) {
        const skimAmt = skim.toVaultThb.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
        if (skimAmt.isZero()) {
          // COMPOUND mode: nothing moves to the vault, the high-water mark simply advances
          newHwm = skim.newHighWaterMarkThb;
        } else if (newBotFree.gte(skimAmt)) {
          // Advance the high-water mark ONLY when the skim really happens. If free cash is short
          // (margin locked in other trades) the target stays put and is re-evaluated next close.
          newHwm = skim.newHighWaterMarkThb;
          skimmedToVault = skimAmt;
          newBotFree = newBotFree.minus(skimmedToVault);
          newVault = newVault.plus(skimmedToVault);

          await tx.ledgerEntry.createMany({
            data: buildBalancedJournalRows(
              PERSONAL_ACCOUNT_ID,
              [
                {
                  wallet: 'BOT_FREE',
                  type: 'PROFIT_SKIM',
                  amountThb: skimmedToVault.neg(),
                  balanceAfter: newBotFree,
                  memo: `ตัดกำไรครบ +${account.skimTriggerPct.toString()}% (${account.skimMode}) โอนเข้าตู้เซฟ ฿${skimmedToVault.toFixed(2)}`,
                },
                {
                  wallet: 'VAULT',
                  type: 'PROFIT_SKIM',
                  amountThb: skimmedToVault,
                  balanceAfter: newVault,
                  memo: `รับกำไรจากบอท (${account.skimMode}) เข้าตู้เซฟปลอดภัย`,
                },
              ],
              pos.id,
            ),
          });
        }
      }

      // Update Peak Equity cleanly (adjust for skimmed profit so skimming never looks like drawdown!)
      const realizedBotEquityAfterSkim = newBotFree.plus(otherMargin);
      if (skimmedToVault.gt(0)) {
        newPeak = Decimal.max(realizedBotEquityAfterSkim, newPeak.minus(skimmedToVault));
      } else if (realizedBotEquityAfterSkim.gt(newPeak)) {
        newPeak = realizedBotEquityAfterSkim;
      }

      // Check Circuit Breaker (-maxDrawdownPct)
      let tripped = account.circuitBreakerTripped;
      let newlyTripped = false;
      let tripReason = account.circuitBreakerReason;
      let botEnabled = account.botEnabled;
      const maxDd = new Decimal(account.maxDrawdownPct.toString());
      if (newPeak.gt(0)) {
        const ddPct = newPeak.minus(realizedBotEquityAfterSkim).div(newPeak).mul(100);
        if (ddPct.gte(maxDd) && !tripped) {
          tripped = true;
          newlyTripped = true;
          botEnabled = false;
          tripReason = `หยุดอัตโนมัติ: พอร์ตบอทขาดทุนสะสม ${ddPct.toFixed(2)}% เกินเพดาน ${maxDd.toFixed(1)}% (เงินตู้เซฟ ฿${newVault.toFixed(2)} ปลอดภัย)`;
        }
      }

      await tx.paperAccount.update({
        where: { id: PERSONAL_ACCOUNT_ID },
        data: {
          vaultBalanceThb: new Prisma.Decimal(newVault.toFixed(4)),
          botBalanceThb: new Prisma.Decimal(newBotFree.toFixed(4)),
          botHighWaterMarkThb: new Prisma.Decimal(newHwm.toFixed(4)),
          botPeakEquityThb: new Prisma.Decimal(newPeak.toFixed(4)),
          circuitBreakerTripped: tripped,
          circuitBreakerReason: tripReason,
          botEnabled,
        },
      });

      return {
        closed,
        exitStr,
        account,
        pnlThb: netPnlThb.toFixed(2),
        rMultiple: rMultiple.toFixed(2),
        skimmedToVaultThb: skimmedToVault.toFixed(2),
        vaultAfterThb: newVault.toFixed(2),
        botAfterThb: realizedBotEquityAfterSkim.toFixed(2),
        circuitBreakerTripped: tripped,
        newlyTripped,
        tripReason,
      };
    }, MONEY_TX_OPTIONS);

    this.events.emit(POSITION_CLOSED_EVENT, {
      positionId: result.closed.id,
      rule: result.closed.rule,
      side: result.closed.side,
      entryPrice: result.closed.entryPrice.toString(),
      exitPrice: result.exitStr,
      realizedPnlThb: result.pnlThb,
      rMultiple: result.rMultiple,
      skimmedToVaultThb: result.skimmedToVaultThb,
      closeReason: reason,
      isSimulated: result.closed.isSimulated,
    });

    if (!result.closed.isSimulated && reason !== 'MANUAL' && result.account.notifyOnClose) {
      const rNum = Number(result.rMultiple);
      const fields = [
        { name: 'ราคาเข้า → ออก', value: `$${Number(result.closed.entryPrice).toFixed(2)} → $${Number(result.exitStr).toFixed(2)}` },
        { name: 'ผลลัพธ์', value: `${rNum >= 0 ? '+' : ''}${result.rMultiple}R (${Number(result.pnlThb) >= 0 ? '+' : ''}฿${result.pnlThb})` },
        { name: 'ตู้เซฟ / พอร์ตบอท', value: `฿${result.vaultAfterThb} / ฿${result.botAfterThb}` },
      ];
      if (Number(result.skimmedToVaultThb) > 0) {
        fields.push({ name: 'ตัดกำไรเข้าตู้เซฟอัตโนมัติ', value: `+฿${result.skimmedToVaultThb}` });
      }
      void this.dispatchAlert(result.account, {
        event: 'POSITION_CLOSED',
        title: `ปิดไม้ ${result.closed.rule} ${result.closed.side} (${reason})`,
        description: result.closed.setupTag,
        color: rNum >= 0 ? 'good' : 'bad',
        fields,
      });
    }

    if (result.newlyTripped && result.account.notifyOnCircuitBreaker) {
      void this.dispatchAlert(result.account, {
        event: 'CIRCUIT_BREAKER',
        title: 'Circuit Breaker ทำงาน — หยุดบอทอัตโนมัติ',
        description: result.tripReason ?? 'พอร์ตบอทขาดทุนสะสมเกินเพดานที่กำหนด',
        color: 'bad',
        fields: [
          { name: 'ตู้เซฟ (ปลอดภัย 100%)', value: `฿${result.vaultAfterThb}` },
          { name: 'พอร์ตบอทคงเหลือ', value: `฿${result.botAfterThb}` },
        ],
      });
    }

    return result.closed;
  }

  /**
   * Forces an instant outcome (TP / SL / 90% Breakeven) on an open SIM (practice) position.
   * Refused on live positions: forcing an outcome there would fabricate forward-test results.
   */
  async simulatePositionOutcome(
    positionId: string,
    outcome: 'TAKE_PROFIT' | 'STOP_LOSS' | 'BREAKEVEN_90',
  ) {
    const pos = await this.prisma.position.findFirst({
      where: { id: positionId, accountId: PERSONAL_ACCOUNT_ID, status: 'OPEN' },
    });
    if (!pos) throw new NotFoundException('ไม่พบไม้ที่เปิดอยู่');
    if (!pos.isSimulated) {
      throw new BadRequestException(
        'จำลองผลได้เฉพาะไม้ฝึกซ้อม (SIM) — ไม้จริงต้องปิดตามราคาตลาดเท่านั้น',
      );
    }

    if (outcome === 'BREAKEVEN_90') {
      await this.prisma.position.updateMany({
        where: { id: pos.id, status: 'OPEN', breakevenMoved: false },
        data: { stopLoss: pos.entryPrice, breakevenMoved: true },
      });
      const updated = await this.prisma.position.findUniqueOrThrow({ where: { id: pos.id } });
      this.events.emit(BOT_ACTIVITY_EVENT, {
        type: 'BREAKEVEN_MOVED',
        positionId: pos.id,
        rule: pos.rule,
        entryPrice: pos.entryPrice.toString(),
      });
      return updated;
    }

    if (outcome === 'TAKE_PROFIT') {
      if (!pos.takeProfit) throw new BadRequestException('ไม้นี้ไม่มี Take Profit');
      const closed = await this.closePosition(pos.id, 'TAKE_PROFIT', pos.takeProfit.toString());
      await this.settleShadowForSimulatedMove(pos.id, pos.takeProfit.toString());
      return closed;
    }

    if (!pos.stopLoss) throw new BadRequestException('ไม้นี้ไม่มี Stop Loss');
    const reason: CloseReason = pos.breakevenMoved ? 'BREAKEVEN_SL' : 'STOP_LOSS';
    const closed = await this.closePosition(pos.id, reason, pos.stopLoss.toString());
    await this.settleShadowForSimulatedMove(pos.id, pos.stopLoss.toString());
    return closed;
  }

  private async settleShadowForSimulatedMove(sourcePositionId: string, simulatedPrice: string) {
    const shadow = await this.prisma.shadowTrade.findFirst({
      where: { sourcePositionId, status: 'OPEN' },
    });
    if (!shadow) return;
    const account = await this.ensureAccount();
    const trigger = checkStopTrigger(
      shadow.side,
      simulatedPrice,
      shadow.stopLoss.toString(),
      shadow.takeProfit.toString(),
    );
    const exitPrice =
      trigger === 'STOP_LOSS'
        ? shadow.stopLoss.toString()
        : trigger === 'TAKE_PROFIT'
          ? shadow.takeProfit.toString()
          : simulatedPrice;
    const closeReason: CloseReason = trigger ?? 'MANUAL';
    const slDist = new Decimal(shadow.slDistanceUsd.toString());
    const diff =
      shadow.side === 'LONG'
        ? new Decimal(exitPrice).minus(shadow.entryPrice.toString())
        : new Decimal(shadow.entryPrice.toString()).minus(exitPrice);
    const { activeCostUsd } = computeTradeCostsUsd(
      account.costModel,
      shadow.entryPrice.toString(),
      exitPrice,
      '1',
    );
    const rVal = slDist.gt(0) ? diff.minus(activeCostUsd).div(slDist) : new Decimal(0);
    // Close only if still OPEN, so a concurrent tick evaluation cannot overwrite the result
    await this.prisma.shadowTrade.updateMany({
      where: { id: shadow.id, status: 'OPEN' },
      data: {
        status: 'CLOSED',
        exitPrice: new Prisma.Decimal(exitPrice),
        rMultiple: new Prisma.Decimal(rVal.toFixed(4)),
        closeReason,
        closedAt: new Date(),
      },
    });
  }

  /**
   * Tick-by-tick Execution Manager:
   *  1. R1 90%-to-TP Breakeven SL move (verified from gold-ai-source; NEVER applied to R3)
   *  2. Time Exit (R1: 6h or 19:55 UTC / R3: 20:00 UTC) -> zero overnight swap
   *  3. Exact SL / TP Trigger
   */
  @OnEvent(GOLD_TICK_EVENT)
  async evaluateOpenPositions(tick: GoldTick): Promise<void> {
    // No executable quote yet (or the feed just reconnected): never trigger or fill on last price
    if (!tick.hasBook) return;
    if (this.evaluating) return;
    this.evaluating = true;

    try {
      const open = await this.prisma.position.findMany({
        where: {
          accountId: PERSONAL_ACCOUNT_ID,
          status: 'OPEN',
          symbol: tick.symbol,
        },
      });

      const now = Date.now();
      for (const pos of open) {
        // Exact execution side: closing LONG sells at Bid; closing SHORT buys back at Ask
        const exitPrice = pos.side === 'LONG' ? tick.bestBid : tick.bestAsk;

        // 1. Check 90%-to-TP Breakeven for R1 only (on executable Bid/Ask)
        if (
          pos.rule === 'R1_ROUND50' &&
          !pos.breakevenMoved &&
          pos.takeProfit &&
          checkBreakevenTrigger(
            pos.side,
            exitPrice,
            pos.entryPrice.toString(),
            pos.takeProfit.toString(),
          )
        ) {
          // Conditional update: a concurrent close (or a second evaluator) makes this a no-op,
          // and only the caller that actually moved the stop sends the notification.
          const moved = await this.prisma.position.updateMany({
            where: { id: pos.id, status: 'OPEN', breakevenMoved: false },
            data: { stopLoss: pos.entryPrice, breakevenMoved: true },
          });
          if (moved.count === 0) continue;
          pos.stopLoss = pos.entryPrice;
          pos.breakevenMoved = true;
          this.logger.log(`Moved SL to breakeven (90% TP) for ${pos.rule} ${pos.id}`);
          this.events.emit(BOT_ACTIVITY_EVENT, {
            type: 'BREAKEVEN_MOVED',
            positionId: pos.id,
            rule: pos.rule,
            entryPrice: pos.entryPrice.toString(),
          });

          if (!pos.isSimulated) {
            const acc = await this.ensureAccount();
            if (acc.notifyOnBreakeven) {
              void this.dispatchAlert(acc, {
                event: 'BREAKEVEN_MOVED',
                title: `ย้าย SL เท่าทุนแล้ว (90% TP) · ${pos.rule}`,
                description: `ไม้ ${pos.side} วิ่งถึง 90% ของเป้ากำไรแล้ว บอทล็อก Stop Loss ไว้ที่ราคาเข้า`,
                color: 'gold',
                fields: [
                  { name: 'ราคาเข้า / SL ใหม่', value: `$${Number(pos.entryPrice).toFixed(2)}` },
                  { name: 'Take Profit', value: `$${Number(pos.takeProfit).toFixed(2)}` },
                ],
              });
            }
          }
        }

        // 2. Check Time Exit (zero overnight swap) on executable Bid/Ask
        if (pos.timeExitAt && now >= pos.timeExitAt.getTime()) {
          this.logger.log(`Auto time-exit for ${pos.rule} ${pos.id} @ ${exitPrice}`);
          try {
            await this.closePosition(pos.id, 'TIME_EXIT', exitPrice);
          } catch (err) {
            this.logAutoExitFailure(pos.id, 'TIME_EXIT', err);
          }
          continue;
        }

        // 3. Check SL / TP strictly on executable Bid (LONG) / Ask (SHORT)
        const trigger = checkStopTrigger(
          pos.side,
          exitPrice,
          pos.stopLoss?.toString() ?? null,
          pos.takeProfit?.toString() ?? null,
        );
        if (!trigger) continue;

        const effectiveReason: CloseReason =
          trigger === 'STOP_LOSS' && pos.breakevenMoved ? 'BREAKEVEN_SL' : trigger;
        this.logger.log(`Auto-closing ${pos.rule} ${pos.side} ${pos.id} via ${effectiveReason} @ ${exitPrice}`);
        try {
          await this.closePosition(pos.id, effectiveReason, exitPrice);
        } catch (err) {
          this.logAutoExitFailure(pos.id, effectiveReason, err);
        }
      }

      // 4. Evaluate paired Shadow Random Baseline trades on every tick (also on Bid/Ask)
      const openShadows = await this.prisma.shadowTrade.findMany({
        where: { accountId: PERSONAL_ACCOUNT_ID, status: 'OPEN', symbol: tick.symbol },
      });
      if (openShadows.length > 0) {
        const account = await this.ensureAccount();
        for (const sh of openShadows) {
          const shExitPrice = sh.side === 'LONG' ? tick.bestBid : tick.bestAsk;

          if (
            sh.rule === 'R1_ROUND50' &&
            !sh.breakevenMoved &&
            checkBreakevenTrigger(
              sh.side,
              shExitPrice,
              sh.entryPrice.toString(),
              sh.takeProfit.toString(),
            )
          ) {
            await this.prisma.shadowTrade.updateMany({
              where: { id: sh.id, status: 'OPEN', breakevenMoved: false },
              data: { stopLoss: sh.entryPrice, breakevenMoved: true },
            });
            sh.stopLoss = sh.entryPrice;
            sh.breakevenMoved = true;
          }

          let closeReason: CloseReason | null = null;
          let exitStr = shExitPrice;

          if (sh.timeExitAt && now >= sh.timeExitAt.getTime()) {
            closeReason = 'TIME_EXIT';
          } else {
            const trig = checkStopTrigger(
              sh.side,
              shExitPrice,
              sh.stopLoss.toString(),
              sh.takeProfit.toString(),
            );
            if (trig) {
              closeReason = trig === 'STOP_LOSS' && sh.breakevenMoved ? 'BREAKEVEN_SL' : trig;
              exitStr = shExitPrice;
            }
          }

          if (!closeReason) continue;
          const slDist = new Decimal(sh.slDistanceUsd.toString());
          const diff =
            sh.side === 'LONG'
              ? new Decimal(exitStr).minus(sh.entryPrice.toString())
              : new Decimal(sh.entryPrice.toString()).minus(exitStr);
          const { activeCostUsd } = computeTradeCostsUsd(
            account.costModel,
            sh.entryPrice.toString(),
            exitStr,
            '1',
          );
          const rVal = slDist.gt(0) ? diff.minus(activeCostUsd).div(slDist) : new Decimal(0);
          await this.prisma.shadowTrade.updateMany({
            where: { id: sh.id, status: 'OPEN' },
            data: {
              status: 'CLOSED',
              exitPrice: new Prisma.Decimal(exitStr),
              rMultiple: new Prisma.Decimal(rVal.toFixed(4)),
              closeReason,
              closedAt: new Date(),
            },
          });
        }
      }
    } finally {
      this.evaluating = false;
    }
  }

  /**
   * A position that another caller already closed is expected under concurrency (NotFound) and is
   * benign. Any other failure means a risk exit did NOT execute, so it must be loud.
   */
  private logAutoExitFailure(positionId: string, reason: CloseReason, err: unknown): void {
    if (err instanceof NotFoundException) {
      this.logger.debug(`Auto-exit ${reason} for ${positionId} skipped: already closed`);
      return;
    }
    this.logger.error(
      `AUTO-EXIT FAILED (${reason}) for position ${positionId}: ${(err as Error)?.message ?? err}`,
      (err as Error)?.stack,
    );
    this.events.emit(BOT_ACTIVITY_EVENT, {
      type: 'EXIT_FAILED',
      positionId,
      reason,
      message: (err as Error)?.message ?? String(err),
    });
  }

  async updateBotConfig(dto: UpdateBotConfigDto) {
    await this.ensureAccount();
    // Same row lock as every money transaction: a concurrent close cannot interleave with the
    // read of circuit-breaker / peak state below and have its write silently overwritten.
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM paper_accounts WHERE id = ${PERSONAL_ACCOUNT_ID} FOR UPDATE`;
      const current = await tx.paperAccount.findUniqueOrThrow({
        where: { id: PERSONAL_ACCOUNT_ID },
      });
      const data = this.buildConfigUpdate(dto);

      // Re-enabling the bot manually acknowledges and clears the circuit breaker. The new peak is
      // the REALIZED bot equity (free cash + margin still locked in live trades), not free cash
      // alone — otherwise open margin would look like an instant drawdown.
      if (dto.botEnabled && current.circuitBreakerTripped) {
        const liveOpen = await tx.position.findMany({
          where: { accountId: PERSONAL_ACCOUNT_ID, status: 'OPEN', isSimulated: false },
          select: { marginUsedThb: true },
        });
        const lockedMargin = liveOpen.reduce(
          (acc, p) => acc.plus(p.marginUsedThb.toString()),
          new Decimal(0),
        );
        data.circuitBreakerTripped = false;
        data.circuitBreakerReason = null;
        data.botPeakEquityThb = new Prisma.Decimal(
          new Decimal(current.botBalanceThb.toString()).plus(lockedMargin).toFixed(4),
        );
      }

      await tx.paperAccount.update({ where: { id: PERSONAL_ACCOUNT_ID }, data });
    }, MONEY_TX_OPTIONS);
    return this.getAccountState();
  }

  private buildConfigUpdate(dto: UpdateBotConfigDto): Prisma.PaperAccountUpdateInput {
    const data: Prisma.PaperAccountUpdateInput = {};
    if (dto.botEnabled !== undefined) data.botEnabled = dto.botEnabled;
    if (dto.r1Enabled !== undefined) data.r1Enabled = dto.r1Enabled;
    if (dto.r3Enabled !== undefined) data.r3Enabled = dto.r3Enabled;
    if (dto.r3MacroGuard !== undefined) data.r3MacroGuard = dto.r3MacroGuard;
    if (dto.skimMode !== undefined) data.skimMode = dto.skimMode;
    if (dto.skimTriggerPct !== undefined) {
      data.skimTriggerPct = new Prisma.Decimal(dto.skimTriggerPct.toFixed(2));
    }
    if (dto.riskPerTradePct !== undefined) {
      data.riskPerTradePct = new Prisma.Decimal(dto.riskPerTradePct.toFixed(2));
    }
    if (dto.maxDrawdownPct !== undefined) {
      data.maxDrawdownPct = new Prisma.Decimal(dto.maxDrawdownPct.toFixed(2));
    }
    if (dto.costModel !== undefined) data.costModel = dto.costModel;
    if (dto.notifyChannel !== undefined) data.notifyChannel = dto.notifyChannel;
    if (dto.notifyWebhookUrl !== undefined) data.notifyWebhookUrl = dto.notifyWebhookUrl ?? null;
    if (dto.lineUserId !== undefined) data.lineUserId = dto.lineUserId?.trim() || null;
    if (dto.lineChannelToken !== undefined && dto.lineChannelToken !== '') {
      data.lineChannelToken = dto.lineChannelToken?.trim() || null;
    }
    if (dto.notifyApiKey !== undefined && dto.notifyApiKey !== '') {
      data.notifyApiKey = dto.notifyApiKey?.trim() || null;
    }
    if (dto.notifyOnOpen !== undefined) data.notifyOnOpen = dto.notifyOnOpen;
    if (dto.notifyOnBreakeven !== undefined) data.notifyOnBreakeven = dto.notifyOnBreakeven;
    if (dto.notifyOnClose !== undefined) data.notifyOnClose = dto.notifyOnClose;
    if (dto.notifyOnCircuitBreaker !== undefined) {
      data.notifyOnCircuitBreaker = dto.notifyOnCircuitBreaker;
    }
    if (dto.notifyDailySummary !== undefined) data.notifyDailySummary = dto.notifyDailySummary;
    return data;
  }

  async transferWallet(dto: TransferWalletDto) {
    const amount = new Decimal(dto.amountThb).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    if (amount.lte(0)) throw new BadRequestException('จำนวนเงินต้องมากกว่า 0 บาท');

    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM paper_accounts WHERE id = ${PERSONAL_ACCOUNT_ID} FOR UPDATE`;
      const account = await tx.paperAccount.findUniqueOrThrow({
        where: { id: PERSONAL_ACCOUNT_ID },
      });
      const vault = new Decimal(account.vaultBalanceThb.toString());
      const bot = new Decimal(account.botBalanceThb.toString());
      const hwm = new Decimal(account.botHighWaterMarkThb.toString());
      const peak = new Decimal(account.botPeakEquityThb.toString());

      if (dto.direction === 'VAULT_TO_BOT') {
        if (amount.gt(vault)) {
          throw new BadRequestException(`เงินในตู้เซฟไม่พอ (มี ฿${vault.toFixed(2)})`);
        }
        const newVault = vault.minus(amount);
        const newBot = bot.plus(amount);
        await tx.paperAccount.update({
          where: { id: PERSONAL_ACCOUNT_ID },
          data: {
            vaultBalanceThb: new Prisma.Decimal(newVault.toFixed(4)),
            botBalanceThb: new Prisma.Decimal(newBot.toFixed(4)),
            botHighWaterMarkThb: new Prisma.Decimal(hwm.plus(amount).toFixed(4)),
            botPeakEquityThb: new Prisma.Decimal(peak.plus(amount).toFixed(4)),
          },
        });
        await tx.ledgerEntry.createMany({
          data: buildBalancedJournalRows(PERSONAL_ACCOUNT_ID, [
            {
              wallet: 'VAULT',
              type: 'VAULT_TO_BOT',
              amountThb: amount.neg(),
              balanceAfter: newVault,
              memo: `โอนจากตู้เซฟไปให้บอทบริหาร ฿${amount.toFixed(2)}`,
            },
            {
              wallet: 'BOT_FREE',
              type: 'VAULT_TO_BOT',
              amountThb: amount,
              balanceAfter: newBot,
              memo: `รับทุนเพิ่มจากตู้เซฟ ฿${amount.toFixed(2)}`,
            },
          ]),
        });
      } else {
        if (amount.gt(bot)) {
          throw new BadRequestException(`เงินว่างในพอร์ตบอทไม่พอ (มี ฿${bot.toFixed(2)})`);
        }
        const newBot = bot.minus(amount);
        const newVault = vault.plus(amount);
        const adjHwm = Decimal.max(new Decimal(0), hwm.minus(amount));
        const adjPeak = Decimal.max(newBot, peak.minus(amount));
        await tx.paperAccount.update({
          where: { id: PERSONAL_ACCOUNT_ID },
          data: {
            vaultBalanceThb: new Prisma.Decimal(newVault.toFixed(4)),
            botBalanceThb: new Prisma.Decimal(newBot.toFixed(4)),
            botHighWaterMarkThb: new Prisma.Decimal(adjHwm.toFixed(4)),
            botPeakEquityThb: new Prisma.Decimal(adjPeak.toFixed(4)),
          },
        });
        await tx.ledgerEntry.createMany({
          data: buildBalancedJournalRows(PERSONAL_ACCOUNT_ID, [
            {
              wallet: 'BOT_FREE',
              type: 'BOT_TO_VAULT',
              amountThb: amount.neg(),
              balanceAfter: newBot,
              memo: `ถอนทุนจากบอทกลับเข้าตู้เซฟ ฿${amount.toFixed(2)}`,
            },
            {
              wallet: 'VAULT',
              type: 'BOT_TO_VAULT',
              amountThb: amount,
              balanceAfter: newVault,
              memo: `รับเงินเก็บเข้าตู้เซฟ ฿${amount.toFixed(2)}`,
            },
          ]),
        });
      }
    }, MONEY_TX_OPTIONS);

    return this.getAccountState();
  }

  async depositFunds(dto: DepositVaultDto) {
    const amount = new Decimal(dto.amountThb).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    if (amount.lte(0)) throw new BadRequestException('จำนวนเงินฝากต้องมากกว่า 0 บาท');

    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM paper_accounts WHERE id = ${PERSONAL_ACCOUNT_ID} FOR UPDATE`;
      const account = await tx.paperAccount.findUniqueOrThrow({
        where: { id: PERSONAL_ACCOUNT_ID },
      });
      const toBot = dto.splitHalfToBot
        ? amount.mul('0.5').toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
        : new Decimal(0);
      const toVault = amount.minus(toBot);

      const newVault = new Decimal(account.vaultBalanceThb.toString()).plus(toVault);
      const newBot = new Decimal(account.botBalanceThb.toString()).plus(toBot);
      const newInitVault = new Decimal(account.initialVaultThb.toString()).plus(toVault);
      const newInitBot = new Decimal(account.initialBotThb.toString()).plus(toBot);
      const newHwm = new Decimal(account.botHighWaterMarkThb.toString()).plus(toBot);
      const newPeak = new Decimal(account.botPeakEquityThb.toString()).plus(toBot);

      await tx.paperAccount.update({
        where: { id: PERSONAL_ACCOUNT_ID },
        data: {
          vaultBalanceThb: new Prisma.Decimal(newVault.toFixed(4)),
          botBalanceThb: new Prisma.Decimal(newBot.toFixed(4)),
          initialVaultThb: new Prisma.Decimal(newInitVault.toFixed(4)),
          initialBotThb: new Prisma.Decimal(newInitBot.toFixed(4)),
          botHighWaterMarkThb: new Prisma.Decimal(newHwm.toFixed(4)),
          botPeakEquityThb: new Prisma.Decimal(newPeak.toFixed(4)),
        },
      });

      const legs = [];
      if (toVault.gt(0)) {
        legs.push({
          wallet: 'VAULT' as const,
          type: 'DEPOSIT' as const,
          amountThb: toVault,
          balanceAfter: newVault,
          memo: `ฝากเงินจำลองเข้าตู้เซฟ +฿${toVault.toFixed(2)}`,
        });
      }
      if (toBot.gt(0)) {
        legs.push({
          wallet: 'BOT_FREE' as const,
          type: 'DEPOSIT' as const,
          amountThb: toBot,
          balanceAfter: newBot,
          memo: `ฝากเงินจำลองเข้าพอร์ตบอท +฿${toBot.toFixed(2)}`,
        });
      }
      legs.push({
        wallet: 'EXTERNAL' as const,
        type: 'DEPOSIT' as const,
        amountThb: amount.neg(),
        memo: `แหล่งเงินฝากภายนอก -฿${amount.toFixed(2)}`,
      });
      await tx.ledgerEntry.createMany({
        data: buildBalancedJournalRows(PERSONAL_ACCOUNT_ID, legs),
      });
    }, MONEY_TX_OPTIONS);

    return this.getAccountState();
  }

  async updateReviewNote(positionId: string, reviewNote: string) {
    const pos = await this.prisma.position.findFirst({
      where: { id: positionId, accountId: PERSONAL_ACCOUNT_ID },
    });
    if (!pos) throw new NotFoundException('ไม่พบประวัติไม้นี้');
    return this.prisma.position.update({
      where: { id: pos.id },
      data: { reviewNote: reviewNote.trim() },
    });
  }

  async getJournalAndAnalytics(mode: 'live' | 'all' | 'sim' = 'all') {
    const account = await this.ensureAccount();
    const [allClosed, allShadows, ledger] = await Promise.all([
      this.prisma.position.findMany({
        where: { accountId: PERSONAL_ACCOUNT_ID, status: 'CLOSED' },
        orderBy: { closedAt: 'asc' },
      }),
      this.prisma.shadowTrade.findMany({
        where: { accountId: PERSONAL_ACCOUNT_ID, status: 'CLOSED' },
        orderBy: { closedAt: 'asc' },
      }),
      this.prisma.ledgerEntry.findMany({
        where: { accountId: PERSONAL_ACCOUNT_ID },
        orderBy: { createdAt: 'desc' },
        take: 40,
      }),
    ]);

    const liveCount = allClosed.filter((p) => !p.isSimulated).length;
    const simCount = allClosed.length - liveCount;
    const closed =
      mode === 'live'
        ? allClosed.filter((p) => !p.isSimulated)
        : mode === 'sim'
          ? allClosed.filter((p) => p.isSimulated)
          : allClosed;
    const shadows =
      mode === 'live'
        ? allShadows.filter((s) => !s.isSimulated)
        : mode === 'sim'
          ? allShadows.filter((s) => s.isSimulated)
          : allShadows;

    const initialTotal = new Decimal(account.initialVaultThb.toString()).plus(
      account.initialBotThb.toString(),
    );
    let runningPnlThb = new Decimal(0);
    let runningR = 0;
    let peakEquity = initialTotal;
    let maxDrawdownPct = new Decimal(0);
    let wins = 0;
    let grossProfitThb = new Decimal(0);
    let grossLossThb = new Decimal(0);
    let totalCostThb = new Decimal(0);
    let totalMt5R = 0;
    let totalSpotR = 0;

    const rValues: number[] = [];
    const equityCurve: Array<{ time: number; valueThb: number; valueR: number }> = [
      {
        time: Math.floor(account.createdAt.getTime() / 1000),
        valueThb: Number(initialTotal.toFixed(2)),
        valueR: 0,
      },
    ];

    const sessionMap: Record<
      MarketSession,
      { trades: number; wins: number; pnlThb: Decimal; totalR: number }
    > = {
      ASIA: { trades: 0, wins: 0, pnlThb: new Decimal(0), totalR: 0 },
      LONDON: { trades: 0, wins: 0, pnlThb: new Decimal(0), totalR: 0 },
      NEW_YORK: { trades: 0, wins: 0, pnlThb: new Decimal(0), totalR: 0 },
    };

    const ruleMap: Record<
      StrategyRule,
      { trades: number; wins: number; pnlThb: Decimal; rValues: number[] }
    > = {
      R1_ROUND50: { trades: 0, wins: 0, pnlThb: new Decimal(0), rValues: [] },
      R3_MORNING: { trades: 0, wins: 0, pnlThb: new Decimal(0), rValues: [] },
      MANUAL: { trades: 0, wins: 0, pnlThb: new Decimal(0), rValues: [] },
    };

    for (const p of closed) {
      const pnlThb = new Decimal(p.realizedPnlThb?.toString() ?? '0');
      const rVal = Number(p.rMultiple?.toString() ?? '0');
      const mt5R = Number(p.altMt5RMultiple?.toString() ?? rVal);
      const spotR = Number(p.altSpotRMultiple?.toString() ?? rVal);

      rValues.push(rVal);
      totalMt5R += mt5R;
      totalSpotR += spotR;
      runningR += rVal;
      runningPnlThb = runningPnlThb.plus(pnlThb);
      totalCostThb = totalCostThb.plus(p.costThb?.toString() ?? '0');

      const curEq = initialTotal.plus(runningPnlThb);
      if (curEq.gt(peakEquity)) peakEquity = curEq;
      if (peakEquity.gt(0)) {
        const dd = peakEquity.minus(curEq).div(peakEquity).mul(100);
        if (dd.gt(maxDrawdownPct)) maxDrawdownPct = dd;
      }

      if (pnlThb.gt(0)) {
        wins += 1;
        grossProfitThb = grossProfitThb.plus(pnlThb);
      } else if (pnlThb.lt(0)) {
        grossLossThb = grossLossThb.plus(pnlThb.abs());
      }

      const ts = Math.floor((p.closedAt ?? p.openedAt).getTime() / 1000);
      const lastPt = equityCurve[equityCurve.length - 1];
      const safeTs = ts <= lastPt.time ? lastPt.time + 1 : ts;
      equityCurve.push({
        time: safeTs,
        valueThb: Number(curEq.toFixed(2)),
        valueR: Number(runningR.toFixed(2)),
      });

      const sStat = sessionMap[p.session];
      sStat.trades += 1;
      if (pnlThb.gt(0)) sStat.wins += 1;
      sStat.pnlThb = sStat.pnlThb.plus(pnlThb);
      sStat.totalR += rVal;

      const rStat = ruleMap[p.rule];
      rStat.trades += 1;
      if (pnlThb.gt(0)) rStat.wins += 1;
      rStat.pnlThb = rStat.pnlThb.plus(pnlThb);
      rStat.rValues.push(rVal);
    }

    const totalTrades = closed.length;
    const quant = computeQuantStats(rValues);
    const shadowRValues = shadows.map((sh) => Number(sh.rMultiple?.toString() ?? '0'));
    const shadowQuant = computeQuantStats(shadowRValues);

    // Build dual R curve (Bot vs Shadow Random) with monotonic unix timestamps for Lightweight Charts
    const shadowCurve: Array<{ time: number; valueR: number }> = [
      { time: Math.floor(account.createdAt.getTime() / 1000), valueR: 0 },
    ];
    let runShadowR = 0;
    for (const sh of shadows) {
      runShadowR += Number(sh.rMultiple?.toString() ?? '0');
      const ts = Math.floor((sh.closedAt ?? sh.openedAt).getTime() / 1000);
      const last = shadowCurve[shadowCurve.length - 1];
      shadowCurve.push({
        time: ts <= last.time ? last.time + 1 : ts,
        valueR: Number(runShadowR.toFixed(2)),
      });
    }

    const edgeOverRandomR = (Number(quant.totalR) - Number(shadowQuant.totalR)).toFixed(2);
    const winRate = totalTrades > 0 ? ((wins / totalTrades) * 100).toFixed(1) : '0.0';
    const profitFactor = grossLossThb.gt(0)
      ? grossProfitThb.div(grossLossThb).toFixed(2)
      : grossProfitThb.gt(0)
        ? '∞'
        : '0.00';

    return {
      filterMode: mode,
      counts: {
        all: allClosed.length,
        live: liveCount,
        sim: simCount,
      },
      stats: {
        totalTrades,
        wins,
        losses: totalTrades - wins,
        winRate,
        netPnlThb: runningPnlThb.toFixed(2),
        netPnlPct: initialTotal.gt(0) ? runningPnlThb.div(initialTotal).mul(100).toFixed(2) : '0.00',
        profitFactor,
        maxDrawdownPct: maxDrawdownPct.toFixed(2),
        totalCostThb: totalCostThb.toFixed(2),
        quant,
        costComparison: {
          activeModel: account.costModel,
          mt5TotalR: totalMt5R.toFixed(2),
          spotTotalR: totalSpotR.toFixed(2),
          deltaR: (totalMt5R - totalSpotR).toFixed(2),
        },
        shadowBaseline: {
          trades: shadows.length,
          totalR: shadowQuant.totalR,
          avgR: shadowQuant.avgR,
          tStat: shadowQuant.tStat,
          edgeOverRandomR,
        },
      },
      equityCurve,
      shadowCurve,
      byRule: (['R1_ROUND50', 'R3_MORNING', 'MANUAL'] as StrategyRule[]).map((rule) => {
        const st = ruleMap[rule];
        const q = computeQuantStats(st.rValues);
        return {
          rule,
          trades: st.trades,
          winRate: st.trades > 0 ? ((st.wins / st.trades) * 100).toFixed(0) : '0',
          pnlThb: st.pnlThb.toFixed(2),
          totalR: q.totalR,
          avgR: q.avgR,
          tStat: q.tStat,
        };
      }),
      bySession: (['ASIA', 'LONDON', 'NEW_YORK'] as MarketSession[]).map((s) => ({
        session: s,
        trades: sessionMap[s].trades,
        winRate:
          sessionMap[s].trades > 0
            ? ((sessionMap[s].wins / sessionMap[s].trades) * 100).toFixed(0)
            : '0',
        pnlThb: sessionMap[s].pnlThb.toFixed(2),
        totalR: sessionMap[s].totalR.toFixed(2),
      })),
      trades: [...closed].reverse(),
      ledger,
    };
  }

  async clearSimulatedTrades() {
    const [posRes] = await Promise.all([
      this.prisma.position.deleteMany({
        where: {
          accountId: PERSONAL_ACCOUNT_ID,
          status: 'CLOSED',
          isSimulated: true,
        },
      }),
      this.prisma.shadowTrade.deleteMany({
        where: {
          accountId: PERSONAL_ACCOUNT_ID,
          status: 'CLOSED',
          isSimulated: true,
        },
      }),
    ]);
    return { deletedCount: posRes.count };
  }

  async testWebhook(dto?: TestWebhookDto) {
    let account = await this.ensureAccount();
    const updateData: Prisma.PaperAccountUpdateInput = {};
    if (dto?.notifyChannel) updateData.notifyChannel = dto.notifyChannel;
    if (dto?.notifyWebhookUrl?.trim()) updateData.notifyWebhookUrl = dto.notifyWebhookUrl.trim();
    if (dto?.lineUserId?.trim()) updateData.lineUserId = dto.lineUserId.trim();
    if (dto?.lineChannelToken?.trim()) updateData.lineChannelToken = dto.lineChannelToken.trim();
    if (dto?.notifyApiKey?.trim()) updateData.notifyApiKey = dto.notifyApiKey.trim();

    if (Object.keys(updateData).length > 0) {
      account = await this.prisma.paperAccount.update({
        where: { id: PERSONAL_ACCOUNT_ID },
        data: updateData,
      });
    }

    const res = await this.dispatchAlert(account, {
      event: 'TEST',
      title: 'ทดสอบการแจ้งเตือน Gold Quant Bot สำเร็จ!',
      description: 'ระบบพร้อมส่งการ์ด Flex / Embed ทุกครั้งที่บอทเปิดไม้, ย้าย SL เท่าทุน, ปิดไม้, โอนเข้าตู้เซฟ และสรุปรายวัน 03:05 น.',
      color: 'good',
      fields: [
        { name: 'ตู้เซฟ (Safe Vault)', value: `฿${Number(account.vaultBalanceThb).toFixed(2)}` },
        { name: 'พอร์ตบอท (Bot Wallet)', value: `฿${Number(account.botBalanceThb).toFixed(2)}` },
        { name: 'ช่องทางแจ้งเตือน', value: account.notifyChannel },
      ],
    });
    if (!res.ok) {
      throw new BadRequestException(res.error || 'ส่งข้อความทดสอบไม่สำเร็จ');
    }
    return { sent: true, channel: account.notifyChannel };
  }

  /**
   * Sends the daily 03:05 BKK (20:05 UTC) portfolio summary via LINE or Webhook.
   */
  async sendDailySummary(manualTest = false): Promise<{ sent: boolean; skipped?: string }> {
    const account = await this.ensureAccount();
    if (!manualTest && !account.notifyDailySummary) {
      return { sent: false, skipped: 'DISABLED' };
    }

    const [state, journal] = await Promise.all([
      this.getAccountState(),
      this.getJournalAndAnalytics('live'),
    ]);

    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const todayClosed = await this.prisma.position.findMany({
      where: {
        accountId: PERSONAL_ACCOUNT_ID,
        status: 'CLOSED',
        isSimulated: false,
        closedAt: { gte: since },
      },
    });
    const todayR = todayClosed.reduce((s, p) => s + Number(p.rMultiple?.toString() ?? '0'), 0);
    const todayPnlThb = todayClosed.reduce((s, p) => s + Number(p.realizedPnlThb?.toString() ?? '0'), 0);

    const res = await this.dispatchAlert(account, {
      event: 'DAILY_SUMMARY',
      title: `สรุปพอร์ตประจำวัน (${new Date().toLocaleDateString('th-TH')})`,
      description: `ปิดตลาดรอบวันเรียบร้อย (ไม่มีไม้ถือข้ามคืน) · เงินรวม ฿${state.account.totalEquityThb}`,
      color: todayR >= 0 ? 'good' : 'gold',
      fields: [
        { name: 'ตู้เซฟ (Safe Vault)', value: `฿${state.account.vaultBalanceThb}` },
        { name: 'พอร์ตบอท (Bot Wallet)', value: `฿${state.account.botEquityThb}` },
        { name: 'ผลงาน 24 ชม. ล่าสุด', value: `${todayClosed.length} ไม้ · ${todayR >= 0 ? '+' : ''}${todayR.toFixed(2)}R (${todayPnlThb >= 0 ? '+' : ''}฿${todayPnlThb.toFixed(2)})` },
        { name: 'สะสมบอทจริง vs สุ่ม', value: `${journal.stats.quant.totalR}R vs ${journal.stats.shadowBaseline.totalR}R (t=${journal.stats.quant.tStat})` },
        { name: 'Drawdown ปัจจุบัน', value: `${state.account.currentDrawdownPct}% / ${state.account.maxDrawdownPct}%` },
        { name: 'เป้าตัดกำไรถัดไป', value: `฿${state.account.skimTargetThb} (${state.account.skimProgressPct}%)` },
      ],
    });
    if (!res.ok && manualTest) {
      throw new BadRequestException(res.error || 'ส่งสรุปรายวันไม่สำเร็จ');
    }
    return { sent: res.ok };
  }

  async resetAccount(dto: ResetAccountDto) {
    const vault = new Decimal(dto.vaultThb).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const bot = new Decimal(dto.botThb).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    if (vault.lt(0) || bot.lt(100)) {
      throw new BadRequestException('เงินพอร์ตบอทตั้งต้นต้องอย่างน้อย ฿100');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM paper_accounts WHERE id = ${PERSONAL_ACCOUNT_ID} FOR UPDATE`;
      await tx.shadowTrade.deleteMany({ where: { accountId: PERSONAL_ACCOUNT_ID } });
      await tx.position.deleteMany({ where: { accountId: PERSONAL_ACCOUNT_ID } });
      await tx.ledgerEntry.deleteMany({ where: { accountId: PERSONAL_ACCOUNT_ID } });
      await tx.paperAccount.update({
        where: { id: PERSONAL_ACCOUNT_ID },
        data: {
          vaultBalanceThb: new Prisma.Decimal(vault.toFixed(4)),
          botBalanceThb: new Prisma.Decimal(bot.toFixed(4)),
          initialVaultThb: new Prisma.Decimal(vault.toFixed(4)),
          initialBotThb: new Prisma.Decimal(bot.toFixed(4)),
          botHighWaterMarkThb: new Prisma.Decimal(bot.toFixed(4)),
          botPeakEquityThb: new Prisma.Decimal(bot.toFixed(4)),
          skimMode: dto.skimMode ?? 'HYBRID_50_50',
          circuitBreakerTripped: false,
          circuitBreakerReason: null,
          botEnabled: true,
        },
      });
      const resetLegs = [];
      if (vault.gt(0)) {
        resetLegs.push({
          wallet: 'VAULT' as const,
          type: 'RESET' as const,
          amountThb: vault,
          balanceAfter: vault,
          memo: `รีเซ็ตตู้เซฟตั้งต้น ฿${vault.toFixed(2)}`,
        });
      }
      resetLegs.push({
        wallet: 'BOT_FREE' as const,
        type: 'RESET' as const,
        amountThb: bot,
        balanceAfter: bot,
        memo: `รีเซ็ตพอร์ตบอทตั้งต้น ฿${bot.toFixed(2)}`,
      });
      resetLegs.push({
        wallet: 'EXTERNAL' as const,
        type: 'RESET' as const,
        amountThb: vault.plus(bot).neg(),
        memo: `แหล่งทุนตั้งต้นหลังรีเซ็ต -฿${vault.plus(bot).toFixed(2)}`,
      });
      await tx.ledgerEntry.createMany({
        data: buildBalancedJournalRows(PERSONAL_ACCOUNT_ID, resetLegs),
      });
    }, MONEY_TX_OPTIONS);

    return this.getAccountState();
  }

  /**
   * Helper for BotService to compute exact R1 / R3 time exit timestamps.
   */
  getTimeExitForRule(rule: 'R1_ROUND50' | 'R3_MORNING', now = new Date()): Date {
    return rule === 'R1_ROUND50' ? computeR1TimeExit(now) : computeR3TimeExit(now);
  }

  /**
   * Unified alert dispatcher supporting:
   *  1. LINE_BRIDGE: POST to user's line-webhook-bot-go (/api/notify) -> Go pushes LINE Flex Card
   *  2. LINE_DIRECT: Direct POST to https://api.line.me/v2/bot/message/push with Bearer Token
   *  3. WEBHOOK:     Discord Rich Embed or generic HTTPS JSON webhook
   */
  private async dispatchAlert(
    account: PaperAccount,
    alert: WebhookAlertPayload,
  ): Promise<{ ok: boolean; error?: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7000);
    try {
      if (account.notifyChannel === 'LINE_BRIDGE') {
        const url = resolveLineBridgeUrl();
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        const notifyKey = resolveNotifyApiKey(account.notifyApiKey);
        if (notifyKey) {
          headers['X-Notify-Key'] = notifyKey;
        }
        const res = await fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(buildLineBridgeBody(account.lineUserId, alert)),
          signal: controller.signal,
        });
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          return {
            ok: false,
            error: `Go LINE Bot (${url}) ตอบกลับ HTTP ${res.status}: ${text.slice(0, 140)}`,
          };
        }
        return { ok: true };
      }

      if (account.notifyChannel === 'LINE_DIRECT') {
        const token = account.lineChannelToken?.trim() || process.env.LINE_CHANNEL_ACCESS_TOKEN;
        const userId = account.lineUserId?.trim() || process.env.LINE_USER_ID;
        if (!token || !userId) {
          return {
            ok: false,
            error: 'กรุณากรอก LINE Channel Access Token และ LINE User ID (U...) ให้ครบก่อนทดสอบ',
          };
        }
        const res = await fetch(LINE_PUSH_API_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(buildLineFlexPushBody(userId, alert)),
          signal: controller.signal,
        });
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          return {
            ok: false,
            error: `LINE Messaging API ตอบกลับ HTTP ${res.status}: ${text.slice(0, 140)}`,
          };
        }
        return { ok: true };
      }

      // Generic Webhook / Discord
      const url = account.notifyWebhookUrl?.trim();
      if (!url) {
        return { ok: false, error: 'กรุณากรอก Webhook URL ก่อนทดสอบ' };
      }
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildWebhookBody(url, alert)),
        signal: controller.signal,
      });
      if (!res.ok) {
        return { ok: false, error: `ปลายทาง Webhook ตอบกลับ HTTP ${res.status}` };
      }
      return { ok: true };
    } catch (err) {
      const msg = (err as Error).message || 'network error';
      if (account.notifyChannel === 'LINE_BRIDGE') {
        return {
          ok: false,
          error: `เชื่อมต่อ Go LINE Bot ไม่ได้ (${msg}) — ตรวจสอบว่าเปิดเซิร์ฟเวอร์ line-webhook-bot-go แล้ว`,
        };
      }
      return { ok: false, error: `ส่งแจ้งเตือนไม่สำเร็จ (${msg})` };
    } finally {
      clearTimeout(timer);
    }
  }
}
