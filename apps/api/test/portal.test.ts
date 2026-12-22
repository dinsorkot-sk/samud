import 'reflect-metadata';
import { createHash, randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { MailThreadService } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/engine/auth.service';
import { EngineService } from '../src/engine/engine.service';

const adminPassword = 'portal-test-admin-password';
let app: INestApplication;
let base: URL;
let engine: EngineService;
let adminToken: string;
let partnerId: number;

async function post(path: string, body?: unknown, token?: string) {
  const response = await fetch(new URL(`/api/${path}`, base), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) as Record<string, unknown> : {} };
}

async function session() {
  const response = await post('auth/login', { tenant: 'alpha', login: 'admin', password: adminPassword });
  expect(response.status).toBe(200);
  return response.body.accessToken as string;
}

async function share(overrides: Record<string, unknown> = {}) {
  return post('portal/links', {
    model: 'res.partner', recordId: partnerId, fields: ['name', 'email'], ...overrides,
  }, adminToken);
}

function publicRead(token: string) {
  return post('portal/read', undefined, token);
}

beforeAll(async () => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
  vi.stubEnv('SAMUD_TENANTS', 'alpha,beta');
  vi.stubEnv('SAMUD_MODULES', 'base,mail');
  vi.stubEnv('SAMUD_PORTAL_MODELS', 'res.partner');
  app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  await app.listen(0, '127.0.0.1');
  base = new URL(await app.getUrl());
  engine = app.get(EngineService);
  const auth = app.get(AuthService);
  const alpha = (await engine.tenant('alpha')).env({ uid: 1 });
  [partnerId] = (await alpha.model('res.partner').create({
    name: 'Portal Contact', email: 'portal@example.test',
  })).ids;
  await auth.provisionPassword('alpha', 'admin', adminPassword);
  adminToken = await session();
}, 60_000);

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
});

