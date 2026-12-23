import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { EngineService } from '../src/engine/engine.service';
import { PlatformTenantRegistry } from '../src/engine/platform-tenants';

let app: INestApplication;
let base: URL;
let engine: EngineService;
let registryDir: string;

async function request(method: 'GET' | 'POST', path: string, body?: unknown, token?: string) {
  const response = await fetch(new URL(`/api/${path}`, base), {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const content = await response.text();
  return { status: response.status, body: content ? (JSON.parse(content) as Record<string, unknown>) : {} };
}

beforeAll(async () => {
  registryDir = await mkdtemp(join(tmpdir(), 'samud-platform-test-'));
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
  vi.stubEnv('SAMUD_REGISTRY_DIR', registryDir);
  vi.stubEnv('SAMUD_TENANTS', 'dev');
  vi.stubEnv('SAMUD_MODULES', 'base');
  vi.stubEnv('SAMUD_PORTAL_MODELS', 'res.partner');
  app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  await app.listen(0, '127.0.0.1');
  base = new URL(await app.getUrl());
  engine = app.get(EngineService);
}, 60_000);

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
  await rm(registryDir, { recursive: true, force: true });
});

describe('platform tenant signup & lifecycle', () => {
  const slug = 'acme-corp';
  const adminEmail = 'alice@acme.co';
  const adminPassword = 'super-secret-password-123';
  let signupToken: string;

  it('provisions a new tenant, admin user, and Bearer session on signup', async () => {
    const res = await request('POST', 'platform/signup', {
      tenant: slug,
      name: 'Alice Admin',
      email: adminEmail,
      password: adminPassword,
      plan: 'pro',
      tz: 'Pacific/Kiritimati',
    });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      tokenType: 'Bearer',
      accessToken: expect.any(String),
      expiresAt: expect.any(String),
      tenant: slug,
      plan: 'pro',
    });
    signupToken = res.body.accessToken as string;
    // the company's time zone applies to its users until they pick their own
    const [admin] = (await (await engine.tenant(slug)).env({ uid: 1 }).model('res.users').search([['login', '=', adminEmail]])).ids;
    expect((await engine.env(slug, admin!)).context.tz).toBe('Pacific/Kiritimati');
  }, 30_000);

  it('rejects duplicate tenant slugs and static SAMUD_TENANTS slugs with 409', async () => {
    const dupDynamic = await request('POST', 'platform/signup', {
      tenant: slug,
      name: 'Another Admin',
      email: 'bob@acme.co',
      password: adminPassword,
      plan: 'starter',
    });
    expect(dupDynamic.status).toBe(409);

    const dupStatic = await request('POST', 'platform/signup', {
      tenant: 'dev',
      name: 'Dev Admin',
      email: 'dev@samud.local',
      password: adminPassword,
      plan: 'starter',
    });
    expect(dupStatic.status).toBe(409);
  });

  it('validates signup payload fields', async () => {
    const bad = await request('POST', 'platform/signup', {
      tenant: 'INVALID SLUG!',
      name: '',
      email: 'not-an-email',
      password: 'short',
      plan: 'unknown',
    });
    expect(bad.status).toBe(400);
  });

  it('signs up with an unknown browser time zone and leaves the zone unset', async () => {
    const res = await request('POST', 'platform/signup', {
      tenant: 'zone-test', name: 'Zone', email: 'zone@acme.co', password: adminPassword, tz: 'Not/AZone',
    });
    expect(res.status).toBe(201);
    const [admin] = (await (await engine.tenant('zone-test')).env({ uid: 1 }).model('res.users').search([['login', '=', 'zone@acme.co']])).ids;
    expect((await engine.env('zone-test', admin!)).context.tz).toBeUndefined();
  }, 30_000);

  it('allows immediate auth/me, platform/tenant, and auth/login on the new tenant', async () => {
    const unauth = await request('GET', 'platform/tenant');
    expect(unauth.status).toBe(401);

    const me = await request('GET', 'auth/me', undefined, signupToken);
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({
      name: 'Alice Admin',
      groups: expect.arrayContaining(['base.group_system']),
    });

    const tenantInfo = await request('GET', 'platform/tenant', undefined, signupToken);
    expect(tenantInfo.status).toBe(200);
    expect(tenantInfo.body).toEqual({
      slug,
      name: 'Alice Admin',
      plan: 'pro',
      status: 'active',
      limits: { users: 25, companies: 5 },
      usage: { users: 1, companies: 1 },
      license: expect.objectContaining({ source: 'saas_plan', holder: 'Alice Admin', inGracePeriod: false }),
    });

    const loginRes = await request('POST', 'auth/login', {
      tenant: slug,
      login: adminEmail,
      password: adminPassword,
    });
    expect(loginRes.status).toBe(200);
    expect(loginRes.body).toMatchObject({
      tokenType: 'Bearer',
      accessToken: expect.any(String),
      expiresAt: expect.any(String),
    });

    const loginToken = loginRes.body.accessToken as string;
    const meViaLogin = await request('GET', 'auth/me', undefined, loginToken);
    expect(meViaLogin.status).toBe(200);
  });

  it('serves portal links of a signup tenant (not listed in SAMUD_TENANTS)', async () => {
    const created = await request('POST', 'model/res.partner/create', { values: { name: 'Portal Buyer' } }, signupToken);
    expect(created.status).toBe(200);
    const id = (created.body.ids as number[])[0];
    const link = await request('POST', 'portal/links', { model: 'res.partner', recordId: id, fields: ['name'] }, signupToken);
    expect(link.status).toBe(201);
    const read = await request('POST', 'portal/read', undefined, link.body.token as string);
    expect(read.status).toBe(200);
    expect(JSON.stringify(read.body)).toContain('Portal Buyer');
  });

  it('persists registered tenants across registry reloads', () => {
    const reloaded = new PlatformTenantRegistry(registryDir);
    expect(reloaded.get(slug)).toMatchObject({
      slug,
      name: 'Alice Admin',
      plan: 'pro',
      status: 'active',
    });
  });

  it('blocks suspended tenants with 403 on authenticated and login endpoints', async () => {
    await engine.platformTenants.setStatus(slug, 'suspended');

    const meBlocked = await request('GET', 'auth/me', undefined, signupToken);
    expect(meBlocked.status).toBe(403);
    expect(meBlocked.body).toMatchObject({ error: { type: 'access', message: 'Tenant is suspended' } });

    const tenantBlocked = await request('GET', 'platform/tenant', undefined, signupToken);
    expect(tenantBlocked.status).toBe(403);
    expect(tenantBlocked.body).toMatchObject({ error: { type: 'access', message: 'Tenant is suspended' } });

    const loginBlocked = await request('POST', 'auth/login', {
      tenant: slug,
      login: adminEmail,
      password: adminPassword,
    });
    expect(loginBlocked.status).toBe(403);
    expect(loginBlocked.body).toMatchObject({ error: { type: 'access', message: 'Tenant is suspended' } });

    await engine.platformTenants.setStatus(slug, 'active');
    const meRestored = await request('GET', 'auth/me', undefined, signupToken);
    expect(meRestored.status).toBe(200);
  });
});
