import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/engine/auth.service';
import { EngineService } from '../src/engine/engine.service';

const TENANT = 'metest';
const adminPassword = 'me-admin-password-unique';
const memberPassword = 'me-member-password-unique';
let app: INestApplication;
let base: URL;
let admin: string;
let member: string;
const ids: Record<string, number> = {};

async function login(l: string, password: string): Promise<string> {
  const res = await fetch(new URL('/api/auth/login', base), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: TENANT, login: l, password }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { accessToken: string }).accessToken;
}
async function me(token?: string) {
  const res = await fetch(new URL('/api/auth/me', base), { headers: token ? { authorization: `Bearer ${token}` } : {} });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, body: (text ? JSON.parse(text) : {}) as Record<string, unknown> };
}

beforeAll(async () => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
  vi.stubEnv('SAMUD_TENANTS', TENANT);
  vi.stubEnv('SAMUD_MODULES', 'base');
  app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  await app.listen(0, '127.0.0.1');
  base = new URL(await app.getUrl());
  const su = (await app.get(EngineService).tenant(TENANT)).env({ uid: 1 });
  const [companyId] = (await su.model('res.company').search([], { limit: 1 })).ids;
  const [groupId] = (await su.model('res.groups').search([['code', '=', 'base.group_user']])).ids;
  const [adminId] = (await su.model('res.users').search([['login', '=', 'admin']])).ids;
  ids.admin = adminId!;
  ids.company = companyId!;
  ids.member = (await su.model('res.users').create({
    name: 'Mia Member', login: 'member', company_id: companyId, company_ids: [companyId], group_ids: [groupId],
  })).ids[0]!;
  const auth = app.get(AuthService);
  await auth.provisionPassword(TENANT, 'admin', adminPassword);
  await auth.provisionPassword(TENANT, 'member', memberPassword);
  admin = await login('admin', adminPassword);
  member = await login('member', memberPassword);
}, 60_000);

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
});

describe('GET /api/auth/me', () => {
  it('describes the caller: uid, name, group codes and companies, nothing else', async () => {
    const res = await me(member);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['companyId', 'companyIds', 'companyLang', 'groups', 'homeAction', 'name', 'tenant', 'uid']);
    expect(res.body).toMatchObject({ uid: ids.member, name: 'Mia Member', companyId: ids.company, companyIds: [ids.company], tenant: TENANT });
    expect(res.body.groups).toEqual(['base.group_user']);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('lists the implied groups of an administrator', async () => {
    const res = await me(admin);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ uid: ids.admin, name: 'Administrator' });
    expect(res.body.groups).toEqual(expect.arrayContaining(['base.group_system', 'base.group_user']));
    expect(res.body.groups).toEqual([...(res.body.groups as string[])].sort());
  });

  it('never carries a password hash, key, token or secret', async () => {
    for (const token of [member, admin]) {
      const res = await me(token);
      expect(res.text.toLowerCase()).not.toMatch(/hash|password|secret|token|nx1\./);
      expect(res.text).not.toContain(memberPassword);
      expect(res.text).not.toContain(adminPassword);
    }
  });

  it('answers 401 without a valid bearer token', async () => {
    expect((await me()).status).toBe(401);
    expect((await me('not-a-token')).status).toBe(401);
    expect((await me(`nx1.${TENANT}.${'A'.repeat(43)}`)).status).toBe(401);
  });

  it('refuses a token after logout', async () => {
    const extra = await login('member', memberPassword);
    expect((await me(extra)).status).toBe(200);
    const out = await fetch(new URL('/api/auth/logout', base), { method: 'POST', headers: { authorization: `Bearer ${extra}`, 'content-type': 'application/json' }, body: '{}' });
    expect(out.status).toBe(200);
    expect((await me(extra)).status).toBe(401);
  });
});
