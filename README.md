# Gold Quant Terminal (`gold-quant-terminal`)

[![CI](https://github.com/jirasinn/gold-quant-terminal/actions/workflows/ci.yml/badge.svg)](https://github.com/jirasinn/gold-quant-terminal/actions/workflows/ci.yml)
![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)
![NestJS](https://img.shields.io/badge/NestJS-11-E0234E?logo=nestjs&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-4169E1?logo=postgresql&logoColor=white)
![Redis](https://img.shields.io/badge/Redis-7-DC382D?logo=redis&logoColor=white)

> **Personal Deterministic Gold (`XAU / PAXG` & Thai 96.5%) Auto-Bot & Paper Forward-Test Engine** — built with NestJS 11, Prisma + PostgreSQL, Redis, Decimal.js, Socket.IO, and TradingView Lightweight Charts.
>
> **ระบบบอทบริหารพอร์ตทองคำส่วนตัวแบบกฎคณิตศาสตร์ตายตัว (Paper Forward-Test)** แยกเงิน 2 กระเป๋า (ตู้เซฟ + พอร์ตบอท) พร้อมระบบลงบัญชีคู่, ล็อกแถวใน PostgreSQL กันปิดไม้ซ้ำ, จำลองต้นทุนสเปรดจริง และแจ้งเตือนผ่าน Webhook
>
> 📖 **คู่มือภาษาไทยฉบับละเอียด (ความรู้เป็น 0 ก็อ่านเข้าใจ + ศัพท์เฉพาะครบ + แผนลองเล่นทุกโฟลว์):** [`docs/COMPLETE-GUIDE-TH.md`](docs/COMPLETE-GUIDE-TH.md)

---

## Why This Project Exists

Most retail trading bots fail for two engineering and statistical reasons:
1. **Discretionary / LLM direction guessing behaves like a coin flip** — empirical multi-regime gold studies show deterministic rules with proper volatility sizing and zero-overnight-swap exits outperform ad-hoc signals and avoid spread decay.
2. **Demo trading apps cut corners on FinTech correctness** — using IEEE-754 floating-point math for money, lacking race-condition guards on concurrent tick-vs-manual position closes, ignoring bid/ask spread drag, and failing to separate simulated test trades from live forward-test statistics.

**Gold Quant Terminal** focuses on a single asset (**Gold — `PAXGUSDT` live proxy + live `USD/THB` Thai 96.5% conversion**) and implements production-minded FinTech backend mechanics end-to-end.

---

## Live Screenshots

### 1. Portfolio Overview — Dual-Wallet Ledger (`Safe Vault` + `Bot Wallet`) & Live XAU/PAXG Chart
![Gold Quant Terminal Overview](docs/screenshots/overview.png)

### 2. Binance H1 Replay — Bot vs Shadow Random Baseline (`R` Curve) & MT5 vs Spot Cost Drag
![Gold Quant Terminal 60-Day Replay](docs/screenshots/replay-60d.png)

> Screenshot taken before the 2026-12-03 replay fill-model change; the numbers in it are from the older engine and are illustrative only. See [`docs/REPLAY.md`](docs/REPLAY.md) for the current fill model and what the replay can and cannot tell you.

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
        PG[("PostgreSQL 16 + Prisma Migrations<br/>SELECT ... FOR UPDATE<br/>True Double-Entry Ledger (SUM = 0)")]
        RD[("Redis 7 (coordination only)<br/>SET NX once-keys<br/>Bot day-state")]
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
    Exec --> Ledger
    Ledger <--> PG
    Exec --> UI & WH
```

---

## Key FinTech Engineering Highlights

- **Exact Financial Arithmetic (`decimal.js` + `Decimal(18, 8)`):** Every balance, margin lock, fractional ounce quantity, execution cost, R-multiple, and dual-wallet transfer uses arbitrary-precision `Decimal` math — zero floating-point drift.
- **True Double-Entry Dual-Wallet Ledger (`VAULT`, `BOT_FREE`, `BOT_MARGIN`, `MARKET_PNL`, `FEES`, `EXTERNAL`):**
  - Every money-moving transaction writes balanced debit/credit legs sharing a `journalId` where $\sum \text{amountThb} \equiv 0.0000$. Enforced twice: in code before the write (`buildBalancedJournalRows`, no silent `max(0, ...)` clamping) and in the database by a deferred constraint trigger that rejects an unbalanced journal at commit. A second trigger makes `ledger_entries` append-only (UPDATE is rejected; an account reset deletes the history).
  - Separates protected savings (**Safe Vault**) from active trading capital (**Bot Wallet**).
  - Portfolio-level **+5% Profit Skimming** runs strictly *after* trade closure (never shrinking in-trade Take Profit) with 3 switchable policies: `HYBRID_50_50` (50% to Vault / 50% compound), `SKIM_100`, or `COMPOUND`.
  - **Max Drawdown Circuit Breaker (`-15%` default):** Automatically adjusts Peak Equity when profits are skimmed to the Vault (so profit-taking never triggers a false drawdown), and halts auto-entries if Bot drawdown reaches the threshold while leaving the Safe Vault untouched.
- **Concurrency, Locking & Restart Safety (`PostgreSQL 16` + `Redis 7`):**
  - Every balance mutation (`openBotPosition`, `closePosition`, `transferWallet`, `depositFunds`, `updateBotConfig`, `resetAccount`) takes a PostgreSQL row lock (`SELECT ... FOR UPDATE` on the account) inside an interactive `$transaction` with explicit `maxWait`/`timeout`, so concurrent writers serialize instead of losing updates under `READ COMMITTED`.
  - Double-close (tick SL/TP racing the manual close button) is prevented by that row lock plus a status re-check inside the transaction: the integration suite fires 5 concurrent closes at one position and exactly 1 settles. Removing `FOR UPDATE` makes that test fail (mutation check), so the lock is what the guarantee rests on.
  - Live-only entry guards (max 2 concurrent R1, no R3 against an open opposite bot position) are checked inside the same locked transaction, so two simultaneous signals cannot both pass.
  - Redis holds coordination state only, never money: one-time claims (`SET NX EX`, e.g. daily-summary dedupe with retry back-off) and the bot's per-day used `R1`/`R3` slots (`gt:bot:daily:<utcDayKey>`) so a mid-day restart does not re-fire a level. The client reconnects on its own; with `STRICT_REDIS_LOCKS=true` one-time claims fail closed while Redis is down.
  - Designed for a **single app instance** (bot timers and in-memory day state); running several replicas would need leader election first.
- **Live Bid/Ask Execution & Parallel Cost Drag Modeling:**
  - Streams Binance `paxgusdt@miniTicker` + `paxgusdt@bookTicker` simultaneously. Entries, manual closes, **and** automated tick-by-tick SL/TP/90%-BE/Time-Exits all evaluate and fill strictly on executable `bestBid` (LONG exit / SHORT entry) and `bestAsk` (LONG entry / SHORT exit) — ignoring last-trade wicks. Without a live order-book quote (`hasBook = false`, e.g. after a WebSocket drop) nothing opens or auto-closes; there is no fallback to the last trade price.
  - Scores every closed position under **both** `MT5 Raw ($0.25/oz)` and `Binance Spot (0.10%/side)` side-by-side so the exact fee drag in `R` is always visible.
- **Security & Production Hardening:**
  - A global `ApiKeyGuard` (constant-time compare, `X-API-Key` or `Authorization: Bearer`) protects every `/api` route except the `/api/health` probe, and the Socket.IO handshake checks the same key. In production (`NODE_ENV=production`) the server refuses to start without an `API_KEY` of at least 16 characters. The static dashboard asks for the key once and keeps it in the browser.
  - The LINE bridge URL is fixed server-side (`LINE_BRIDGE_URL`) and the notify key comes from `NOTIFY_API_KEY`, so an API caller cannot redirect alerts (and the notify key) to another host; stored webhook URLs are returned masked. CORS is an explicit allow-list (`CORS_ORIGIN`); the Docker image runs as non-root `USER node`.
  - Database schema changes apply via versioned SQL migrations (`npx prisma migrate deploy`), and the Go LINE bridge isolates internal `/api/notify` on a dedicated fail-closed port (`:8081`) unreachable from the public Cloudflare Tunnel (`:8080`).
- **Deterministic Quant Rules & Clean Forward-Test Hygiene:**
  - **R1 ($50 Round-Number Breakout):** Anchors at `07:00 UTC` (`14:00 BKK`) with `ATR(14, Wilder)` on `06:00 UTC` H1 bar; `SL = max(1.5 × ATR, $2.5)`, `TP = 2R`, moves SL to breakeven strictly at **90% to TP**, and force-closes at `6h` or `19:55 UTC` (`02:55 BKK`) for zero overnight swap.
  - **R3 (London Morning Momentum):** Evaluates `(H1 Close - 00:00 UTC Open) / ATR(14, Wilder)` at `07:00` and `09:00 UTC` (`14:00` & `16:00 BKK`), guarded by a **D1 Macro Regime Filter** (`Close > 40d ago` and `Close > SMA200`) that automatically pauses `R3` in `BEAR` regimes; closes by `20:00 UTC` (`03:00 BKK`).
  - **Simulation Isolation (`isSimulated`):** Practice (`SIM`) positions never touch money: no margin lock, no P&L credit, no ledger rows, and they are excluded from live `R-multiple`/`t-stat`, live guards and alerts. The "simulate outcome" shortcut only works on `SIM` positions.
  - **Shadow Random Baseline & H1 Replay:** Every `R1`/`R3` entry spawns a paired 50/50 coin-flip `ShadowTrade` with identical SL/TP and time-exit rules. A non-destructive 30/60/90-day Binance H1 replay runs the same rules with an explicit fill model (gap-aware fills, SL-before-TP, post-entry path on R1 entry bars) and a 10,000-sample randomisation test that reports a p-value for the direction choice. Details and limits: [`docs/REPLAY.md`](docs/REPLAY.md).
  - **LINE Messaging API Flex Cards (Microservice Bridge + Direct Push):** Integrates directly with [`line-webhook-bot-go`](https://github.com/jirasinn/line-webhook-bot-go) (`POST http://line-bot:8081/api/notify` with required `X-Notify-Key`) so LINE Channel Access Tokens stay isolated in the Go notification service, plus optional Direct LINE Push API and Discord/Generic webhooks across all 5 events (Open, 90% BE, Close + Skim, Circuit Breaker, and 03:05 BKK Daily Summary).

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
| `POST` | `/api/trading/positions/:id/close` | Atomic manual close (row-locked, Bid/Ask priced; refused without a live order book) |
| `POST` | `/api/trading/positions/:id/simulate-outcome` | Fast-forward an open `SIM` practice trade (`TAKE_PROFIT` / `STOP_LOSS` / `BREAKEVEN_90`) |
| `POST` | `/api/trading/positions/clear-simulated` | Clear closed `SIM` trades without disturbing live forward-test stats |
| `GET` | `/api/trading/journal?mode=live\|all\|sim` | Quant scoreboard (`totalR`, `avgR`, `t-stat`, cost delta), rule/session breakdown & ledger |
| `POST` | `/api/trading/wallet/deposit` | Deposit paper funds (optional 50/50 Vault/Bot split) |
| `POST` | `/api/trading/wallet/transfer` | Transfer between Safe Vault and Bot Wallet with HWM/Peak adjustment |
| `POST` | `/api/trading/settings/test-webhook` | Persist (optional) and send a live HTTPS test alert |
| `POST` | `/api/trading/settings/send-daily-summary` | Send on-demand Daily Portfolio Summary embed |
| `POST` | `/api/trading/replay?days=60` | Run non-destructive 30/60/90-day Binance H1 historical replay |
| `GET` | `/api/health` | Production healthcheck (PostgreSQL, Redis mode, Binance WS status) — the only route without a key |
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
cp .env.example .env   # leave API_KEY empty for local-only use, or set one (the dashboard will ask for it)
npm install
npx prisma generate
npx prisma migrate deploy
```

### 3. Run Unit + Real PostgreSQL/Redis Integration Tests & Start Server
```bash
npm run typecheck
npm test
RUN_INTEGRATION_TESTS=true STRICT_REDIS_LOCKS=true npm test -- --runInBand
npm run build
npm run start:prod
```

Open **http://localhost:3005** in your browser (Thai default with 1-click `EN` and `Dark/Light` toggles).

### 24/7 Production VPS Deployment (4-Container Stack + Free HTTPS LINE Webhook)

See **[`DEPLOY.md`](DEPLOY.md)** for the 1-command production stack (`docker-compose.prod.yml`) running `gold-quant-terminal` + `line-webhook-bot-go` + `PostgreSQL 16` + `Redis 7` + free Cloudflare Tunnel HTTPS for 2-way LINE commands (`พอร์ต`, `หยุดบอท`, `เปิดบอท`).

---

## Verification & Quality Gates

GitHub Actions CI (`.github/workflows/ci.yml`) boots real **`postgres:16-alpine`** and **`redis:7-alpine`** service containers on every push, applies versioned SQL migrations (`prisma migrate deploy`), and runs the Jest unit + integration suites:
- **Unit suite ([`src/trading/trading.spec.ts`](src/trading/trading.spec.ts)):** Exact Decimal P&L & SL/TP, Thai 96.5% Gold calc, Wilder ATR(14)/EMA/SMA/RSI, R1/R3/D1 Macro rules, 90% BE & zero-overnight time exits, MT5 vs Spot cost drag, `+5%` Profit Skimming, replay fill model + randomisation test, True Double-Entry `SUM === 0.0000` enforcement, `ApiKeyGuard` (`401`, production fail-fast), masked webhook URLs, and Bid/Ask auto-exit ignoring last-trade wicks (and doing nothing without an order book).
- **Bot unit suite ([`src/trading/bot.service.spec.ts`](src/trading/bot.service.spec.ts)):** R1 tick engine (bid/ask entry, one fire per level per day, spread/disabled/circuit-breaker/max-2 skips, weekend window) and the daily-summary scheduler (sent only after delivery, 5-minute retry back-off, no crash on errors).
- **PostgreSQL + Redis Integration suite ([`src/trading/trading.integration.spec.ts`](src/trading/trading.integration.spec.ts)):**
  - Fires 8 concurrent opens + 2 concurrent transfers + concurrent closes/deposits against real PostgreSQL 16 and proves `SUM(ALL ledger_entries) === 0.0000`, every `journalId === 0.0000`, `BOT_FREE === botBalanceThb`, `VAULT === vaultBalanceThb`, and `BOT_MARGIN === SUM(open live margin)` with zero lost updates.
  - Fires 5 concurrent `closePosition` calls on one position and proves exactly 1 succeeds and 4 reject (zero double-credit).
  - Proves `SIM` positions never move money, live guards hold under 6 simultaneous entries, the database rejects an unbalanced journal and any `UPDATE` of a ledger row, auto-exits fill strictly on `bestBid`/`bestAsk`, and `SET NX` daily-summary dedupe lets exactly 1 of 10 concurrent contenders through.

---

## Known Limitations & Statistical Caveats

- **PAXG vs Spot XAUUSD Basis:** Live streaming uses Binance `PAXGUSDT` (tokenized gold) as a free, no-auth proxy for spot gold; during crypto liquidity events PAXG can temporarily diverge from institutional XAUUSD spreads and tick microstructure.
- **Fixed `$50` Round-Number Grid Scale:** The `$50` spacing in R1 represents ~2.5% when gold trades at `$2,000` vs ~1.1% at `$4,500`; future work should evaluate percentage-scaled or ATR-scaled round increments across price regimes.
- **Short Replay Sample Power:** A 60-day H1 replay yields roughly 40 trades. On windows ending 2026-12-03 the randomisation-test p-value was about 0.03 (60 days, 41 trades) and 0.06 (82 days, 60 trades): borderline, and the one trade the H1 fill model got wrong against 1-minute data was worth 3R on its own. That is **not** evidence of an edge. Treat the replay as a check on execution mechanics and cost drag — collect **≥ 200–300 live paper forward-test trades** before drawing edge conclusions.
- **H1 Replay Bar Approximation:** H1 candles do not record whether the high or the low came first. The replay uses an explicit, pessimistic-leaning fill model and reports how many trades depended on it (`intrabarAmbiguousEntries`); checked against 1-minute bars it matched 40 of 41 R1 trades on the 60-day window (see [`docs/REPLAY.md`](docs/REPLAY.md)). No funding/swap and no partial fills are modelled.

---

## Disclaimer

This repository is a **personal paper-trading and forward-testing engineering tool**. It does not execute real-money brokerage orders, does not accept third-party deposits, and is not financial or investment advice.
