import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/engine/auth.service';
import { EngineService } from '../src/engine/engine.service';

const tenant = 'computedhttp';
const model = 'x_computed_http';
const password = 'synthetic-computed-http-password';
const memberPassword = 'synthetic-computed-member-password';
const inverseExpr = { x_source: 'value / 2' };
const searchExpr = { '=': "[['x_source', '=', value / 2]]" };
let app: INestApplication;
let base: URL;
let admin: string;
let member: string;

async function post(path: string, body: unknown, token: string | null = admin) {
  return fetch(new URL(`/api/${path}`, base), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
}

async function ok(path: string, body: unknown, token: string | null = admin) {
  const response = await post(path, body, token);
  if (response.status !== 200) throw new Error(`${path}: HTTP ${response.status}: ${await response.text()}`);
  return response.json();
}

beforeAll(async () => {
  vi.stubEnv('NODE_ENV', 'production');
  const pg = process.env.SAMUD_TEST_COMPUTED_PG === '1';
  const pgUrl = pg ? inject('pgUrl' as never) as string | null : null;
  if (pg && !pgUrl) throw new Error('Requires the isolated PostgreSQL test cluster');
  vi.stubEnv('SAMUD_DB', pg ? 'postgres' : 'pglite');
  if (pgUrl) vi.stubEnv('SAMUD_PG_URL', pgUrl);
  vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
  vi.stubEnv('SAMUD_TENANTS', tenant);
  vi.stubEnv('SAMUD_MODULES', 'base');
  vi.stubEnv('SAMUD_DEV_AUTH', '0');
  app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  await app.listen(0, '127.0.0.1');
  base = new URL(await app.getUrl());
  await app.get(AuthService).provisionPassword(tenant, 'admin', password);
  admin = (await ok('auth/login', { tenant, login: 'admin', password }, null)).accessToken as string;
  const userEnv = (await app.get(EngineService).tenant(tenant)).env({ uid: 1 });
  const [company] = (await userEnv.model('res.company').search([])).ids;
  const [group] = (await userEnv.model('res.groups').search([['code', '=', 'base.group_user']])).ids;
  await userEnv.model('res.users').create({ login: 'member', name: 'Computed member', company_id: company, company_ids: [company], group_ids: [group] });
  await app.get(AuthService).provisionPassword(tenant, 'member', memberPassword);
  member = (await ok('auth/login', { tenant, login: 'member', password: memberPassword }, null)).accessToken as string;
  await ok('studio/model', { name: model });
  await ok('studio/field', { model, name: 'x_source', type: 'integer' });
}, 120_000);

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
});

describe('computed field rules over HTTP', () => {
  it('persists Studio rules and executes inverse writes and computed searches', async () => {
    const { ids } = await ok(`model/${model}/create`, { values: { x_source: 5 } });
    await ok('studio/field', { model, name: 'x_double', type: 'integer', computeExpr: 'x_source * 2', inverseExpr, searchExpr });
    const listUrl = new URL('/api/studio/models', base);
    const listed = await fetch(listUrl, { headers: { authorization: 'Bearer ' + admin } });
    expect(listed.status).toBe(200);
    const { models } = await listed.json() as { models: { name: string; fields: { name: string }[] }[] };
    const fields = models.find(({ name }) => name === model)?.fields;
    expect(fields?.find(({ name }) => name === 'x_double')).toMatchObject({ inverseExpr, searchExpr });
    const source = fields?.find(({ name }) => name === 'x_source');
    expect(source).toBeDefined();
    expect(source).not.toHaveProperty('inverseExpr');
    expect(source).not.toHaveProperty('searchExpr');
    expect((await fetch(listUrl, { headers: { authorization: 'Bearer ' + member } })).status).toBe(403);
    expect(await ok(`model/${model}/search_count`, { domain: [['x_double', '=', 10]] })).toEqual({ count: 1 });
    await ok(`model/${model}/write`, { ids, values: { x_double: 26 } });
    const { records } = await ok(`model/${model}/search_read`, { domain: [['x_double', '=', 26]], fields: ['x_source', 'x_double'] });
    expect(records).toEqual([{ id: ids[0], x_source: 13, x_double: 26 }]);
    expect(await ok(`model/${model}/search_count`, { domain: [['x_double', '=', 10]] })).toEqual({ count: 0 });
  });

  it('refuses incompatible rules and keeps the schema usable after validation fails', async () => {
    const name = 'x_checked';
    const response = await post('studio/field', {
      model, name, type: 'integer', computeExpr: 'x_source', inverseExpr: { x_source: 'record.missing' },
    });
    expect(response.status).toBe(422);
    await ok('studio/field', { model, name, type: 'integer', computeExpr: 'x_source', searchExpr });
  });
});
