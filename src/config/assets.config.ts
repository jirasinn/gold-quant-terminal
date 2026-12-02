import { MarketSession } from '@prisma/client';
import Decimal from 'decimal.js';

export interface AssetConfig {
  symbol: string;
  displaySymbol: string;
  nameTh: string;
  nameEn: string;
  provider: 'binance-ws';
  decimals: number;
  isGold: boolean;
}

/**
 * Pluggable asset registry: v0.1 focuses strictly on Gold (PAXG/XAU).
 * Future assets (e.g. BTCUSDT, QQQ) can be enabled by adding an entry here.
 */
export const ACTIVE_ASSETS: readonly AssetConfig[] = [
  {
    symbol: 'PAXGUSDT',
    displaySymbol: 'XAU / PAXG',
    nameTh: 'ทองคำโลก (Spot Gold Proxy)',
    nameEn: 'Global Gold (XAU / PAXG)',
    provider: 'binance-ws',
    decimals: 2,
    isGold: true,
  },
] as const;

export const PRIMARY_SYMBOL = 'PAXGUSDT';
export const SUPPORTED_INTERVALS = ['1m', '5m', '15m', '1h', '4h'] as const;
export type SupportedInterval = (typeof SUPPORTED_INTERVALS)[number];

export const SETUP_TAGS = [
  'EMA Pullback',
  'London Breakout',
  'NY Reversal',
  'RSI Oversold / Overbought',
  'Support / Resistance',
  'News / Macro',
] as const;

// 1 Baht-weight Thai gold = 15.244g @ 96.5% purity; 1 troy oz = 31.1034768g
const THAI_GOLD_965_FACTOR = new Decimal('15.244').mul('0.965').div('31.1034768');

export function calculateThaiGold965Baht(xauUsdPrice: string, usdThbRate: string): string {
  const xau = new Decimal(xauUsdPrice);
  const fx = new Decimal(usdThbRate);
  if (xau.lte(0) || fx.lte(0)) return '0';
  return xau.mul(fx).mul(THAI_GOLD_965_FACTOR).toFixed(0);
}

/**
 * Classifies active Gold market session based on Bangkok time (UTC+7):
 * - ASIA:     07:00 - 13:59 BKK (lower volatility / consolidation)
 * - LONDON:   14:00 - 19:29 BKK (European open / breakout window)
 * - NEW_YORK: 19:30 - 06:59 BKK (peak gold volatility & US macro overlap)
 */
export function classifyBangkokSession(now = new Date()): MarketSession {
  const utcMinutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  const bkkMinutes = (utcMinutes + 7 * 60) % (24 * 60);

  if (bkkMinutes >= 7 * 60 && bkkMinutes < 14 * 60) {
    return 'ASIA';
  }
  if (bkkMinutes >= 14 * 60 && bkkMinutes < 19 * 60 + 30) {
    return 'LONDON';
  }
  return 'NEW_YORK';
}
