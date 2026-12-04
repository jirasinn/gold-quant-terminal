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

const LINE_HEX_COLORS: Record<WebhookAlertPayload['color'], string> = {
  good: '#2D7A57',
  gold: '#A8760C',
  bad: '#B4442F',
  blue: '#3A5A8C',
};

export const LINE_PUSH_API_URL = 'https://api.line.me/v2/bot/message/push';
export const DEFAULT_LINE_BRIDGE_URL = 'http://127.0.0.1:8081/api/notify';

/**
 * The LINE bridge endpoint comes from server configuration ONLY (LINE_BRIDGE_URL), never from a
 * value stored through the API. The bridge request carries the notify key, so letting a caller
 * choose the URL would let them redirect that key to their own server.
 */
export function resolveLineBridgeUrl(): string {
  return process.env.LINE_BRIDGE_URL?.trim() || DEFAULT_LINE_BRIDGE_URL;
}

/** Notify key for the bridge: server env first, then the value saved from the dashboard. */
export function resolveNotifyApiKey(stored: string | null | undefined): string {
  return process.env.NOTIFY_API_KEY?.trim() || stored?.trim() || '';
}

/**
 * A webhook URL is itself a credential (e.g. a Discord webhook token is in the path), so API
 * responses only ever expose scheme + host.
 */
export function maskWebhookUrl(url: string | null | undefined): string | null {
  if (!url?.trim()) return null;
  try {
    const u = new URL(url.trim());
    return `${u.protocol}//${u.host}/…`;
  } catch {
    return '(invalid URL)';
  }
}

export function isDiscordWebhookUrl(url: string): boolean {
  return /^https:\/\/(ptb\.|canary\.)?(discord|discordapp)\.com\/api\/webhooks\//i.test(
    url.trim(),
  );
}

/**
 * Truncates string safely on Unicode code-point (rune) boundaries for Thai text.
 */
function truncateRunes(input: string, maxChars = 400): string {
  const chars = Array.from(input);
  return chars.length <= maxChars ? input : chars.slice(0, maxChars).join('');
}

/**
 * Builds the JSON contract accepted by line-webhook-bot-go's POST /api/notify.
 */
export function buildLineBridgeBody(
  toUserId: string | null | undefined,
  alert: WebhookAlertPayload,
): Record<string, unknown> {
  return {
    ...(toUserId?.trim() ? { toUserId: toUserId.trim() } : {}),
    event: alert.event,
    title: alert.title,
    description: alert.description,
    color: alert.color,
    fields: (alert.fields ?? []).map((f) => ({ name: f.name, value: f.value })),
  };
}

/**
 * Builds a rich LINE Messaging API Flex Message Push payload for direct POST /v2/bot/message/push.
 */
export function buildLineFlexPushBody(
  toUserId: string,
  alert: WebhookAlertPayload,
): Record<string, unknown> {
  const accent = LINE_HEX_COLORS[alert.color] ?? '#2D7A57';
  const contents: Array<Record<string, unknown>> = [
    {
      type: 'text',
      text: `GOLD QUANT BOT · ${alert.event}`,
      weight: 'bold',
      size: 'xs',
      color: accent,
    },
    {
      type: 'text',
      text: alert.title,
      weight: 'bold',
      size: 'lg',
      color: '#1D1F22',
      wrap: true,
    },
  ];

  if (alert.description) {
    contents.push({
      type: 'text',
      text: alert.description,
      size: 'sm',
      color: '#5D6166',
      wrap: true,
    });
  }

  if (alert.fields && alert.fields.length > 0) {
    contents.push({ type: 'separator', margin: 'md', color: '#DDDCD5' });
    for (const f of alert.fields) {
      contents.push({
        type: 'box',
        layout: 'horizontal',
        spacing: 'sm',
        contents: [
          { type: 'text', text: f.name, size: 'xs', color: '#5D6166', flex: 2, wrap: true },
          {
            type: 'text',
            text: f.value,
            size: 'xs',
            weight: 'bold',
            color: '#1D1F22',
            align: 'end',
            flex: 3,
            wrap: true,
          },
        ],
      });
    }
  }

  const altText = truncateRunes(
    alert.description ? `${alert.title} — ${alert.description}` : alert.title,
    400,
  );

  return {
    to: toUserId.trim(),
    messages: [
      {
        type: 'flex',
        altText,
        contents: {
          type: 'bubble',
          body: {
            type: 'box',
            layout: 'vertical',
            spacing: 'sm',
            contents,
          },
        },
      },
    ],
  };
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
