import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { MarketSession } from '@prisma/client';
import Decimal from 'decimal.js';
import WebSocket from 'ws';
import {
  calculateThaiGold965Baht,
  classifyBangkokSession,
  PRIMARY_SYMBOL,
  SupportedInterval,
} from '../config/assets.config';
import { CandleBar, computeEMA, computeRSI, LinePoint } from './indicators';

export const GOLD_TICK_EVENT = 'gold.tick';

export interface GoldTick {
  symbol: string;
  price: string;
  bestBid: string;
  bestAsk: string;
  spreadUsd: string;
  /**
   * True once a real order-book quote (bookTicker) has arrived on the current connection.
   * Before that, bestBid/bestAsk are only the last trade price, so nothing may be filled on them.
   */
  hasBook: boolean;
  open24h: string;
  high24h: string;
  low24h: string;
  volume24hQuote: string;
  changePct24h: string;
  usdThb: string;
  thaiGold965Baht: string;
  session: MarketSession;
  updatedAt: string;
}

export interface ChartDataPayload {
  symbol: string;
  interval: SupportedInterval;
  bars: CandleBar[];
  ema20: LinePoint[];
  ema50: LinePoint[];
  rsi14: LinePoint[];
  latestRsi: number | null;
}

interface BinanceMiniTicker {
  s: string;
  c: string;
  o: string;
  h: string;
  l: string;
  q: string;
}

interface BinanceBookTicker {
  s: string;
  b: string;
  a: string;
}

interface BinanceCombinedFrame {
  stream?: string;
  data?: BinanceMiniTicker | BinanceBookTicker;
}

