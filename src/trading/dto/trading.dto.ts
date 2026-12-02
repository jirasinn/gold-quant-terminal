import { CostModel, Side, SkimMode, StrategyRule } from '@prisma/client';
import {
  IsBoolean,
  IsEnum,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  IsUrl,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class OpenPositionDto {
  @IsEnum(Side)
  side: Side;

  /**
   * Risk per trade in THB (optional — defaults to account's riskPerTradePct of Bot Wallet).
   */
  @IsOptional()
  @IsString()
  @Matches(/^\d+(\.\d{1,2})?$/, { message: 'riskThb must be a valid positive THB amount' })
  riskThb?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d+(\.\d{1,4})?$/, { message: 'stopLoss must be a valid positive decimal' })
  stopLoss?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d+(\.\d{1,4})?$/, { message: 'takeProfit must be a valid positive decimal' })
  takeProfit?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  setupTag?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  entryNote?: string;
}

export class UpdateBotConfigDto {
  @IsOptional()
  @IsBoolean()
  botEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  r1Enabled?: boolean;

  @IsOptional()
  @IsBoolean()
  r3Enabled?: boolean;

  @IsOptional()
  @IsBoolean()
  r3MacroGuard?: boolean;

  @IsOptional()
  @IsEnum(SkimMode)
  skimMode?: SkimMode;

  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(50)
  skimTriggerPct?: number;

  @IsOptional()
  @IsNumber()
  @Min(0.25)
  @Max(5)
  riskPerTradePct?: number;

  @IsOptional()
  @IsNumber()
  @Min(3)
  @Max(50)
  maxDrawdownPct?: number;

  @IsOptional()
  @IsEnum(CostModel)
  costModel?: CostModel;

  @IsOptional()
  @IsUrl({ protocols: ['https'], require_protocol: true })
  notifyWebhookUrl?: string | null;

  @IsOptional()
  @IsBoolean()
  notifyOnOpen?: boolean;

  @IsOptional()
  @IsBoolean()
  notifyOnBreakeven?: boolean;

  @IsOptional()
  @IsBoolean()
  notifyOnClose?: boolean;

  @IsOptional()
  @IsBoolean()
  notifyOnCircuitBreaker?: boolean;

  @IsOptional()
  @IsBoolean()
  notifyDailySummary?: boolean;
}

export class TransferWalletDto {
  @IsIn(['VAULT_TO_BOT', 'BOT_TO_VAULT'])
  direction: 'VAULT_TO_BOT' | 'BOT_TO_VAULT';

  @IsString()
  @Matches(/^\d+(\.\d{1,2})?$/, { message: 'amountThb must be a positive amount' })
  amountThb: string;
}

export class DepositVaultDto {
  @IsString()
  @Matches(/^\d+(\.\d{1,2})?$/, { message: 'amountThb must be a positive amount' })
  amountThb: string;

  @IsOptional()
  @IsBoolean()
  splitHalfToBot?: boolean;
}

export class SimulateSignalDto {
  @IsIn([StrategyRule.R1_ROUND50, StrategyRule.R3_MORNING])
  rule: 'R1_ROUND50' | 'R3_MORNING';

  @IsOptional()
  @IsEnum(Side)
  side?: Side;
}

export class SimulateOutcomeDto {
  @IsIn(['TAKE_PROFIT', 'STOP_LOSS', 'BREAKEVEN_90'])
  outcome: 'TAKE_PROFIT' | 'STOP_LOSS' | 'BREAKEVEN_90';
}

export class UpdateReviewDto {
  @IsString()
  @MaxLength(500)
  reviewNote: string;
}

export class ResetAccountDto {
  @IsString()
  @Matches(/^\d+(\.\d{1,2})?$/)
  vaultThb: string;

  @IsString()
  @Matches(/^\d+(\.\d{1,2})?$/)
  botThb: string;

  @IsOptional()
  @IsEnum(SkimMode)
  skimMode?: SkimMode;
}

export class TestWebhookDto {
  @IsOptional()
  @IsUrl({ protocols: ['https'], require_protocol: true })
  notifyWebhookUrl?: string;
}
