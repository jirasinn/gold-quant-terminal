-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "Side" AS ENUM ('LONG', 'SHORT');

-- CreateEnum
CREATE TYPE "PositionStatus" AS ENUM ('OPEN', 'CLOSED');

-- CreateEnum
CREATE TYPE "CloseReason" AS ENUM ('MANUAL', 'STOP_LOSS', 'TAKE_PROFIT', 'BREAKEVEN_SL', 'TIME_EXIT', 'CIRCUIT_BREAKER');

-- CreateEnum
CREATE TYPE "MarketSession" AS ENUM ('ASIA', 'LONDON', 'NEW_YORK');

-- CreateEnum
CREATE TYPE "SkimMode" AS ENUM ('HYBRID_50_50', 'SKIM_100', 'COMPOUND');

-- CreateEnum
CREATE TYPE "CostModel" AS ENUM ('MT5_RAW', 'BINANCE_SPOT');

-- CreateEnum
CREATE TYPE "NotifyChannel" AS ENUM ('LINE_BRIDGE', 'LINE_DIRECT', 'WEBHOOK');

-- CreateEnum
CREATE TYPE "StrategyRule" AS ENUM ('MANUAL', 'R1_ROUND50', 'R3_MORNING');

-- CreateEnum
CREATE TYPE "WalletBucket" AS ENUM ('VAULT', 'BOT_FREE', 'BOT_MARGIN', 'MARKET_PNL', 'FEES', 'EXTERNAL');

-- CreateEnum
CREATE TYPE "LedgerEntryType" AS ENUM ('DEPOSIT', 'VAULT_TO_BOT', 'BOT_TO_VAULT', 'PROFIT_SKIM', 'MARGIN_LOCK', 'MARGIN_RELEASE', 'REALIZED_PNL', 'EXECUTION_FEE', 'RESET');

