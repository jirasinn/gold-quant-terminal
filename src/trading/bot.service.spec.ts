import { GoldTick } from '../market/market.service';
import { computeR1Levels } from './quant.util';
import { BotService, MAX_CONCURRENT_LIVE_R1 } from './bot.service';

/**
 * BotService unit tests: the R1 tick engine and the daily-summary scheduler, with every
 * collaborator mocked and the clock pinned to a weekday inside the R1 window.
 */

const WED_09_UTC = new Date('2026-12-02T09:00:00.000Z'); // Wednesday, R1 window 07:00–17:59 UTC

function makeTick(overrides: Partial<GoldTick> = {}): GoldTick {
  return {
    symbol: 'PAXGUSDT',
    price: '4500.00',
    bestBid: '4500.00',
    bestAsk: '4500.40',
    spreadUsd: '0.40',
    hasBook: true,
    open24h: '4480.00',
    high24h: '4550.00',
    low24h: '4450.00',
    volume24hQuote: '1000000',
    changePct24h: '0.4',
    usdThb: '34.00',
    thaiGold965Baht: '72000',
    session: 'LONDON',
    updatedAt: WED_09_UTC.toISOString(),
    ...overrides,
  };
}

function makeBot(opts: { account?: Record<string, unknown>; openR1Count?: number } = {}) {
  const account = {
    botEnabled: true,
    r1Enabled: true,
    r3Enabled: true,
    r3MacroGuard: true,
    circuitBreakerTripped: false,
    ...opts.account,
  };
  const trading = {
    ensureAccount: jest.fn().mockResolvedValue(account),
    openBotPosition: jest.fn().mockResolvedValue({ id: 'pos-1' }),
    getTimeExitForRule: jest.fn().mockReturnValue(new Date('2026-12-02T15:00:00.000Z')),
    sendDailySummary: jest.fn(),
  };
  const prisma = {
    position: { count: jest.fn().mockResolvedValue(opts.openR1Count ?? 0), findMany: jest.fn() },
  };
  const store = new Map<string, number>();
  const redis = {
    setJson: jest.fn().mockResolvedValue(undefined),
    getJson: jest.fn().mockResolvedValue(null),
    hasKey: jest.fn(async (k: string) => store.has(k)),
    acquireOnceKey: jest.fn(async (k: string) => {
      if (store.has(k)) return false;
      store.set(k, 1);
      return true;
    }),
    releaseKey: jest.fn(async (k: string) => void store.delete(k)),
    getMode: jest.fn().mockReturnValue('redis'),
  };
  const config = { get: jest.fn().mockReturnValue('false') };
  const market = { getLatest: jest.fn() };

  const bot = new BotService(
    config as never,
    prisma as never,
    redis as never,
    market as never,
    trading as never,
  );

  // Arm a locked (non-preview) R1 plan for today: p0 = 4480, ATR 10 → B = 4500, S = 4450
  const levels = computeR1Levels(4480, 10);
  const internals = bot as unknown as Record<string, unknown>;
  internals.utcDayKey = '2026-12-02';
  internals.r1Anchor = levels;
  internals.r1IsPreview = false;
  internals.r1BuyLevel = levels.buyLevel;
  internals.r1SellLevel = levels.sellLevel;

  return { bot, trading, prisma, redis, store, levels, internals };
}

