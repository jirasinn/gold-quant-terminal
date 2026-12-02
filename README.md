# Gold Quant Terminal (`gold-quant-terminal`)

[![CI](https://github.com/jirasinn/gold-quant-terminal/actions/workflows/ci.yml/badge.svg)](https://github.com/jirasinn/gold-quant-terminal/actions/workflows/ci.yml)
![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)
![NestJS](https://img.shields.io/badge/NestJS-11-E0234E?logo=nestjs&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-4169E1?logo=postgresql&logoColor=white)
![Redis](https://img.shields.io/badge/Redis-7-DC382D?logo=redis&logoColor=white)

> **Personal Deterministic Gold (`XAU / PAXG` & Thai 96.5%) Auto-Bot & Paper Forward-Test Engine** — built with NestJS 11, Prisma + PostgreSQL, Redis, Decimal.js, Socket.IO, and TradingView Lightweight Charts.
>
> **ระบบบอทบริหารพอร์ตทองคำส่วนตัวแบบกฎคณิตศาสตร์ตายตัว (Paper Forward-Test)** แยกเงิน 2 กระเป๋า (ตู้เซฟ + พอร์ตบอท) พร้อมระบบลงบัญชีคู่, ล็อกกันปิดไม้ซ้ำด้วย Redis, จำลองต้นทุนสเปรดจริง และแจ้งเตือนผ่าน Webhook

---

## Why This Project Exists

Most retail trading bots fail for two engineering and statistical reasons:
1. **Discretionary / LLM direction guessing behaves like a coin flip** — empirical multi-regime gold studies show deterministic rules with proper volatility sizing and zero-overnight-swap exits outperform ad-hoc signals and avoid spread decay.
2. **Demo trading apps cut corners on FinTech correctness** — using IEEE-754 floating-point math for money, lacking race-condition guards on concurrent tick-vs-manual position closes, ignoring bid/ask spread drag, and failing to separate simulated test trades from live forward-test statistics.

**Gold Quant Terminal** focuses on a single asset (**Gold — `PAXGUSDT` live proxy + live `USD/THB` Thai 96.5% conversion**) and implements production-grade FinTech backend mechanics end-to-end.

---

## Live Screenshots

### 1. Portfolio Overview — Dual-Wallet Ledger (`Safe Vault` + `Bot Wallet`) & Live XAU/PAXG Chart
![Gold Quant Terminal Overview](docs/screenshots/overview.png)

### 2. 60-Day Real Binance H1 Replay — Bot vs Shadow Random Baseline (`R` Curve) & MT5 vs Spot Cost Drag
![Gold Quant Terminal 60-Day Replay](docs/screenshots/replay-60d.png)

---

## System Architecture

```mermaid
flowchart LR
    subgraph MarketData["Live Market Data (Binance Public WS + REST)"]
        WS["Combined WebSocket<br/>miniTicker + bookTicker<br/>(Bid / Ask / Spread)"]
        KL["Cached Klines<br/>H1 (Wilder ATR14) + D1 (SMA200)"]
        FX["Live USD/THB FX<br/>+ Thai 96.5% Gold Calc"]
    end

    subgraph Engine["Deterministic Quant Engine (NestJS)"]
        Bot["BotService<br/>R1 ($50 Breakout) · R3 (Morning)<br/>D1 Macro Regime Filter · Spread Guard"]
        Exec["TradingService<br/>Fixed-Risk Sizing (1R = 1%)<br/>90%-to-TP Breakeven · Time Exit"]
        Ledger["Dual-Wallet Engine (Decimal.js)<br/>Safe Vault + Bot Wallet<br/>+5% Profit Skim · -15% Circuit Breaker"]
    end

    subgraph Infra["Persistence & Concurrency"]
        PG[("PostgreSQL 16 + Prisma<br/>PaperAccount · Position · LedgerEntry")]
        RD[("Redis 7<br/>Atomic Close Lock (SET NX EX)<br/>Daily Bot State Persistence")]
    end

    subgraph Client["4-Page Editorial Dashboard + LINE Alerts"]
        UI["Socket.IO + Lightweight Charts<br/>Overview · Bot & Clock · Stats · Settings"]
        WH["LINE Flex Message Push<br/>(via line-webhook-bot-go or Direct API)"]
    end

    WS --> Bot & Exec
    KL --> Bot
    FX --> Exec
    Bot <--> RD
    Bot --> Exec
    Exec <--> RD
    Exec --> Ledger
    Ledger <--> PG
    Exec --> UI & WH
```

---

## Key FinTech Engineering Highlights

- **Exact Financial Arithmetic (`decimal.js` + `Decimal(18, 8)`):** Every balance, margin lock, fractional ounce quantity, execution cost, R-multiple, and dual-wallet transfer uses arbitrary-precision `Decimal` math — zero floating-point drift.
- **Double-Entry Dual-Wallet Ledger (`VAULT` + `BOT`):**
  - Separates protected savings (**Safe Vault**) from active trading capital (**Bot Wallet**).
  - Portfolio-level **+5% Profit Skimming** runs strictly *after* trade closure (never shrinking in-trade Take Profit) with 3 switchable policies: `HYBRID_50_50` (50% to Vault / 50% compound), `SKIM_100`, or `COMPOUND`.
  - **Max Drawdown Circuit Breaker (`-15%` default):** Automatically adjusts Peak Equity when profits are skimmed to the Vault (so profit-taking never triggers a false drawdown), and halts auto-entries if Bot drawdown reaches the threshold while leaving the Safe Vault untouched.
- **Race-Condition & Restart Safety (`Redis 7`):**
  - `acquireCloseLock(positionId)` uses atomic `SET key 1 EX 15 NX` to prevent double-close races when a live tick SL/TP trigger and a manual close request arrive in the same millisecond.
  - Daily `R1` consumed `$50` levels and `R3` evaluated morning slots persist in Redis (`gt:bot:daily:<utcDayKey>`) with 36h TTL so mid-day server restarts never duplicate entries.
- **Live Bid/Ask Execution & Parallel Cost Drag Modeling:**
  - Streams Binance `paxgusdt@miniTicker` + `paxgusdt@bookTicker` simultaneously (`BUY` enters at `bestAsk` / closes at `bestBid`; `SELL` enters at `bestBid` / closes at `bestAsk`).
  - Scores every closed position under **both** `MT5 Raw ($0.25/oz)` and `Binance Spot (0.10%/side)` side-by-side so the exact fee drag in `R` is always visible.
- **Deterministic Quant Rules & Clean Forward-Test Hygiene:**
  - **R1 ($50 Round-Number Breakout):** Anchors at `07:00 UTC` (`14:00 BKK`) with `ATR(14, Wilder)` on `06:00 UTC` H1 bar; `SL = max(1.5 × ATR, $2.5)`, `TP = 2R`, moves SL to breakeven strictly at **90% to TP**, and force-closes at `6h` or `19:55 UTC` (`02:55 BKK`) for zero overnight swap.
  - **R3 (London Morning Momentum):** Evaluates `(H1 Close - 00:00 UTC Open) / ATR(14, Wilder)` at `07:00` and `09:00 UTC` (`14:00` & `16:00 BKK`), guarded by a **D1 Macro Regime Filter** (`Close > 40d ago` and `Close > SMA200`) that automatically pauses `R3` in `BEAR` regimes; closes by `20:00 UTC` (`03:00 BKK`).
  - **Simulation Isolation (`isSimulated`):** Practice/simulated positions are strictly tagged and filtered out of live forward-test `R-multiple` and `t-stat` calculations.
  - **Shadow Random Baseline & 60-Day H1 Replay:** Every `R1`/`R3` entry automatically spawns a paired 50/50 coin-flip `ShadowTrade` with identical SL/TP and time-exit rules, plotted live side-by-side on a Dual-Line `R` Equity Curve — plus a non-destructive 30/60/90-day Binance H1 historical replay simulator.
  - **LINE Messaging API Flex Cards (Microservice Bridge + Direct Push):** Integrates directly with [`line-webhook-bot-go`](https://github.com/jirasinn/line-webhook-bot-go) (`POST /api/notify` with `X-Notify-Key` auth) so LINE Channel Access Tokens stay isolated in the Go notification service, plus optional Direct LINE Push API and Discord/Generic webhooks across all 5 events (Open, 90% BE, Close + Skim, Circuit Breaker, and 03:05 BKK Daily Summary).

---

## REST API & WebSocket Surface

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/api/market/overview` | Live Gold tick (`price`, `bestBid`, `bestAsk`, `spreadUsd`, `usdThb`, Thai 96.5% Gold) |
| `GET` | `/api/market/chart?interval=15m&limit=160` | OHLCV bars + EMA20 + EMA50 + RSI14 |
| `GET` | `/api/trading/account` | Dual-Wallet state, `+5%` skim progress, drawdown, and enriched open positions |
| `GET` | `/api/trading/bot/status` | 24h Bangkok clock, D1 Macro Regime, live `R1`/`R3` levels, Redis state & decision log |
| `PATCH` | `/api/trading/bot/config` | Toggle bot/rules, skim policy, cost model, risk %, drawdown %, webhook URL |
| `POST` | `/api/trading/bot/simulate-signal` | Fire a tagged `SIM` R1/R3 position using live ATR & Bid/Ask |
| `POST` | `/api/trading/positions/:id/close` | Atomic manual close (Redis-locked, Bid/Ask priced) |
| `POST` | `/api/trading/positions/:id/simulate-outcome` | Fast-forward an open paper trade (`TAKE_PROFIT` / `STOP_LOSS` / `BREAKEVEN_90`) |
| `POST` | `/api/trading/positions/clear-simulated` | Clear closed `SIM` trades without disturbing live forward-test stats |
| `GET` | `/api/trading/journal?mode=live\|all\|sim` | Quant scoreboard (`totalR`, `avgR`, `t-stat`, cost delta), rule/session breakdown & ledger |
| `POST` | `/api/trading/wallet/deposit` | Deposit paper funds (optional 50/50 Vault/Bot split) |
| `POST` | `/api/trading/wallet/transfer` | Transfer between Safe Vault and Bot Wallet with HWM/Peak adjustment |
| `POST` | `/api/trading/settings/test-webhook` | Persist (optional) and send a live HTTPS test alert |
| `POST` | `/api/trading/settings/send-daily-summary` | Send on-demand Daily Portfolio Summary embed |
| `POST` | `/api/trading/replay?days=60` | Run non-destructive 30/60/90-day Binance H1 historical replay |
| `GET` | `/api/health` | Production healthcheck (PostgreSQL, Redis mode, Binance WS status) |
| `WS` | `gold:tick` / `position:closed` / `bot:activity` | Real-time Socket.IO events pushed to the 4-page dashboard |

---

## Quick Start (Local Development)

### Prerequisites
- Node.js 22+
- Docker & Docker Compose

### 1. Start PostgreSQL & Redis
```bash
docker compose up -d
```

### 2. Configure Environment & Install
```bash
cp .env.example .env
npm install
npx prisma generate
npx prisma db push
```

### 3. Run Tests & Start Server
```bash
npm run typecheck
npm test
npm run build
npm run start:prod
```

Open **http://localhost:3005** in your browser (Thai default with 1-click `EN` and `Dark/Light` toggles).

### 24/7 Production VPS Deployment (4-Container Stack + Free HTTPS LINE Webhook)

See **[`DEPLOY.md`](DEPLOY.md)** for the 1-command production stack (`docker-compose.prod.yml`) running `gold-quant-terminal` + `line-webhook-bot-go` + `PostgreSQL 16` + `Redis 7` + free Cloudflare Tunnel HTTPS for 2-way LINE commands (`พอร์ต`, `หยุดบอท`, `เปิดบอท`).

---

## Verification & Quality Gates

All core math and deterministic rules are covered by Jest unit tests ([`src/trading/trading.spec.ts`](src/trading/trading.spec.ts)):
- Exact Decimal P&L & SL/TP triggers (`LONG` / `SHORT`)
- Thai 96.5% Gold fair value & Bangkok session classification
- Wilder's `ATR(14)`, `SMA`, `EMA`, and `RSI(14)`
- `R1` `$50` breakout levels, `R3` morning momentum, and `D1 Macro` (`BULL` / `MIXED` / `BEAR`)
- `90%`-to-TP breakeven trigger & zero-overnight-swap time exits
- `MT5 Raw` vs `Binance Spot` cost drag, `+5%` Profit Skimming (`HYBRID_50_50` / `SKIM_100` / `COMPOUND`), and `t-stat` calculation

---

## Disclaimer

This repository is a **personal paper-trading and forward-testing engineering tool**. It does not execute real-money brokerage orders, does not accept third-party deposits, and is not financial or investment advice.
