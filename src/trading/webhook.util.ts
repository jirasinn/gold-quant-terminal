export type WebhookEventKind =
  | 'TEST'
  | 'POSITION_OPENED'
  | 'BREAKEVEN_MOVED'
  | 'POSITION_CLOSED'
  | 'CIRCUIT_BREAKER'
  | 'DAILY_SUMMARY';

export interface WebhookField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface WebhookAlertPayload {
  event: WebhookEventKind;
  title: string;
  description: string;
  color: 'good' | 'gold' | 'bad' | 'blue';
  fields?: WebhookField[];
}

const DISCORD_COLORS: Record<WebhookAlertPayload['color'], number> = {
  good: 0x2d7a57,
  gold: 0xa8760c,
  bad: 0xb4442f,
  blue: 0x3a5a8c,
};

export function isDiscordWebhookUrl(url: string): boolean {
  return /^https:\/\/(ptb\.|canary\.)?(discord|discordapp)\.com\/api\/webhooks\//i.test(
    url.trim(),
  );
}

/**
 * Formats an alert as a rich Discord Embed for Discord URLs,
 * or a clean structured JSON payload for webhook.site / n8n / custom endpoints.
 */
export function buildWebhookBody(url: string, alert: WebhookAlertPayload): Record<string, unknown> {
  const plainSummary = `${alert.title} — ${alert.description}`;

  if (isDiscordWebhookUrl(url)) {
    return {
      username: 'Gold Quant Bot',
      embeds: [
        {
          title: alert.title,
          description: alert.description,
          color: DISCORD_COLORS[alert.color],
          fields: (alert.fields ?? []).map((f) => ({
            name: f.name,
            value: f.value,
            inline: f.inline ?? true,
          })),
          footer: { text: 'Gold Quant Terminal · Personal Paper Forward-Test' },
          timestamp: new Date().toISOString(),
        },
      ],
    };
  }

  return {
    event: alert.event,
    text: plainSummary,
    content: plainSummary,
    title: alert.title,
    description: alert.description,
    fields: alert.fields ?? [],
    timestamp: new Date().toISOString(),
  };
}