describe('BotService — R1 tick engine', () => {
  beforeEach(() => {
    jest.useFakeTimers({
      now: WED_09_UTC,
      doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
  });
  afterEach(() => jest.useRealTimers());

  it('opens a LIVE R1 LONG at the ask when the bid reaches the buy level, with the atomic max-2 guard', async () => {
    const { bot, trading, levels, internals } = makeBot();
    expect(levels.buyLevel).toBe(4500);

    await bot.onGoldTick(makeTick({ bestBid: '4500.10', bestAsk: '4500.50' }));

    expect(trading.openBotPosition).toHaveBeenCalledTimes(1);
    const args = trading.openBotPosition.mock.calls[0][0];
    expect(args).toMatchObject({
      rule: 'R1_ROUND50',
      isSimulated: false,
      side: 'LONG',
      entryPrice: '4500.50',
      slDistanceUsd: levels.slDistance,
      tpDistanceUsd: levels.tpDistance,
      liveGuards: { maxOpenSameRule: MAX_CONCURRENT_LIVE_R1 },
    });
    // Level is consumed for the day and the next buy level moves up $50
    expect((internals.r1UsedLevels as Set<number>).has(4500)).toBe(true);
    expect(internals.r1BuyLevel).toBe(4550);
  });

  it('opens a SHORT at the bid when the bid falls to the sell level', async () => {
    const { bot, trading, levels } = makeBot();
    await bot.onGoldTick(makeTick({ bestBid: String(levels.sellLevel - 0.2), bestAsk: String(levels.sellLevel + 0.2) }));
    expect(trading.openBotPosition).toHaveBeenCalledWith(
      expect.objectContaining({ side: 'SHORT', entryPrice: String(levels.sellLevel - 0.2) }),
    );
  });

  it('fires each level only once per day', async () => {
    const { bot, trading, internals } = makeBot();
    await bot.onGoldTick(makeTick({ bestBid: '4500.10', bestAsk: '4500.50' }));
    // Price falls back and re-crosses 4500 — the level is used; next buy level is 4550
    internals.r1BuyLevel = 4500;
    await bot.onGoldTick(makeTick({ bestBid: '4500.20', bestAsk: '4500.60' }));
    expect(trading.openBotPosition).toHaveBeenCalledTimes(1);
  });

  it('does nothing without a real order-book quote (hasBook=false)', async () => {
    const { bot, trading } = makeBot();
    await bot.onGoldTick(makeTick({ bestBid: '4510.00', bestAsk: '4510.00', hasBook: false }));
    expect(trading.openBotPosition).not.toHaveBeenCalled();
  });

  it('does nothing outside the R1 window (weekend)', async () => {
    jest.setSystemTime(new Date('2026-12-05T09:00:00.000Z')); // Saturday
    const { bot, trading } = makeBot();
    await bot.onGoldTick(makeTick({ bestBid: '4510.00', bestAsk: '4510.40' }));
    expect(trading.openBotPosition).not.toHaveBeenCalled();
  });

  it('skips entries when the spread is abnormal, the bot is disabled, or 2 live R1 are open', async () => {
    const wide = makeBot();
    await wide.bot.onGoldTick(makeTick({ bestBid: '4500.10', bestAsk: '4503.10', spreadUsd: '3.00' }));
    expect(wide.trading.openBotPosition).not.toHaveBeenCalled();

    const disabled = makeBot({ account: { botEnabled: false } });
    await disabled.bot.onGoldTick(makeTick({ bestBid: '4500.10', bestAsk: '4500.50' }));
    expect(disabled.trading.openBotPosition).not.toHaveBeenCalled();

    const tripped = makeBot({ account: { circuitBreakerTripped: true } });
    await tripped.bot.onGoldTick(makeTick({ bestBid: '4500.10', bestAsk: '4500.50' }));
    expect(tripped.trading.openBotPosition).not.toHaveBeenCalled();

    const full = makeBot({ openR1Count: MAX_CONCURRENT_LIVE_R1 });
    await full.bot.onGoldTick(makeTick({ bestBid: '4500.10', bestAsk: '4500.50' }));
    expect(full.trading.openBotPosition).not.toHaveBeenCalled();
  });

  it('survives a rejected entry (e.g. the in-transaction guard) without throwing', async () => {
    const { bot, trading } = makeBot();
    trading.openBotPosition.mockRejectedValueOnce(new Error('R1_ROUND50: already 2 live positions open'));
    await expect(bot.onGoldTick(makeTick({ bestBid: '4500.10', bestAsk: '4500.50' }))).resolves.toBeUndefined();
  });
});

describe('BotService — daily summary scheduler', () => {
  const day = '2026-12-02';

  it('marks the day as sent only after a successful delivery', async () => {
    const { bot, trading, store } = makeBot();
    trading.sendDailySummary.mockResolvedValue({ sent: true });
    await bot.maybeSendDailySummary(day);
    expect(trading.sendDailySummary).toHaveBeenCalledTimes(1);
    expect(store.has(`gt:bot:daily-summary:sent:${day}`)).toBe(true);

    // Already sent: never sends twice the same day
    store.delete(`gt:bot:daily-summary:attempt:${day}`);
    await bot.maybeSendDailySummary(day);
    expect(trading.sendDailySummary).toHaveBeenCalledTimes(1);
  });

  it('backs off after a failed delivery and retries once the attempt claim expires', async () => {
    const { bot, trading, store } = makeBot();
    trading.sendDailySummary.mockResolvedValueOnce({ sent: false });
    await bot.maybeSendDailySummary(day);
    expect(store.has(`gt:bot:daily-summary:sent:${day}`)).toBe(false);

    // Next 20-second refresh: still inside the back-off window → no new attempt
    await bot.maybeSendDailySummary(day);
    expect(trading.sendDailySummary).toHaveBeenCalledTimes(1);

    // Back-off elapsed (attempt key TTL expired) → retried and delivered
    store.delete(`gt:bot:daily-summary:attempt:${day}`);
    trading.sendDailySummary.mockResolvedValueOnce({ sent: true });
    await bot.maybeSendDailySummary(day);
    expect(trading.sendDailySummary).toHaveBeenCalledTimes(2);
    expect(store.has(`gt:bot:daily-summary:sent:${day}`)).toBe(true);
  });

  it('does not lose the day when sending throws, and does not crash the scheduler', async () => {
    const { bot, trading, store } = makeBot();
    trading.sendDailySummary.mockRejectedValueOnce(new Error('network down'));
    await expect(bot.maybeSendDailySummary(day)).resolves.toBeUndefined();
    expect(store.has(`gt:bot:daily-summary:sent:${day}`)).toBe(false);
  });

  it('treats a disabled summary as done for the day (no retries)', async () => {
    const { bot, trading, store } = makeBot();
    trading.sendDailySummary.mockResolvedValue({ sent: false, skipped: 'DISABLED' });
    await bot.maybeSendDailySummary(day);
    expect(store.has(`gt:bot:daily-summary:sent:${day}`)).toBe(true);
  });
});
