import 'reflect-metadata';
import { createHmac, randomUUID } from 'node:crypto';
import { NestFactory } from '@nestjs/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/engine/auth.service';
import { EngineService } from '../src/engine/engine.service';
import { loadWebhookSenders } from '../src/engine/webhook-delivery';

const secret = 'synthetic-webhook-signing-secret-for-tests';
const url = 'https://127.0.0.1/internal/webhook';
const tenants = new Set(['alpha', 'beta']);

afterEach(() => vi.unstubAllGlobals());

describe('outbound webhook requests', () => {
  it('uses only the configured tenant destination and signs exactly the posted bytes', async () => {
    const senders = loadWebhookSenders(JSON.stringify({ alpha: { notice: { url, secret } } }), tenants);
    expect(senders.get('beta')).toBeUndefined();
    const send = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', send);
    const event = { eventId: randomUUID(), model: 'res.partner', action: 'proof.notice', ids: [7] };
    await senders.get('alpha')!.get('notice')!(event);
    const [target, options] = send.mock.calls[0] as unknown as [URL, RequestInit];
    const headers = new Headers(options.headers);
    expect(target.href).toBe(url);
    expect(options).toMatchObject({ redirect: 'error', method: 'POST', body: JSON.stringify(event) });
    expect(headers.get('idempotency-key')).toBe(event.eventId);
    expect(headers.get('x-samud-signature')).toBe(createHmac('sha256', secret)
      .update(`${headers.get('x-samud-timestamp')}.${options.body}`).digest('hex'));
    send.mockResolvedValue(new Response(null, { status: 503 }));
    await expect(senders.get('alpha')!.get('notice')!(event)).rejects.toThrow(/unsuccessful/);
  });

  it('rejects unknown tenants and insecure destination URLs', () => {
    expect(() => loadWebhookSenders(JSON.stringify({ invalid: { notice: { url, secret } } }), tenants)).toThrow(/tenant/);
    expect(() => loadWebhookSenders(JSON.stringify({
      alpha: { notice: { url: 'http://127.0.0.1/path', secret } },
    }), tenants)).toThrow(/HTTPS/);
  });
});

it('requires a bearer credential and handles an incoming action once through HTTP', async () => {
  const tenant = 'webhook-proof';
  const password = 'synthetic-webhook-password-first-run';
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('SAMUD_DB', 'pglite');
  vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
  vi.stubEnv('SAMUD_TENANTS', tenant);
  vi.stubEnv('SAMUD_MODULES', 'base');
  const app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  try {
    await app.listen(0, '127.0.0.1');
    const root = (await app.get(EngineService).tenant(tenant)).env({ uid: 1 });
    const [actor] = (await root.model('res.users').search([['login', '=', 'admin']])).ids;
    const record = await root.model('res.partner').create({ name: 'Before delivery' });
    await root.model('ir.actions.server').create({
      key: 'webhook.rename', model_name: 'res.partner', type: 'update_record', values_json: JSON.stringify({ name: "name + ' received'" }),
    });
    await root.model('ir.webhook.endpoint').create({
      code: 'synthetic_delivery', model: 'res.partner', action: 'webhook.rename', user_id: actor, active: true,
    });
    await app.get(AuthService).provisionPassword(tenant, 'admin', password);
    const base = await app.getUrl();
    const post = (path: string, body: unknown, token?: string) => fetch(new URL('/api/' + path, base), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify(body),
    });
    const payload = { eventId: randomUUID(), ids: record.ids };
    expect((await post('webhooks/synthetic_delivery', payload)).status).toBe(401);
    const login = await post('auth/login', { tenant, login: 'admin', password });
    expect(login.status).toBe(200);
    const { accessToken } = await login.json() as { accessToken: string };
    const first = await post('webhooks/synthetic_delivery', payload, accessToken);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ duplicate: false });
    const replay = await post('webhooks/synthetic_delivery', payload, accessToken);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ duplicate: true });
    const fresh = (await app.get(EngineService).tenant(tenant)).env({ uid: 1 });
    expect(await fresh.model('res.partner').browse([...record.ids]).read(['name']))
      .toEqual([{ id: record.ids[0], name: 'Before delivery received' }]);
  } finally {
    await app.close();
    vi.unstubAllEnvs();
  }
}, 60_000);
