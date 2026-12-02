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
  Prisma,
  Side,
  StrategyRule,
} from '@prisma/client';
import Decimal from 'decimal.js';
import { classifyBangkokSession, PRIMARY_SYMBOL } from '../config/assets.config';
import { POSITION_CLOSED_EVENT } from '../market/market.gateway';
import { GOLD_TICK_EVENT, GoldTick, MarketService } from '../market/market.service';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import {
  DepositVaultDto,
  OpenPositionDto,
  ResetAccountDto,
  TransferWalletDto,
  UpdateBotConfigDto,
} from './dto/trading.dto';
import { checkStopTrigger, computePositionPnl } from './pnl.util';
import {
  checkBreakevenTrigger,
  computeQuantStats,
  computeR1TimeExit,
  computeR3TimeExit,
  computeTradeCostsUsd,
  evaluateProfitSkim,
} from './quant.util';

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
}

@Injectable()
export class TradingService implements OnModuleInit {
  private readonly logger = new Logger(TradingService.name);
  private evaluating = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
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
            data: [
              {
                wallet: 'VAULT',
                type: 'DEPOSIT',
                amountThb: new Prisma.Decimal('1000'),
                balanceAfter: new Prisma.Decimal('1000'),
                memo: 'ฝากตั้งต้นเข้าตู้เซฟ (Safe Vault ฿1,000)',
              },
              {
                wallet: 'BOT',
                type: 'DEPOSIT',
                amountThb: new Prisma.Decimal('1000'),
                balanceAfter: new Prisma.Decimal('1000'),
                memo: 'จัดสรรทุนให้บอทบริหาร (Bot Wallet ฿1,000 · เสี่ยงไม้ละ 1% = ฿10)',
              },
            ],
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
      const marginThb = new Decimal(p.marginUsedThb.toString());
      totalMarginUsedThb = totalMarginUsedThb.plus(marginThb);

      const unrealizedUsd = latest
        ? computePositionPnl(p.side, p.entryPrice.toString(), latest.price, p.quantity.toString())
        : new Decimal(0);
      const unrealizedThb = unrealizedUsd.mul(fx);

      totalUnrealizedPnlUsd = totalUnrealizedPnlUsd.plus(unrealizedUsd);
      totalUnrealizedPnlThb = totalUnrealizedPnlThb.plus(unrealizedThb);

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
        notifyWebhookUrl: account.notifyWebhookUrl,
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