describe('single-record portal links', () => {
  it('issues a bounded field projection and reads it without exposing internal fields', async () => {
    const issued = await share();
    expect(issued.status).toBe(201);
    expect(issued.body).toMatchObject({ id: expect.any(Number), expiresAt: expect.any(String) });
    const token = issued.body.token as string;
    expect(token).toMatch(/^nxp1\.alpha\.[A-Za-z0-9_-]{43}$/);

    const result = await publicRead(token);
    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      model: 'res.partner', id: partnerId,
      values: { name: 'Portal Contact', email: 'portal@example.test' }, messages: [],
    });
    expect((await post('model/res.partner/read', { ids: [partnerId], fields: ['name'] }, token)).status).toBe(401);
  });

  it('requires an enabled model and only explicitly shareable fields', async () => {
    expect((await share({ model: 'res.users' })).status).toBe(403);
    expect((await share({ fields: ['name', 'company_id'] })).status).toBe(422);
    expect((await share({ fields: ['password'] })).status).toBe(422);
  });

  it('requires a Settings login session to issue a link', async () => {
    const body = { model: 'res.partner', recordId: partnerId, fields: ['name'] };
    expect((await post('portal/links', body)).status).toBe(401);
    const root = (await engine.tenant('alpha')).env({ uid: 1 });
    const [companyId] = (await root.model('res.company').search([])).ids;
    const [groupId] = (await root.model('res.groups').search([['code', '=', 'base.group_user']])).ids;
    const login = 'internal-portal-test';
    await root.model('res.users').create({
      name: login, login, company_id: companyId, group_ids: [{ op: 'set', ids: [groupId!] }],
    });
    await app.get(AuthService).provisionPassword('alpha', login, adminPassword);
    const auth = await post('auth/login', { tenant: 'alpha', login, password: adminPassword });
    expect(auth.status).toBe(200);
    expect((await post('portal/links', body, auth.body.accessToken as string)).status).toBe(403);
  });

  it('exposes only public comments when explicitly requested', async () => {
    const root = (await engine.tenant('alpha')).env({ uid: 1 });
    const thread = new MailThreadService(root);
    await thread.post('res.partner', partnerId, { body: '<p>Shared<img src="https://example.test/pixel"></p>' });
    await thread.post('res.partner', partnerId, { body: '<p>Internal</p>', subtype: 'mail.mt_note' });
    const issued = await share({ includeChatter: true });
    expect(issued.status).toBe(201);
    const result = await publicRead(issued.body.token as string);
    expect(result.status).toBe(200);
    expect(result.body.messages).toEqual([{ id: expect.any(Number), date: expect.any(String), subject: null, body: '<p>Shared</p>' }]);
  });

  it('keeps links isolated by tenant, expiry and revocation', async () => {
    const issued = await share();
    const token = issued.body.token as string;
    const [, , secret] = token.split('.');
    expect((await publicRead(`nxp1.beta.${secret}`)).status).toBe(404);
    expect((await publicRead(token)).status).toBe(200);

    const handle = await engine.tenant('alpha');
    const row = await handle.driver.query<{ token_hash: string }>({
      text: 'SELECT token_hash FROM nx_portal_token WHERE id = $1',
      params: [issued.body.id],
    });
    expect(row).toHaveLength(1);
    await handle.driver.query({
      text: "UPDATE nx_portal_token SET expires_at = now() - INTERVAL '1 second' WHERE id = $1",
      params: [issued.body.id],
    });
    expect((await publicRead(token)).status).toBe(404);
    expect(row[0]?.token_hash).toBe(createHash('sha256').update(secret).digest('hex'));

    const fresh = await share();
    expect((await post('portal/links/revoke', { id: fresh.body.id }, adminToken)).status).toBe(200);
    expect((await publicRead(fresh.body.token as string)).status).toBe(404);
  }, 30_000);

  it('enforces writableFields and actionKey validation at issue time and on portal/act', async () => {
    const readOnly = await share();
    expect(readOnly.status).toBe(201);
    expect((await post('portal/act', { values: { email: 'x@example.test' } }, readOnly.body.token as string)).status).toBe(404);
    expect((await post('portal/act', { values: { email: 'x@example.test' } }, 'nxp1.alpha.not-a-valid-token')).status).toBe(404);
    expect((await post('portal/act', { values: { email: 'x@example.test' } })).status).toBe(404);

    // Reject relational/non-portable writableFields and mismatched actionKey at issue time
    expect((await share({ writableFields: ['company_id'] })).status).toBe(422);
    expect((await share({ actionKey: 'nonexistent.action' })).status).toBe(422);

    const writable = await share({ writableFields: ['email'] });
    expect(writable.status).toBe(201);
    const token = writable.body.token as string;
    expect((await post('portal/act', { values: { name: 'Hacked' } }, token)).status).toBe(401);

    const ok = await post('portal/act', { values: { email: 'updated@example.test' } }, token);
    expect(ok.status).toBe(200);
    expect((ok.body.values as Record<string, unknown>).email).toBe('updated@example.test');

    // Single-use: reusing the token for act or read must return 404
    const reuse = await post('portal/act', { values: { email: 'again@example.test' } }, token);
    expect(reuse.status).toBe(404);
    expect((await publicRead(token)).status).toBe(404);
  });

  it('returns 404 on deleted record and never leaks internal errors on portal/act', async () => {
    const root = (await engine.tenant('alpha')).env({ uid: 1 });
    const [tempPartnerId] = (await root.model('res.partner').create({
      name: 'Temp Portal Contact', email: 'temp@example.test',
    })).ids;
    const issued = await share({ recordId: tempPartnerId, writableFields: ['email'] });
    expect(issued.status).toBe(201);
    const token = issued.body.token as string;

    await root.model('res.partner').browse(tempPartnerId!).unlink();
    const deletedAct = await post('portal/act', { values: { email: 'gone@example.test' } }, token);
    expect(deletedAct.status).toBe(404);
    expect(JSON.stringify(deletedAct.body)).not.toContain('res.partner');

    // Internal/script errors during portal/act must not leak internal messages
    await root.model('ir.actions.server').create({
      key: 'test.portal_boom',
      name: 'Portal Boom',
      model_name: 'res.partner',
      type: 'script',
      code: "throw new Error('SECRET_INTERNAL_SQL_LEAK');",
    });
    const boomLink = await share({ actionKey: 'test.portal_boom' });
    expect(boomLink.status).toBe(201);
    const boomToken = boomLink.body.token as string;
    const boomAct = await post('portal/act', {}, boomToken);
    expect(boomAct.status).toBe(500);
    expect(JSON.stringify(boomAct.body)).not.toContain('SECRET_INTERNAL_SQL_LEAK');

    // Rolled-back act must not consume the token
    expect((await publicRead(boomToken)).status).toBe(200);
  });

  it('migrates an existing old-schema nx_portal_token table on read and issue', async () => {
    const beta = await engine.tenant('beta');
    const betaEnv = beta.env({ uid: 1 });
    await app.get(AuthService).provisionPassword('beta', 'admin', adminPassword);
    const [betaAdminId] = (await betaEnv.model('res.users').search([['login', '=', 'admin']], { limit: 1 })).ids;
    expect(betaAdminId).toBeGreaterThan(1);
    const [betaPartnerId] = (await betaEnv.model('res.partner').create({ name: 'Beta Contact', email: 'beta@example.test' })).ids;
    const [row] = await betaEnv.model('res.partner').browse(betaPartnerId).read(['create_date']);
    const createdAt = (row?.create_date as Date).toISOString();

    await beta.driver.query({ text: 'DROP TABLE IF EXISTS nx_portal_token', params: [] });
    await beta.driver.query({
      text: `CREATE TABLE nx_portal_token (
        id SERIAL PRIMARY KEY,
        token_hash CHAR(64) NOT NULL UNIQUE,
        model TEXT NOT NULL,
        record_id INTEGER NOT NULL CHECK (record_id > 0),
        issuer_uid INTEGER NOT NULL CHECK (issuer_uid > 0),
        record_created_at TEXT NOT NULL,
        fields JSONB NOT NULL,
        include_chatter BOOLEAN NOT NULL DEFAULT FALSE,
        expires_at TIMESTAMPTZ NOT NULL,
        revoked_at TIMESTAMPTZ
      )`,
      params: [],
    });
    const legacySecret = randomBytes(32).toString('base64url');
    const legacyHash = createHash('sha256').update(legacySecret).digest('hex');
    await beta.driver.query({
      text: `INSERT INTO nx_portal_token (token_hash, model, record_id, issuer_uid, record_created_at, fields, include_chatter, expires_at)
        VALUES ($1, 'res.partner', $2, $3, $4, '["name","email"]'::jsonb, false, now() + interval '1 day')`,
      params: [legacyHash, betaPartnerId, betaAdminId, createdAt],
    });

    const readOld = await publicRead(`nxp1.beta.${legacySecret}`);
    expect(readOld.status).toBe(200);
    expect((readOld.body.values as Record<string, unknown>).name).toBe('Beta Contact');

    const betaLogin = await post('auth/login', { tenant: 'beta', login: 'admin', password: adminPassword });
    expect(betaLogin.status).toBe(200);
    const issuedBeta = await post('portal/links', {
      model: 'res.partner', recordId: betaPartnerId, fields: ['name', 'email'], writableFields: ['email'],
    }, betaLogin.body.accessToken as string);
    expect(issuedBeta.status).toBe(201);
  }, 30_000);

  it('invalidates a link when its record is deleted', async () => {
    const issued = await share();
    const token = issued.body.token as string;
    const root = (await engine.tenant('alpha')).env({ uid: 1 });
    await root.model('res.partner').browse(partnerId).unlink();
    expect((await publicRead(token)).status).toBe(404);
  });
});
