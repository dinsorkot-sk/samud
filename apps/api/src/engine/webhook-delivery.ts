import { createHmac } from 'node:crypto';
import { WEBHOOK_CODE, type WebhookEvent } from '@samud/engine';

export type WebhookSenders = ReadonlyMap<string, ReadonlyMap<string, (event: WebhookEvent) => Promise<void>>>;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function loadWebhookSenders(raw: string | undefined, tenants: ReadonlySet<string>): WebhookSenders {
  const result = new Map<string, Map<string, (event: WebhookEvent) => Promise<void>>>();
  if (!raw?.trim()) return result;
  let data: unknown;
  try { data = JSON.parse(raw); } catch { throw new Error('SAMUD_WEBHOOK_DESTINATIONS must be valid JSON'); }
  if (!object(data)) throw new Error('SAMUD_WEBHOOK_DESTINATIONS must map tenants to destination codes');
  for (const [tenant, entries] of Object.entries(data)) {
    if (!tenants.has(tenant) || !object(entries)) throw new Error('Invalid tenant in SAMUD_WEBHOOK_DESTINATIONS');
    const senders = new Map<string, (event: WebhookEvent) => Promise<void>>();
    for (const [code, entry] of Object.entries(entries)) {
      if (!WEBHOOK_CODE.test(code) || !object(entry) || Object.keys(entry).some((key) => key !== 'url' && key !== 'secret')
        || typeof entry.url !== 'string' || typeof entry.secret !== 'string' || entry.secret.length < 32 || entry.secret.length > 256) {
        throw new Error('Each webhook destination needs a code, an HTTPS URL and a 32–256 character signing secret');
      }
      let url: URL;
      try { url = new URL(entry.url); } catch { throw new Error('Invalid webhook destination URL'); }
      if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error('Webhook destinations require HTTPS without credentials or fragments');
      const secret = entry.secret;
      senders.set(code, async (event) => {
        const body = JSON.stringify(event);
        const timestamp = String(Math.floor(Date.now() / 1000));
        const signature = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
        const response = await fetch(url, {
          method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(5000),
          headers: {
            'content-type': 'application/json',
            'idempotency-key': event.eventId,
            'x-samud-timestamp': timestamp,
            'x-samud-signature': signature,
          },
        });
        await response.body?.cancel();
        if (!response.ok) throw new Error('Webhook destination returned an unsuccessful response');
      });
    }
    result.set(tenant, senders);
  }
  return result;
}