    const created = await this.prisma.$transaction(async (tx) => {
      const account = await tx.paperAccount.findUniqueOrThrow({
        where: { id: PERSONAL_ACCOUNT_ID },
      });

      const botFree = new Decimal(account.botBalanceThb.toString());
      const openPos = await tx.position.findMany({
        where: { accountId: PERSONAL_ACCOUNT_ID, status: 'OPEN' },
        select: { marginUsedThb: true },
      });
      const openMargin = openPos.reduce(
        (acc, p) => acc.plus(p.marginUsedThb.toString()),
        new Decimal(0),
      );
      const botEquityBase = botFree.plus(openMargin);

      const riskPct = new Decimal(account.riskPerTradePct.toString());
      const riskThb = botEquityBase.mul(riskPct).div(100).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
      if (riskThb.lte(0) || riskThb.gt(botFree)) {
        throw new BadRequestException(
          `เงินในพอร์ตบอทไม่พอเปิดไม้ (เหลือ ฿${botFree.toFixed(2)}, ต้องการกันความเสี่ยง ฿${riskThb.toFixed(2)})`,
        );
      }

      const riskUsd = riskThb.div(fx);
      const quantityOz = riskUsd.div(slDist);
      const newBotFree = botFree.minus(riskThb);

      await tx.paperAccount.update({
        where: { id: PERSONAL_ACCOUNT_ID },
        data: { botBalanceThb: new Prisma.Decimal(newBotFree.toFixed(4)) },
      });

      const pos = await tx.position.create({
        data: {
          accountId: PERSONAL_ACCOUNT_ID,
          symbol: PRIMARY_SYMBOL,
          rule: params.rule,
          isSimulated: Boolean(params.isSimulated),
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

      await tx.ledgerEntry.create({
        data: {
          accountId: PERSONAL_ACCOUNT_ID,
          positionId: pos.id,
          wallet: 'BOT',
          type: 'MARGIN_LOCK',
          amountThb: new Prisma.Decimal(riskThb.neg().toFixed(4)),
          balanceAfter: new Prisma.Decimal(newBotFree.toFixed(4)),
          memo: `เปิดไม้ ${params.rule} ${params.side} @ $${entry.toFixed(2)} (กันความเสี่ยง 1R = ฿${riskThb.toFixed(2)})`,
        },
      });

      return pos;
    });

    this.events.emit(BOT_ACTIVITY_EVENT, {
      type: 'POSITION_OPENED',
      positionId: created.id,
      rule: created.rule,
      side: created.side,
      entryPrice: created.entryPrice.toString(),
    });

    return created;
  }

  /**
   * Manual paper trade (optional override) using exact fixed-risk THB sizing.
   */
  async openPosition(dto: OpenPositionDto) {
    const latest = this.market.getLatest();
    if (!latest) {
      throw new BadRequestException('กำลังรอราคาทองคำสดจากตลาด — ลองใหม่อีกครั้งใน 2 วินาที');
    }

    const entry = new Decimal(latest.price);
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
      entryPrice: latest.price,
      slDistanceUsd: Number(slDist.toFixed(4)),
      tpDistanceUsd: Number(tpDist.toFixed(4)),
      setupTag: dto.setupTag?.trim() || 'Manual Practice',
      entryNote: dto.entryNote?.trim() || 'เปิดไม้ทดลองด้วยตนเอง',
      timeExitAt: null,
    });
  }