@Injectable()
export class MarketService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MarketService.name);
  private ws: WebSocket | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private fxTimer: NodeJS.Timeout | null = null;
  private shuttingDown = false;
  private reconnectAttempt = 0;
  private connected = false;

  private usdThb = '33.90';
  private bestBid: string | null = null;
  private bestAsk: string | null = null;
  private latestTick: GoldTick | null = null;
  private readonly klineCache = new Map<string, { expiresAt: number; payload: ChartDataPayload }>();
  private readonly rawKlineCache = new Map<string, { expiresAt: number; bars: CandleBar[] }>();

  constructor(
    private readonly config: ConfigService,
    private readonly events: EventEmitter2,
  ) {}

  onModuleInit(): void {
    const enabled = this.config.get<string>('MARKET_STREAM_ENABLED', 'true') !== 'false';
    if (!enabled) return;

    void this.refreshUsdThb();
    this.fxTimer = setInterval(() => void this.refreshUsdThb(), 10 * 60 * 1000);
    this.connect();
  }

  onModuleDestroy(): void {
    this.shuttingDown = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.fxTimer) clearInterval(this.fxTimer);
    if (this.ws) {
      this.ws.removeAllListeners();
      this.ws.terminate();
      this.ws = null;
    }
    this.connected = false;
  }

  getLatest(): GoldTick | null {
    return this.latestTick;
  }

  getUsdThb(): string {
    return this.usdThb;
  }

  isConnected(): boolean {
    return this.connected;
  }

  async getChartData(interval: SupportedInterval = '15m', limit = 160): Promise<ChartDataPayload> {
    const safeLimit = Math.min(Math.max(limit, 60), 250);
    const cacheKey = `${PRIMARY_SYMBOL}:${interval}:${safeLimit}`;
    const cached = this.klineCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.payload;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const url = `https://api.binance.com/api/v3/klines?symbol=${PRIMARY_SYMBOL}&interval=${interval}&limit=${safeLimit}`;
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) {
        return cached?.payload ?? { symbol: PRIMARY_SYMBOL, interval, bars: [], ema20: [], ema50: [], rsi14: [], latestRsi: null };
      }

      const raw = (await res.json()) as Array<[number, string, string, string, string, string]>;
      const bars: CandleBar[] = raw.map((k) => ({
        time: Math.floor(k[0] / 1000),
        open: Number(k[1]),
        high: Number(k[2]),
        low: Number(k[3]),
        close: Number(k[4]),
        volume: Number(k[5]),
      }));

      const ema20 = computeEMA(bars, 20);
      const ema50 = computeEMA(bars, 50);
      const rsi14 = computeRSI(bars, 14);
      const latestRsi = rsi14.length > 0 ? rsi14[rsi14.length - 1].value : null;

      const payload: ChartDataPayload = {
        symbol: PRIMARY_SYMBOL,
        interval,
        bars,
        ema20,
        ema50,
        rsi14,
        latestRsi,
      };
      this.klineCache.set(cacheKey, { expiresAt: Date.now() + 12_000, payload });
      return payload;
    } catch {
      return cached?.payload ?? { symbol: PRIMARY_SYMBOL, interval, bars: [], ema20: [], ema50: [], rsi14: [], latestRsi: null };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Fetches raw OHLCV candles for deterministic strategy evaluation (H1 for R1/R3, D1 for Macro).
   */
  async getRawKlines(interval: '1h' | '1d', limit: number): Promise<CandleBar[]> {
    const safeLimit = Math.min(Math.max(limit, 20), 500);
    const cacheKey = `${PRIMARY_SYMBOL}:${interval}:${safeLimit}`;
    const cached = this.rawKlineCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.bars;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7000);
    try {
      const url = `https://api.binance.com/api/v3/klines?symbol=${PRIMARY_SYMBOL}&interval=${interval}&limit=${safeLimit}`;
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) return cached?.bars ?? [];

      const raw = (await res.json()) as Array<[number, string, string, string, string, string]>;
      const bars: CandleBar[] = raw.map((k) => ({
        time: Math.floor(k[0] / 1000),
        open: Number(k[1]),
        high: Number(k[2]),
        low: Number(k[3]),
        close: Number(k[4]),
        volume: Number(k[5]),
      }));

      const ttlMs = interval === '1d' ? 5 * 60_000 : 25_000;
      this.rawKlineCache.set(cacheKey, { expiresAt: Date.now() + ttlMs, bars });
      return bars;
    } catch {
      return cached?.bars ?? [];
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Fetches paginated historical H1 candles (e.g. 60 days ≈ 1,460 bars) from Binance REST API.
   * Cached for 10 minutes to stay polite on public rate limits.
   */
  async getHistoricalH1Bars(days = 60): Promise<CandleBar[]> {
    const safeDays = Math.min(Math.max(days, 14), 90);
    const totalNeeded = safeDays * 24 + 24; // +24 warmup bars for Wilder ATR(14)
    const cacheKey = `${PRIMARY_SYMBOL}:hist1h:${safeDays}`;
    const cached = this.rawKlineCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.bars;
    }

    const fetchChunk = async (limit: number, endTimeMs?: number): Promise<CandleBar[]> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      try {
        const qs = new URLSearchParams({
          symbol: PRIMARY_SYMBOL,
          interval: '1h',
          limit: String(Math.min(limit, 1000)),
        });
        if (endTimeMs) qs.set('endTime', String(endTimeMs));
        const res = await fetch(`https://api.binance.com/api/v3/klines?${qs.toString()}`, {
          signal: controller.signal,
        });
        if (!res.ok) return [];
        const raw = (await res.json()) as Array<[number, string, string, string, string, string]>;
        return raw.map((k) => ({
          time: Math.floor(k[0] / 1000),
          open: Number(k[1]),
          high: Number(k[2]),
          low: Number(k[3]),
          close: Number(k[4]),
          volume: Number(k[5]),
        }));
      } catch {
        return [];
      } finally {
        clearTimeout(timer);
      }
    };

    const recent = await fetchChunk(Math.min(totalNeeded, 1000));
    let combined = recent;
    if (totalNeeded > 1000 && recent.length > 0) {
      const oldestMs = recent[0].time * 1000 - 1;
      const older = await fetchChunk(totalNeeded - recent.length, oldestMs);
      combined = [...older, ...recent];
    }

    // Deduplicate and sort strictly ascending by timestamp
    const byTime = new Map<number, CandleBar>();
    for (const b of combined) byTime.set(b.time, b);
    const sorted = Array.from(byTime.values()).sort((a, b) => a.time - b.time);

    if (sorted.length > 0) {
      this.rawKlineCache.set(cacheKey, { expiresAt: Date.now() + 10 * 60_000, bars: sorted });
    }
    return sorted;
  }

  private async refreshUsdThb(): Promise<void> {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetch('https://open.er-api.com/v6/latest/USD', { signal: controller.signal });
      if (!res.ok) return;
      const data = (await res.json()) as { rates?: { THB?: number } };
      if (data.rates?.THB && data.rates.THB > 10) {
        this.usdThb = data.rates.THB.toFixed(2);
      }
    } catch {
      // Keep fallback FX rate
    } finally {
      clearTimeout(t);
    }
  }

  private connect(): void {
    if (this.shuttingDown) return;
    const sym = PRIMARY_SYMBOL.toLowerCase();
    const url = `wss://stream.binance.com:9443/stream?streams=${sym}@miniTicker/${sym}@bookTicker`;
    this.logger.log(`Connecting Gold combined live feed (${PRIMARY_SYMBOL} miniTicker + bookTicker)`);

    const ws = new WebSocket(url);
    this.ws = ws;

    ws.on('open', () => {
      this.connected = true;
      this.reconnectAttempt = 0;
      this.logger.log('Gold live WebSocket connected');
    });

    ws.on('message', (raw: WebSocket.RawData) => {
      try {
        const frame = JSON.parse(raw.toString()) as BinanceCombinedFrame;
        const stream = frame.stream ?? '';
        const payload = frame.data;
        if (!payload) return;

        if (stream.endsWith('@bookTicker')) {
          const bk = payload as BinanceBookTicker;
          if (bk.b && bk.a) {
            this.bestBid = bk.b;
            this.bestAsk = bk.a;
            if (this.latestTick) {
              const spread = Decimal.max(new Decimal(0), new Decimal(bk.a).minus(bk.b));
              this.latestTick = {
                ...this.latestTick,
                bestBid: bk.b,
                bestAsk: bk.a,
                spreadUsd: spread.toFixed(2),
                hasBook: true,
              };
            }
          }
          return;
        }

        const d = payload as BinanceMiniTicker;
        if (!d?.c) return;
        const open = new Decimal(d.o || '0');
        const close = new Decimal(d.c);
        const pct = open.gt(0) ? close.minus(open).div(open).mul(100).toFixed(2) : '0.00';

        const bid = this.bestBid ?? d.c;
        const ask = this.bestAsk ?? d.c;
        const spread = Decimal.max(new Decimal(0), new Decimal(ask).minus(bid));

        const tick: GoldTick = {
          symbol: PRIMARY_SYMBOL,
          price: d.c,
          bestBid: bid,
          bestAsk: ask,
          spreadUsd: spread.toFixed(2),
          hasBook: this.bestBid !== null && this.bestAsk !== null,
          open24h: d.o,
          high24h: d.h,
          low24h: d.l,
          volume24hQuote: d.q,
          changePct24h: pct,
          usdThb: this.usdThb,
          thaiGold965Baht: calculateThaiGold965Baht(d.c, this.usdThb),
          session: classifyBangkokSession(new Date()),
          updatedAt: new Date().toISOString(),
        };

        this.latestTick = tick;
        this.events.emit(GOLD_TICK_EVENT, tick);
      } catch {
        // Ignore malformed frame
      }
    });

    ws.on('error', (err) => this.logger.warn(`Gold WS error: ${err.message}`));
    ws.on('close', () => {
      this.connected = false;
      // The old quote is stale after a disconnect: require a fresh bookTicker before any fill
      this.bestBid = null;
      this.bestAsk = null;
      if (this.latestTick) this.latestTick = { ...this.latestTick, hasBook: false };
      if (this.shuttingDown) return;
      this.reconnectAttempt += 1;
      const delay = Math.min(30_000, 1_000 * Math.pow(2, Math.min(this.reconnectAttempt, 5)));
      this.reconnectTimer = setTimeout(() => this.connect(), delay);
    });
  }
}
