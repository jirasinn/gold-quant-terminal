import { Body, Controller, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiKeyGuard } from '../common/api-key.guard';
import { BotService } from './bot.service';
import {
  DepositVaultDto,
  OpenPositionDto,
  ResetAccountDto,
  SimulateOutcomeDto,
  SimulateSignalDto,
  TestWebhookDto,
  TransferWalletDto,
  UpdateBotConfigDto,
  UpdateReviewDto,
} from './dto/trading.dto';
import { TradingService } from './trading.service';

@Controller('trading')
export class TradingController {
  constructor(
    private readonly trading: TradingService,
    private readonly bot: BotService,
  ) {}

  @Get('account')
  getAccount() {
    return this.trading.getAccountState();
  }

  @Get('bot/status')
  getBotStatus() {
    return this.bot.getBotStatus();
  }

  @UseGuards(ApiKeyGuard)
  @Patch('bot/config')
  updateBotConfig(@Body() dto: UpdateBotConfigDto) {
    return this.trading.updateBotConfig(dto);
  }

  @UseGuards(ApiKeyGuard)
  @Post('bot/simulate-signal')
  simulateSignal(@Body() dto: SimulateSignalDto) {
    return this.bot.simulateSignal(dto);
  }

  @UseGuards(ApiKeyGuard)
  @Post('wallet/transfer')
  transferWallet(@Body() dto: TransferWalletDto) {
    return this.trading.transferWallet(dto);
  }

  @UseGuards(ApiKeyGuard)
  @Post('wallet/deposit')
  depositFunds(@Body() dto: DepositVaultDto) {
    return this.trading.depositFunds(dto);
  }

  @UseGuards(ApiKeyGuard)
  @Post('positions')
  openPosition(@Body() dto: OpenPositionDto) {
    return this.trading.openPosition(dto);
  }

  @UseGuards(ApiKeyGuard)
  @Post('positions/clear-simulated')
  clearSimulated() {
    return this.trading.clearSimulatedTrades();
  }

  @UseGuards(ApiKeyGuard)
  @Post('positions/:id/close')
  closePosition(@Param('id') id: string) {
    return this.trading.closePosition(id, 'MANUAL');
  }

  @UseGuards(ApiKeyGuard)
  @Post('positions/:id/simulate-outcome')
  simulateOutcome(@Param('id') id: string, @Body() dto: SimulateOutcomeDto) {
    return this.trading.simulatePositionOutcome(id, dto.outcome);
  }

  @UseGuards(ApiKeyGuard)
  @Patch('positions/:id/review')
  updateReview(@Param('id') id: string, @Body() dto: UpdateReviewDto) {
    return this.trading.updateReviewNote(id, dto.reviewNote);
  }

  @Get('journal')
  getJournal(@Query('mode') mode?: string) {
    const safeMode = mode === 'live' || mode === 'sim' ? mode : 'all';
    return this.trading.getJournalAndAnalytics(safeMode);
  }

  @UseGuards(ApiKeyGuard)
  @Post('settings/test-webhook')
  testWebhook(@Body() dto: TestWebhookDto) {
    return this.trading.testWebhook(dto);
  }

  @UseGuards(ApiKeyGuard)
  @Post('settings/send-daily-summary')
  sendDailySummary() {
    return this.trading.sendDailySummary(true);
  }

  @UseGuards(ApiKeyGuard)
  @Post('replay')
  runReplay(@Query('days') days?: string) {
    const num = Number(days);
    const safeDays = Number.isFinite(num) && num >= 14 && num <= 90 ? num : 60;
    return this.bot.runHistoricalReplay(safeDays);
  }

  @UseGuards(ApiKeyGuard)
  @Post('account/reset')
  resetAccount(@Body() dto: ResetAccountDto) {
    return this.trading.resetAccount(dto);
  }
}