  async closePosition(positionId: string, reason: CloseReason = 'MANUAL', forcedPrice?: string) {
    const acquired = await this.redis.acquireCloseLock(positionId, 15);
    if (!acquired) {
      throw new BadRequestException('ไม้นี้กำลังถูกปิดอยู่');
    }

    const latest = this.market.getLatest();
    if (!forcedPrice && !latest) {
      throw new BadRequestException('ยังไม่ได้รับราคาทองคำสดสำหรับปิดไม้');
    }

    const result = await this.prisma.$transaction(async (tx) => {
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
      const netPnlThb = netPnlUsd.mul(fx);
      const costThb = activeCostUsd.mul(fx);

      const initRiskUsd = new Decimal(pos.initialRiskUsd.toString());
      const rMultiple = initRiskUsd.gt(0) ? netPnlUsd.div(initRiskUsd) : new Decimal(0);
      const altMt5R = initRiskUsd.gt(0) ? grossPnlUsd.minus(mt5CostUsd).div(initRiskUsd) : new Decimal(0);
      const altSpotR = initRiskUsd.gt(0) ? grossPnlUsd.minus(spotCostUsd).div(initRiskUsd) : new Decimal(0);

      const marginThb = new Decimal(pos.marginUsedThb.toString());
      const afterRelease = new Decimal(account.botBalanceThb.toString()).plus(marginThb);
      let newBotFree = Decimal.max(new Decimal(0), afterRelease.plus(netPnlThb));
      let newVault = new Decimal(account.vaultBalanceThb.toString());
      let newHwm = new Decimal(account.botHighWaterMarkThb.toString());
      let newPeak = new Decimal(account.botPeakEquityThb.toString());

      // Check remaining open positions to compute realized Bot equity
      const otherOpen = await tx.position.findMany({
        where: { accountId: PERSONAL_ACCOUNT_ID, status: 'OPEN', id: { not: pos.id } },
        select: { marginUsedThb: true },
      });
      const otherMargin = otherOpen.reduce(
        (acc, p) => acc.plus(p.marginUsedThb.toString()),
        new Decimal(0),
      );

      const realizedBotEquityBeforeSkim = newBotFree.plus(otherMargin);

      // Record trade close ledger entries first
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

      await tx.ledgerEntry.createMany({
        data: [
          {
            accountId: PERSONAL_ACCOUNT_ID,
            positionId: pos.id,
            wallet: 'BOT',
            type: 'MARGIN_RELEASE',
            amountThb: new Prisma.Decimal(marginThb.toFixed(4)),
            balanceAfter: new Prisma.Decimal(afterRelease.toFixed(4)),
            memo: `คืนเงินกันความเสี่ยง (${reason})`,
          },
          {
            accountId: PERSONAL_ACCOUNT_ID,
            positionId: pos.id,
            wallet: 'BOT',
            type: 'REALIZED_PNL',
            amountThb: new Prisma.Decimal(netPnlThb.toFixed(4)),
            balanceAfter: new Prisma.Decimal(newBotFree.toFixed(4)),
            memo: `ปิดไม้ ${pos.rule} ${pos.side} @ $${Number(exitStr).toFixed(2)} (${rMultiple.gte(0) ? '+' : ''}${rMultiple.toFixed(2)}R หลังหักต้นทุน ฿${costThb.toFixed(2)})`,
          },
        ],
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
        newHwm = skim.newHighWaterMarkThb;
        if (skim.toVaultThb.gt(0) && newBotFree.gte(skim.toVaultThb)) {
          skimmedToVault = skim.toVaultThb;
          newBotFree = newBotFree.minus(skimmedToVault);
          newVault = newVault.plus(skimmedToVault);

          await tx.ledgerEntry.createMany({
            data: [
              {
                accountId: PERSONAL_ACCOUNT_ID,
                positionId: pos.id,
                wallet: 'BOT',
                type: 'PROFIT_SKIM',
                amountThb: new Prisma.Decimal(skimmedToVault.neg().toFixed(4)),
                balanceAfter: new Prisma.Decimal(newBotFree.toFixed(4)),
                memo: `ตัดกำไรครบ +${account.skimTriggerPct.toString()}% (${account.skimMode}) โอนเข้าตู้เซฟ ฿${skimmedToVault.toFixed(2)}`,
              },
              {
                accountId: PERSONAL_ACCOUNT_ID,
                positionId: pos.id,
                wallet: 'VAULT',
                type: 'PROFIT_SKIM',
                amountThb: new Prisma.Decimal(skimmedToVault.toFixed(4)),
                balanceAfter: new Prisma.Decimal(newVault.toFixed(4)),
                memo: `รับกำไรจากบอท (${account.skimMode}) เข้าตู้เซฟปลอดภัย`,
              },
            ],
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
      let tripReason = account.circuitBreakerReason;
      let botEnabled = account.botEnabled;
      const maxDd = new Decimal(account.maxDrawdownPct.toString());
      if (newPeak.gt(0)) {
        const ddPct = newPeak.minus(realizedBotEquityAfterSkim).div(newPeak).mul(100);
        if (ddPct.gte(maxDd) && !tripped) {
          tripped = true;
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
        notifyWebhookUrl: account.notifyWebhookUrl,
        pnlThb: netPnlThb.toFixed(2),
        rMultiple: rMultiple.toFixed(2),
        skimmedToVaultThb: skimmedToVault.toFixed(2),
        circuitBreakerTripped: tripped,
      };
    });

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
    });

    if (reason !== 'MANUAL' && result.notifyWebhookUrl) {
      const skimNote =
        Number(result.skimmedToVaultThb) > 0
          ? ` | โอนเข้าตู้เซฟ +฿${result.skimmedToVaultThb}`
          : '';
      void this.sendWebhook(
        result.notifyWebhookUrl,
        `Gold Quant Bot — ปิดไม้ ${result.closed.rule} ${result.closed.side} (${reason}) @ $${Number(result.exitStr).toFixed(2)} | ${Number(result.rMultiple) >= 0 ? '+' : ''}${result.rMultiple}R (฿${result.pnlThb})${skimNote}`,
      );
    }

    return result.closed;
  }

  /**
   * Simulates an instant outcome (TP / SL / 90% Breakeven) on an open paper position for demo/learning.
   */
  async simulatePositionOutcome(
    positionId: string,
    outcome: 'TAKE_PROFIT' | 'STOP_LOSS' | 'BREAKEVEN_90',
  ) {
    const pos = await this.prisma.position.findFirst({
      where: { id: positionId, accountId: PERSONAL_ACCOUNT_ID, status: 'OPEN' },
    });
    if (!pos) throw new NotFoundException('ไม่พบไม้ที่เปิดอยู่');

    if (outcome === 'BREAKEVEN_90') {
      const updated = await this.prisma.position.update({
        where: { id: pos.id },
        data: { stopLoss: pos.entryPrice, breakevenMoved: true },
      });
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
      return this.closePosition(pos.id, 'TAKE_PROFIT', pos.takeProfit.toString());
    }

    if (!pos.stopLoss) throw new BadRequestException('ไม้นี้ไม่มี Stop Loss');
    const reason: CloseReason = pos.breakevenMoved ? 'BREAKEVEN_SL' : 'STOP_LOSS';
    return this.closePosition(pos.id, reason, pos.stopLoss.toString());
  }

  /**
   * Tick-by-tick Execution Manager:
   *  1. R1 90%-to-TP Breakeven SL move (verified from gold-ai-source; NEVER applied to R3)
   *  2. Time Exit (R1: 6h or 19:55 UTC / R3: 20:00 UTC) -> zero overnight swap
   *  3. Exact SL / TP Trigger
   */
  @OnEvent(GOLD_TICK_EVENT)
  async evaluateOpenPositions(tick: GoldTick): Promise<void> {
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
        // 1. Check 90%-to-TP Breakeven for R1 only
        if (
          pos.rule === 'R1_ROUND50' &&
          !pos.breakevenMoved &&
          pos.takeProfit &&
          checkBreakevenTrigger(
            pos.side,
            tick.price,
            pos.entryPrice.toString(),
            pos.takeProfit.toString(),
          )
        ) {
          await this.prisma.position.update({
            where: { id: pos.id },
            data: { stopLoss: pos.entryPrice, breakevenMoved: true },
          });
          pos.stopLoss = pos.entryPrice;
          pos.breakevenMoved = true;
          this.logger.log(`Moved SL to breakeven (90% TP) for ${pos.rule} ${pos.id}`);
          this.events.emit(BOT_ACTIVITY_EVENT, {
            type: 'BREAKEVEN_MOVED',
            positionId: pos.id,
            rule: pos.rule,
            entryPrice: pos.entryPrice.toString(),
          });
        }

        // 2. Check Time Exit (zero overnight swap)
        if (pos.timeExitAt && now >= pos.timeExitAt.getTime()) {
          this.logger.log(`Auto time-exit for ${pos.rule} ${pos.id} @ ${tick.price}`);
          try {
            await this.closePosition(pos.id, 'TIME_EXIT', tick.price);
          } catch (err) {
            this.logger.debug(`Skipped time-exit for ${pos.id}: ${(err as Error).message}`);
          }
          continue;
        }

        // 3. Check SL / TP
        const trigger = checkStopTrigger(
          pos.side,
          tick.price,
          pos.stopLoss?.toString() ?? null,
          pos.takeProfit?.toString() ?? null,
        );
        if (!trigger) continue;

        const effectiveReason: CloseReason =
          trigger === 'STOP_LOSS' && pos.breakevenMoved ? 'BREAKEVEN_SL' : trigger;
        this.logger.log(`Auto-closing ${pos.rule} ${pos.side} ${pos.id} via ${effectiveReason} @ ${tick.price}`);
        try {
          await this.closePosition(pos.id, effectiveReason, tick.price);
        } catch (err) {
          this.logger.debug(`Skipped auto-close for ${pos.id}: ${(err as Error).message}`);
        }
      }
    } finally {
      this.evaluating = false;
    }
  }

  async updateBotConfig(dto: UpdateBotConfigDto) {
    const current = await this.ensureAccount();
    const data: Prisma.PaperAccountUpdateInput = {};

    if (dto.botEnabled !== undefined) {
      data.botEnabled = dto.botEnabled;
      // Re-enabling bot manually acknowledges and clears circuit breaker
      if (dto.botEnabled && current.circuitBreakerTripped) {
        data.circuitBreakerTripped = false;
        data.circuitBreakerReason = null;
        data.botPeakEquityThb = current.botBalanceThb;
      }
    }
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
    if (dto.notifyWebhookUrl !== undefined) data.notifyWebhookUrl = dto.notifyWebhookUrl ?? null;

    await this.prisma.paperAccount.update({
      where: { id: PERSONAL_ACCOUNT_ID },
      data,
    });
    return this.getAccountState();
  }

  async transferWallet(dto: TransferWalletDto) {
    const amount = new Decimal(dto.amountThb);
    if (amount.lte(0)) throw new BadRequestException('จำนวนเงินต้องมากกว่า 0 บาท');

    await this.prisma.$transaction(async (tx) => {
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
          data: [
            {
              accountId: PERSONAL_ACCOUNT_ID,
              wallet: 'VAULT',
              type: 'VAULT_TO_BOT',
              amountThb: new Prisma.Decimal(amount.neg().toFixed(4)),
              balanceAfter: new Prisma.Decimal(newVault.toFixed(4)),
              memo: `โอนจากตู้เซฟไปให้บอทบริหาร ฿${amount.toFixed(2)}`,
            },
            {
              accountId: PERSONAL_ACCOUNT_ID,
              wallet: 'BOT',
              type: 'VAULT_TO_BOT',
              amountThb: new Prisma.Decimal(amount.toFixed(4)),
              balanceAfter: new Prisma.Decimal(newBot.toFixed(4)),
              memo: `รับทุนเพิ่มจากตู้เซฟ ฿${amount.toFixed(2)}`,
            },
          ],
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
          data: [
            {
              accountId: PERSONAL_ACCOUNT_ID,
              wallet: 'BOT',
              type: 'BOT_TO_VAULT',
              amountThb: new Prisma.Decimal(amount.neg().toFixed(4)),
              balanceAfter: new Prisma.Decimal(newBot.toFixed(4)),
              memo: `ถอนทุนจากบอทกลับเข้าตู้เซฟ ฿${amount.toFixed(2)}`,
            },
            {
              accountId: PERSONAL_ACCOUNT_ID,
              wallet: 'VAULT',
              type: 'BOT_TO_VAULT',
              amountThb: new Prisma.Decimal(amount.toFixed(4)),
              balanceAfter: new Prisma.Decimal(newVault.toFixed(4)),
              memo: `รับเงินเก็บเข้าตู้เซฟ ฿${amount.toFixed(2)}`,
            },
          ],
        });
      }
    });

