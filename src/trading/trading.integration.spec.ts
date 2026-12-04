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
      hasBook: true,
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
      // SIM positions never lock real margin, so only LIVE positions back the BOT_MARGIN bucket
      where: { accountId: PERSONAL_ACCOUNT_ID, status: 'OPEN', isSimulated: false },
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
        isSimulated: false,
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
        isSimulated: false,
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
      isSimulated: false,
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
      isSimulated: false,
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

  it('keeps SIM (practice) trades completely out of real balances, ledger, skim and circuit breaker', async () => {
    const before = await prisma.paperAccount.findUniqueOrThrow({ where: { id: PERSONAL_ACCOUNT_ID } });
    const ledgerBefore = await prisma.ledgerEntry.count({ where: { accountId: PERSONAL_ACCOUNT_ID } });

    const sim = await trading.openBotPosition({
      rule: 'R1_ROUND50',
      side: 'LONG',
      entryPrice: '4500.00',
      slDistanceUsd: 10,
      tpDistanceUsd: 20,
      setupTag: 'SimIsolation',
      entryNote: 'sim isolation',
      timeExitAt: null,
      isSimulated: true,
    });
    // A forced STOP_LOSS on a SIM position must not touch money or trip the breaker
    await trading.simulatePositionOutcome(sim.id, 'STOP_LOSS');

    const after = await prisma.paperAccount.findUniqueOrThrow({ where: { id: PERSONAL_ACCOUNT_ID } });
    const ledgerAfter = await prisma.ledgerEntry.count({ where: { accountId: PERSONAL_ACCOUNT_ID } });
    const closedSim = await prisma.position.findUniqueOrThrow({ where: { id: sim.id } });

    expect(closedSim.status).toBe('CLOSED');
    expect(Number(closedSim.rMultiple)).toBeLessThan(0);
    expect(after.botBalanceThb.toString()).toBe(before.botBalanceThb.toString());
    expect(after.vaultBalanceThb.toString()).toBe(before.vaultBalanceThb.toString());
    expect(after.botPeakEquityThb.toString()).toBe(before.botPeakEquityThb.toString());
    expect(after.circuitBreakerTripped).toBe(false);
    expect(ledgerAfter).toBe(ledgerBefore);
    await assertTrueDoubleEntryConservation();
  });

  it('refuses to force a simulated outcome on a LIVE position', async () => {
    const live = await trading.openBotPosition({
      rule: 'R3_MORNING',
      side: 'SHORT',
      entryPrice: '4500.00',
      slDistanceUsd: 10,
      tpDistanceUsd: 20,
      setupTag: 'LiveNoForce',
      entryNote: 'live',
      timeExitAt: null,
      isSimulated: false,
    });
    await expect(trading.simulatePositionOutcome(live.id, 'TAKE_PROFIT')).rejects.toThrow(/SIM/);
    const still = await prisma.position.findUniqueOrThrow({ where: { id: live.id } });
    expect(still.status).toBe('OPEN');
  });

  it('releases margin of a legacy SIM position (opened with a MARGIN_LOCK) without crediting its P&L', async () => {
    // Recreate what the previous version did: open a funded LIVE position, then mark it SIM
    const pos = await trading.openBotPosition({
      rule: 'R1_ROUND50',
      side: 'LONG',
      entryPrice: '4500.00',
      slDistanceUsd: 10,
      tpDistanceUsd: 20,
      setupTag: 'LegacySim',
      entryNote: 'legacy',
      timeExitAt: null,
      isSimulated: false,
    });
    await prisma.position.update({ where: { id: pos.id }, data: { isSimulated: true } });

    await trading.closePosition(pos.id, 'TAKE_PROFIT', '4520.00');
    const after = await prisma.paperAccount.findUniqueOrThrow({ where: { id: PERSONAL_ACCOUNT_ID } });
    // Margin came back, the +2R simulated profit did not
    expect(new Decimal(after.botBalanceThb.toString()).toFixed(4)).toBe('1000.0000');
    await assertTrueDoubleEntryConservation();
  });

  it('enforces the live max-concurrent and no-opposite-side guards atomically inside the transaction', async () => {
    const open = (side: 'LONG' | 'SHORT') =>
      trading.openBotPosition({
        rule: 'R1_ROUND50',
        side,
        entryPrice: '4500.00',
        slDistanceUsd: 10,
        tpDistanceUsd: 20,
        setupTag: 'GuardRace',
        entryNote: 'guard race',
        timeExitAt: null,
        isSimulated: false,
        liveGuards: { maxOpenSameRule: 2, forbidOppositeBotSide: true },
      });

    // 6 concurrent LONG attempts: the row lock serialises them, so exactly 2 may succeed
    const settled = await Promise.allSettled(Array.from({ length: 6 }, () => open('LONG')));
    expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(2);

    await trading.resetAccount({ vaultThb: '1000.00', botThb: '1000.00', skimMode: 'HYBRID_50_50' });
    await open('LONG');
    await expect(open('SHORT')).rejects.toThrow(/opposite/);
    await assertTrueDoubleEntryConservation();
  });

  it('rejects an unbalanced journal and any UPDATE at the database level (trigger guards)', async () => {
    const journalId = `bad-journal-${Date.now()}`;
    // A single +5 THB leg with no counter-leg: inserted fine, but the deferred trigger fails COMMIT
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.$executeRaw`
          INSERT INTO ledger_entries (id, journal_id, account_id, wallet, type, amount_thb, memo)
          VALUES (${`bad-${Date.now()}`}, ${journalId}, ${PERSONAL_ACCOUNT_ID}, 'BOT_FREE', 'DEPOSIT', 5, 'unbalanced')`;
      }),
    ).rejects.toThrow(/Unbalanced ledger journal/);
    expect(await prisma.ledgerEntry.count({ where: { journalId } })).toBe(0);

    // Posted entries are immutable
    const anyEntry = await prisma.ledgerEntry.findFirstOrThrow({ where: { accountId: PERSONAL_ACCOUNT_ID } });
    await expect(
      prisma.$executeRaw`UPDATE ledger_entries SET amount_thb = amount_thb + 1 WHERE id = ${anyEntry.id}`,
    ).rejects.toThrow(/append-only/);
    await assertTrueDoubleEntryConservation();
  });

  it('grants an atomic SET NX once-key to exactly one of 10 concurrent contenders', async () => {
    // Atomic once-key under 10 concurrent contenders -> exactly 1 winner
    const onceKey = `gt:test:once:${Date.now()}`;
    const results = await Promise.all(
      Array.from({ length: 10 }, () => redis.acquireOnceKey(onceKey, 30)),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    await redis.releaseKey(onceKey);
  });
});