-- CreateTable
CREATE TABLE "paper_accounts" (
    "id" TEXT NOT NULL DEFAULT 'personal',
    "vault_balance_thb" DECIMAL(18,4) NOT NULL DEFAULT 1000,
    "bot_balance_thb" DECIMAL(18,4) NOT NULL DEFAULT 1000,
    "initial_vault_thb" DECIMAL(18,4) NOT NULL DEFAULT 1000,
    "initial_bot_thb" DECIMAL(18,4) NOT NULL DEFAULT 1000,
    "bot_high_water_mark_thb" DECIMAL(18,4) NOT NULL DEFAULT 1000,
    "bot_peak_equity_thb" DECIMAL(18,4) NOT NULL DEFAULT 1000,
    "skim_trigger_pct" DECIMAL(8,2) NOT NULL DEFAULT 5,
    "skim_mode" "SkimMode" NOT NULL DEFAULT 'HYBRID_50_50',
    "risk_per_trade_pct" DECIMAL(8,2) NOT NULL DEFAULT 1,
    "max_drawdown_pct" DECIMAL(8,2) NOT NULL DEFAULT 15,
    "cost_model" "CostModel" NOT NULL DEFAULT 'MT5_RAW',
    "bot_enabled" BOOLEAN NOT NULL DEFAULT true,
    "r1_enabled" BOOLEAN NOT NULL DEFAULT true,
    "r3_enabled" BOOLEAN NOT NULL DEFAULT true,
    "r3_macro_guard" BOOLEAN NOT NULL DEFAULT true,
    "circuit_breaker_tripped" BOOLEAN NOT NULL DEFAULT false,
    "circuit_breaker_reason" TEXT,
    "notify_channel" "NotifyChannel" NOT NULL DEFAULT 'LINE_BRIDGE',
    "notify_webhook_url" TEXT,
    "line_user_id" TEXT,
    "line_channel_token" TEXT,
    "notify_api_key" TEXT,
    "notify_on_open" BOOLEAN NOT NULL DEFAULT true,
    "notify_on_breakeven" BOOLEAN NOT NULL DEFAULT true,
    "notify_on_close" BOOLEAN NOT NULL DEFAULT true,
    "notify_on_circuit_breaker" BOOLEAN NOT NULL DEFAULT true,
    "notify_daily_summary" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "paper_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "positions" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL DEFAULT 'personal',
    "symbol" TEXT NOT NULL DEFAULT 'PAXGUSDT',
    "rule" "StrategyRule" NOT NULL DEFAULT 'MANUAL',
    "is_simulated" BOOLEAN NOT NULL DEFAULT false,
    "side" "Side" NOT NULL,
    "status" "PositionStatus" NOT NULL DEFAULT 'OPEN',
    "entry_price" DECIMAL(18,8) NOT NULL,
    "quantity" DECIMAL(18,8) NOT NULL,
    "margin_used_thb" DECIMAL(18,4) NOT NULL,
    "initial_risk_usd" DECIMAL(18,6) NOT NULL,
    "initial_risk_thb" DECIMAL(18,4) NOT NULL,
    "fx_rate_at_entry" DECIMAL(10,4) NOT NULL,
    "initial_stop_loss" DECIMAL(18,8),
    "stop_loss" DECIMAL(18,8),
    "take_profit" DECIMAL(18,8),
    "breakeven_moved" BOOLEAN NOT NULL DEFAULT false,
    "time_exit_at" TIMESTAMP(3),
    "exit_price" DECIMAL(18,8),
    "cost_usd" DECIMAL(18,6),
    "cost_thb" DECIMAL(18,4),
    "realized_pnl_thb" DECIMAL(18,4),
    "realized_pnl_usd" DECIMAL(18,6),
    "r_multiple" DECIMAL(10,4),
    "alt_mt5_r_multiple" DECIMAL(10,4),
    "alt_spot_r_multiple" DECIMAL(10,4),
    "cost_model_at_close" "CostModel",
    "close_reason" "CloseReason",
    "session" "MarketSession" NOT NULL,
    "setup_tag" TEXT NOT NULL DEFAULT 'R1 · $50 Breakout',
    "entry_note" TEXT,
    "review_note" TEXT,
    "opened_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closed_at" TIMESTAMP(3),

    CONSTRAINT "positions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ledger_entries" (
    "id" TEXT NOT NULL,
    "journal_id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL DEFAULT 'personal',
    "position_id" TEXT,
    "wallet" "WalletBucket" NOT NULL DEFAULT 'BOT_FREE',
    "type" "LedgerEntryType" NOT NULL,
    "amount_thb" DECIMAL(18,4) NOT NULL,
    "balance_after" DECIMAL(18,4),
    "memo" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ledger_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shadow_trades" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL DEFAULT 'personal',
    "source_position_id" TEXT NOT NULL,
    "symbol" TEXT NOT NULL DEFAULT 'PAXGUSDT',
    "rule" "StrategyRule" NOT NULL,
    "is_simulated" BOOLEAN NOT NULL DEFAULT false,
    "side" "Side" NOT NULL,
    "status" "PositionStatus" NOT NULL DEFAULT 'OPEN',
    "entry_price" DECIMAL(18,8) NOT NULL,
    "sl_distance_usd" DECIMAL(18,6) NOT NULL,
    "stop_loss" DECIMAL(18,8) NOT NULL,
    "take_profit" DECIMAL(18,8) NOT NULL,
    "breakeven_moved" BOOLEAN NOT NULL DEFAULT false,
    "time_exit_at" TIMESTAMP(3),
    "exit_price" DECIMAL(18,8),
    "r_multiple" DECIMAL(10,4),
    "close_reason" "CloseReason",
    "opened_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closed_at" TIMESTAMP(3),

    CONSTRAINT "shadow_trades_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "positions_status_symbol_idx" ON "positions"("status", "symbol");

-- CreateIndex
CREATE INDEX "positions_account_id_closed_at_idx" ON "positions"("account_id", "closed_at" DESC);

-- CreateIndex
CREATE INDEX "ledger_entries_account_id_created_at_idx" ON "ledger_entries"("account_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "ledger_entries_journal_id_idx" ON "ledger_entries"("journal_id");

-- CreateIndex
CREATE UNIQUE INDEX "shadow_trades_source_position_id_key" ON "shadow_trades"("source_position_id");

-- CreateIndex
CREATE INDEX "shadow_trades_status_symbol_idx" ON "shadow_trades"("status", "symbol");

-- CreateIndex
CREATE INDEX "shadow_trades_account_id_closed_at_idx" ON "shadow_trades"("account_id", "closed_at" DESC);

-- AddForeignKey
ALTER TABLE "positions" ADD CONSTRAINT "positions_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "paper_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "paper_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shadow_trades" ADD CONSTRAINT "shadow_trades_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "paper_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