    return this.getAccountState();
  }

  async depositFunds(dto: DepositVaultDto) {
    const amount = new Decimal(dto.amountThb);
    if (amount.lte(0)) throw new BadRequestException('จำนวนเงินฝากต้องมากกว่า 0 บาท');

    await this.prisma.$transaction(async (tx) => {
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

      const entries: Prisma.LedgerEntryCreateManyInput[] = [];
      if (toVault.gt(0)) {
        entries.push({
          accountId: PERSONAL_ACCOUNT_ID,
          wallet: 'VAULT',
          type: 'DEPOSIT',
          amountThb: new Prisma.Decimal(toVault.toFixed(4)),
          balanceAfter: new Prisma.Decimal(newVault.toFixed(4)),
          memo: `ฝากเงินจำลองเข้าตู้เซฟ +฿${toVault.toFixed(2)}`,
        });
      }
      if (toBot.gt(0)) {
        entries.push({
          accountId: PERSONAL_ACCOUNT_ID,
          wallet: 'BOT',
          type: 'DEPOSIT',
          amountThb: new Prisma.Decimal(toBot.toFixed(4)),
          balanceAfter: new Prisma.Decimal(newBot.toFixed(4)),
          memo: `ฝากเงินจำลองเข้าพอร์ตบอท +฿${toBot.toFixed(2)}`,
        });
      }
      await tx.ledgerEntry.createMany({ data: entries });
    });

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
    const [allClosed, ledger] = await Promise.all([
      this.prisma.position.findMany({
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
      },
      equityCurve,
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
    const res = await this.prisma.position.deleteMany({
      where: {
        accountId: PERSONAL_ACCOUNT_ID,
        status: 'CLOSED',
        isSimulated: true,
      },
    });
    return { deletedCount: res.count };
  }

  async testWebhook(overrideUrl?: string) {
    const account = await this.ensureAccount();
    const targetUrl = overrideUrl?.trim() || account.notifyWebhookUrl;
    if (!targetUrl) {
      throw new BadRequestException('กรุณากรอก Webhook URL (เช่น Discord หรือ webhook.site) ก่อนทดสอบ');
    }

    if (overrideUrl?.trim() && overrideUrl.trim() !== account.notifyWebhookUrl) {
      await this.prisma.paperAccount.update({
        where: { id: PERSONAL_ACCOUNT_ID },
        data: { notifyWebhookUrl: overrideUrl.trim() },
      });
    }

    const ok = await this.sendWebhook(
      targetUrl,
      'Gold Quant Bot — ทดสอบการแจ้งเตือนสำเร็จ! ระบบพร้อมส่งแจ้งเตือนเมื่อบอทปิดไม้และโอนกำไรเข้าตู้เซฟแล้ว',
    );
    if (!ok) {
      throw new BadRequestException('ปลายทาง Webhook ไม่ตอบกลับสถานะ HTTP 2xx — ตรวจสอบว่าลิงก์ถูกต้องและเป็น HTTPS');
    }
    return { sent: true, savedUrl: targetUrl };
  }

  async resetAccount(dto: ResetAccountDto) {
    const vault = new Decimal(dto.vaultThb);
    const bot = new Decimal(dto.botThb);
    if (vault.lt(0) || bot.lt(100)) {
      throw new BadRequestException('เงินพอร์ตบอทตั้งต้นต้องอย่างน้อย ฿100');
    }

    await this.prisma.$transaction(async (tx) => {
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
      await tx.ledgerEntry.createMany({
        data: [
          {
            accountId: PERSONAL_ACCOUNT_ID,
            wallet: 'VAULT',
            type: 'RESET',
            amountThb: new Prisma.Decimal(vault.toFixed(4)),
            balanceAfter: new Prisma.Decimal(vault.toFixed(4)),
            memo: `รีเซ็ตตู้เซฟตั้งต้น ฿${vault.toFixed(2)}`,
          },
          {
            accountId: PERSONAL_ACCOUNT_ID,
            wallet: 'BOT',
            type: 'RESET',
            amountThb: new Prisma.Decimal(bot.toFixed(4)),
            balanceAfter: new Prisma.Decimal(bot.toFixed(4)),
            memo: `รีเซ็ตพอร์ตบอทตั้งต้น ฿${bot.toFixed(2)}`,
          },
        ],
      });
    });

    return this.getAccountState();
  }

  /**
   * Helper for BotService to compute exact R1 / R3 time exit timestamps.
   */
  getTimeExitForRule(rule: 'R1_ROUND50' | 'R3_MORNING', now = new Date()): Date {
    return rule === 'R1_ROUND50' ? computeR1TimeExit(now) : computeR3TimeExit(now);
  }

  private async sendWebhook(url: string, text: string): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: text, text }),
        signal: controller.signal,
      });
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}
