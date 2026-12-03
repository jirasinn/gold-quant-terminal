import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import Decimal from 'decimal.js';
import { GoldTick } from '../market/market.service';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import { PERSONAL_ACCOUNT_ID, TradingService } from './trading.service';

const runIntegration = process.env.RUN_INTEGRATION_TESTS === 'true';
const describeIntegration = runIntegration ? describe : describe.skip;

describeIntegration('Gold Quant Terminal — Real PostgreSQL & Redis Integration Suite', () => {
  let prisma: PrismaService;
  let redis: RedisService;
  let trading: TradingService;
  let currentTick: GoldTick;

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();

    redis = new RedisService(new ConfigService());
    await redis.onModuleInit();

    currentTick = {
      symbol: 'PAXGUSDT',
      price: '4500.00',
      bestBid: '4499.80',
      bestAsk: '4500.20',
      spreadUsd: '0.40',
      open24h: '4480.00',
      high24h: '4550.00',
      low24h: '4450.00',
      volume24hQuote: '1500000',
      changePct24h: '0.50',
      usdThb: '34.00',
      thaiGold965Baht: '72000',
      session: 'LONDON',
      updatedAt: new Date().toISOString(),
    };

    const marketStub = {
      getLatest: () => currentTick,
      getUsdThb: () => '34.00',
    };

    trading = new TradingService(
      prisma,
      redis,
      marketStub as never,
      new EventEmitter2(),
    );
  }, 15_000);

  beforeEach(async () => {
    await trading.ensureAccount();
    await trading.resetAccount({
      vaultThb: '1000.00',
      botThb: '1000.00',
      skimMode: 'HYBRID_50_50',
    });
  });

  afterAll(async () => {
    await redis?.onModuleDestroy();
    await prisma?.$disconnect();
  });

  async function assertTrueDoubleEntryConservation() {
    const account = await prisma.paperAccount.findUniqueOrThrow({
      where: { id: PERSONAL_ACCOUNT_ID },
    });
    const openPositions = await prisma.position.findMany({
      where: { accountId: PERSONAL_ACCOUNT_ID, status: 'OPEN' },
      select: { marginUsedThb: true },
    });
    const entries = await prisma.ledgerEntry.findMany({
      where: { accountId: PERSONAL_ACCOUNT_ID },
      select: { journalId: true, wallet: true, amountThb: true },
    });

    const byWallet = new Map<string, Decimal>();
    const byJournal = new Map<string, Decimal>();
    let grandTotal = new Decimal(0);

    for (const e of entries) {
      const amt = new Decimal(e.amountThb.toString());
      grandTotal = grandTotal.plus(amt);
      byWallet.set(e.wallet, (byWallet.get(e.wallet) ?? new Decimal(0)).plus(amt));
      byJournal.set(e.journalId, (byJournal.get(e.journalId) ?? new Decimal(0)).plus(amt));
    }

    // 1. Global zero-sum conservation
    expect(grandTotal.toFixed(4)).toBe('0.0000');

    // 2. Every individual journal entry is balanced (Debit = Credit)
    for (const [, jSum] of byJournal.entries()) {
      expect(jSum.toFixed(4)).toBe('0.0000');
    }

    // 3. Cached account balances match ledger bucket sums down to 0.0000 THB
    const ledgerVault = byWallet.get('VAULT') ?? new Decimal(0);
    const ledgerBotFree = byWallet.get('BOT_FREE') ?? new Decimal(0);
    const ledgerBotMargin = byWallet.get('BOT_MARGIN') ?? new Decimal(0);
    const openMarginSum = openPositions.reduce(
      (s, p) => s.plus(p.marginUsedThb.toString()),
      new Decimal(0),
    );

    expect(new Decimal(account.vaultBalanceThb.toString()).toFixed(4)).toBe(
      ledgerVault.toFixed(4),
    );
    expect(new Decimal(account.botBalanceThb.toString()).toFixed(4)).toBe(
      ledgerBotFree.toFixed(4),
    );
    expect(openMarginSum.toFixed(4)).toBe(ledgerBotMargin.toFixed(4));
  }

  it('prevents balance lost-updates under concurrent opens, closes, transfers & preserves SUM(ledger) === 0', async () => {
    // Fire 8 concurrent opens + 2 concurrent VAULT_TO_BOT transfers simultaneously
    const openPromises = Array.from({ length: 8 }, (_, idx) =>
      trading.openBotPosition({
        rule: 'R1_ROUND50',
        side: idx % 2 === 0 ? 'LONG' : 'SHORT',
        entryPrice: '4500.00',
        slDistanceUsd: 15,
        tpDistanceUsd: 30,
        setupTag: `Concurrent-${idx}`,
        entryNote: 'concurrency test',
        timeExitAt: null,
        isSimulated: true,
      }),
    );
    const transferPromises = [
      trading.transferWallet({ direction: 'VAULT_TO_BOT', amountThb: '100.00' }),
      trading.transferWallet({ direction: 'VAULT_TO_BOT', amountThb: '150.00' }),
    ];

    const [openedPositions] = await Promise.all([
      Promise.all(openPromises),
      Promise.all(transferPromises),
    ]);
    expect(openedPositions).toHaveLength(8);
    await assertTrueDoubleEntryConservation();

    // Concurrently close 4 positions (mix of winners and losers) while opening 2 more and depositing
    await Promise.all([
      trading.closePosition(openedPositions[0].id, 'TAKE_PROFIT', '4530.00'),
      trading.closePosition(openedPositions[1].id, 'STOP_LOSS', '4515.00'),
      trading.closePosition(openedPositions[2].id, 'TAKE_PROFIT', '4530.00'),
      trading.closePosition(openedPositions[3].id, 'STOP_LOSS', '4485.00'),
      trading.depositFunds({ amountThb: '200.00', splitHalfToBot: true }),
      trading.openBotPosition({
        rule: 'R3_MORNING',
        side: 'LONG',
        entryPrice: '4505.00',
        slDistanceUsd: 20,
        tpDistanceUsd: 40,
        setupTag: 'Concurrent-Wave2',
        entryNote: 'wave 2',
        timeExitAt: null,
        isSimulated: true,
      }),
    ]);

    await assertTrueDoubleEntryConservation();
  }, 20_000);

  it('prevents double-close double-credit under 5 concurrent closePosition calls', async () => {
    const pos = await trading.openBotPosition({
      rule: 'R1_ROUND50',
      side: 'LONG',
      entryPrice: '4500.00',
      slDistanceUsd: 15,
      tpDistanceUsd: 30,
      setupTag: 'DoubleCloseRace',
      entryNote: 'race test',
      timeExitAt: null,
      isSimulated: true,
    });

    const settled = await Promise.allSettled([
      trading.closePosition(pos.id, 'MANUAL', '4530.00'),
      trading.closePosition(pos.id, 'MANUAL', '4530.00'),
      trading.closePosition(pos.id, 'MANUAL', '4530.00'),
      trading.closePosition(pos.id, 'MANUAL', '4530.00'),
      trading.closePosition(pos.id, 'MANUAL', '4530.00'),
    ]);

    const fulfilled = settled.filter((r) => r.status === 'fulfilled');
    const rejected = settled.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(4);

    await assertTrueDoubleEntryConservation();
  });

  it('evaluates live DB position auto-exit strictly on Bid/Ask (never last trade price)', async () => {
    const pos = await trading.openBotPosition({
      rule: 'R1_ROUND50',
      side: 'LONG',
      entryPrice: '4500.00',
      slDistanceUsd: 10,
      tpDistanceUsd: 20,
      setupTag: 'BidAskLiveDB',
      entryNote: 'bid ask e2e',
      timeExitAt: null,
      isSimulated: true,
    });

    // Last trade price 4488 touches SL (4490), but bestBid 4491 does NOT -> must stay OPEN
    await trading.evaluateOpenPositions({
      ...currentTick,
      price: '4488.00',
      bestBid: '4491.00',
      bestAsk: '4492.00',
    });
    const stillOpen = await prisma.position.findUniqueOrThrow({ where: { id: pos.id } });
    expect(stillOpen.status).toBe('OPEN');

    // Now bestBid 4489.50 crosses SL (4490) -> must close at 4489.50
    await trading.evaluateOpenPositions({
      ...currentTick,
      price: '4495.00',
      bestBid: '4489.50',
      bestAsk: '4490.50',
    });
    const closed = await prisma.position.findUniqueOrThrow({ where: { id: pos.id } });
    expect(closed.status).toBe('CLOSED');
    expect(closed.closeReason).toBe('STOP_LOSS');
    expect(new Decimal(closed.exitPrice!.toString()).toFixed(2)).toBe('4489.50');

    await assertTrueDoubleEntryConservation();
  });

  it('enforces tokenized Lua Redis lock ownership and atomic SET NX once-keys', async () => {
    const posId = `lock-test-${Date.now()}`;
    const tokenA = await redis.acquireCloseLock(posId, 10);
    expect(tokenA).toBeTruthy();

    // Another caller cannot acquire while held
    const tokenContender = await redis.acquireCloseLock(posId, 10);
    expect(tokenContender).toBeNull();

    // Wrong token cannot release the lock
    const wrongRelease = await redis.releaseCloseLock(posId, 'wrong-token-value');
    expect(wrongRelease).toBe(false);

    // Owner token releases cleanly, allowing re-acquisition
    const ownerRelease = await redis.releaseCloseLock(posId, tokenA!);
    expect(ownerRelease).toBe(true);

    const tokenB = await redis.acquireCloseLock(posId, 10);
    expect(tokenB).toBeTruthy();
    await redis.releaseCloseLock(posId, tokenB!);

    // Atomic once-key under 10 concurrent contenders -> exactly 1 winner
    const onceKey = `gt:test:once:${Date.now()}`;
    const results = await Promise.all(
      Array.from({ length: 10 }, () => redis.acquireOnceKey(onceKey, 30)),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    await redis.releaseKey(onceKey);
  });
});
