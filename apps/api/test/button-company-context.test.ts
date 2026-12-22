import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ensureServiceTables, userSecurity, type EnvImpl, type TenantHandle } from '@samud/engine';
import { TENANT_HEADER, UID_HEADER } from '@samud/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { EngineService } from '../src/engine/engine.service';

const tenant = 'button-company-context';
const model = 'x_company_button';
const action = 'company_test.increment';
const buttonPath = `model/${model}/button`;
const probePath = `ui/buttons/${model}`;
let app: INestApplication;
let base: URL;
let handle: TenantHandle;
let admin: number;
let companyA: number;
let companyB: number;
let companyC: number;

const selection = (...companyIds: number[]) => ({ context: { companyIds } });

async function request(path: string, body: object) {
  const response = await fetch(new URL(`/api/${path}`, base), {
    method: 'POST',
    headers: { 'content-type': 'application/json', [TENANT_HEADER]: tenant, [UID_HEADER]: String(admin) },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

async function ok(path: string, input: object) {
  const { status, body } = await request(path, input);
  expect(status, JSON.stringify(body)).toBe(200);
  return body;
}

async function newRecord(): Promise<number> {
  const { ids } = await ok(`model/${model}/create`, { values: {} });
  return (ids as number[])[0]!;
}

async function expectCount(id: number, company: number, value: number) {
  const { records } = await ok(`model/${model}/read`, { ids: [id], fields: ['x_count'], ...selection(company) });
  expect(records).toEqual([{ id, x_count: value }]);
}

beforeAll(async () => {
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('SAMUD_DB', 'pglite');
  vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
  vi.stubEnv('SAMUD_TENANTS', tenant);
  vi.stubEnv('SAMUD_MODULES', 'base');
  vi.stubEnv('SAMUD_DEV_AUTH', '1');
  app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  await app.listen(0, '127.0.0.1');
  base = new URL(await app.getUrl());
  handle = await app.get(EngineService).tenant(tenant);
  const root = handle.env({ uid: 1 });
  [admin] = (await root.model('res.users').search([['login', '=', 'admin']])).ids;
  [companyA, companyB, companyC] = (await root.model('res.company').create([
    { name: 'Allowed A' }, { name: 'Allowed B' }, { name: 'Forbidden C' },
  ])).ids;
  await root.model('res.users').browse(admin).write({ company_id: companyA, company_ids: [companyA, companyB] });
  await ok('studio/model', { name: model });
  await ok('studio/field', { model, name: 'x_count', type: 'integer', companyDependent: true, default: 0 });
  await ok('model/ir.actions.server/create', {
    values: { key: action, model_name: model, type: 'script', code: `
      const target = env.model('${model}');
      const [row] = target.search([['id', 'in', records.ids]], { fields: ['x_count'] });
      const next = row.x_count + 1;
      target.write(records.ids, { x_count: next });
      next;
    ` },
  });
  await ok('model/ir.button/create', { values: { model_name: model, action } });
  await ok('studio/field', { model, name: 'x_number', type: 'char' });
  await root.model('ir.sequence').create({
    name: 'Company B', code: 'company_test.sequence', company_id: companyB, prefix: 'B/', padding: 3, implementation: 'no_gap',
  });
  await ok('model/ir.actions.server/create', {
    values: { key: 'company_test.number', model_name: model, type: 'update_record',
      values_json: JSON.stringify({ x_number: `sequence_next('company_test.sequence', ${companyB})` }) },
  });
  await ok('model/ir.button/create', { values: { model_name: model, action: 'company_test.number' } });
}, 60_000);

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
});

describe('button company selection', () => {
  it('probes without committing and presses in both the default and explicitly selected second company', async () => {
    const id = await newRecord();
    const ids = [id];
    const enabled = expect.arrayContaining([expect.objectContaining({ action, records: { [id]: { enabled: true } } })]);
    expect((await ok(probePath, { ids })).buttons).toEqual(enabled);
    expect((await ok(probePath, { ids, ...selection(companyB) })).buttons).toEqual(enabled);
    await expectCount(id, companyA, 0);
    await expectCount(id, companyB, 0);
    await ok(buttonPath, { ids, action, ...selection(companyB) });
    await expectCount(id, companyB, 1);
    await expectCount(id, companyA, 0);
    await ok(buttonPath, { ids, action });
    await expectCount(id, companyA, 1);
    await expectCount(id, companyB, 1);
  });

  it('returns 403 if any selected company is unauthorized, even for a probe without record IDs', async () => {
    const id = await newRecord();
    const forbidden = { status: 403, body: { error: { type: 'access' } } };
    expect(await request(buttonPath, { ids: [id], action, ...selection(companyC) })).toMatchObject(forbidden);
    expect(await request(probePath, { ids: [id], ...selection(companyA, companyC) })).toMatchObject(forbidden);
    expect(await request(probePath, selection(companyC))).toMatchObject(forbidden);
    await expectCount(id, companyA, 0);
    await expectCount(id, companyB, 0);
  });

  it('isolates the same key by selected company and keeps implicit and explicit primary selection separate', async () => {
    const id = await newRecord();
    const input = { ids: [id], action, idempotency_key: 'same-company-key' };
    await ok(`model/${model}/write`, { ids: [id], values: { x_count: 7 }, ...selection(companyB) });
    expect(await ok(buttonPath, input)).toEqual({ result: 1 });
    expect(await ok(buttonPath, { ...input, ...selection(companyB) })).toEqual({ result: 8 });
    expect(await ok(buttonPath, { ...input, ...selection(companyA) })).toEqual({ result: 2 });
    expect(await ok(buttonPath, input)).toEqual({ result: 1 });
    expect(await ok(buttonPath, { ...input, ...selection(companyB) })).toEqual({ result: 8 });
    await expectCount(id, companyA, 2);
    await expectCount(id, companyB, 8);
  });

  it('keeps access to the second company sequence without an explicit selection, with or without a key', async () => {
    const id = await newRecord();
    const input = { ids: [id], action: 'company_test.number' };
    const read = async () => (await ok(`model/${model}/read`, { ids: [id], fields: ['x_number'] })).records;
    await ok(buttonPath, input);
    expect(await read()).toEqual([{ id, x_number: 'B/001' }]);
    const keyed = { ...input, idempotency_key: 'issue-for-b' };
    await ok(buttonPath, keyed);
    await ok(buttonPath, keyed);
    expect(await read()).toEqual([{ id, x_number: 'B/002' }]);
    await ok(buttonPath, input);
    expect(await read()).toEqual([{ id, x_number: 'B/003' }]);
  });

  it('keeps a keyed implicit sequence on the captured company when the primary company changes and a rule write clears the cache', async () => {
    const root = handle.env({ uid: 1 });
    const code = 'company_test.primary_sequence';
    const primaryAction = 'company_test.primary_number';
    await root.model('ir.sequence').create([
      { name: 'Primary A', code, company_id: companyA, prefix: 'A/', implementation: 'no_gap', padding: 3 },
      { name: 'Primary B', code, company_id: companyB, prefix: 'B/', implementation: 'no_gap', padding: 3 },
    ]);
    await ok('model/ir.actions.server/create', { values: {
      key: primaryAction, model_name: model, type: 'update_record',
      values_json: JSON.stringify({ x_number: `sequence_next('${code}')` }),
    } });
    await ok('model/ir.button/create', { values: { model_name: model, action: primaryAction } });
    const id = await newRecord();
    const ids = [id];
    const body = { ids, action: primaryAction, idempotency_key: 'changing-primary' };
    const read = async () => (await ok(`model/${model}/read`, { ids, fields: ['x_number'] })).records;

    const rule = await root.model('ir.rule').create({
      name: 'Inactive cache-refresh fixture', model_name: model, active: false,
    });
    const engine = app.get(EngineService);
    const createEnv = engine.env.bind(engine);
    let requestEnv: EnvImpl | undefined;
    const captureEnv = vi.spyOn(engine, 'env').mockImplementation(async (...args) => {
      const env = await createEnv(...args);
      requestEnv = env as EnvImpl;
      return env;
    });

    const query = handle.driver.query.bind(handle.driver);
    let switched = false;
    const interceptor = vi.spyOn(handle.driver, 'query').mockImplementation(async (stmt) => {
      if (!switched && stmt.text.includes('pg_advisory_xact_lock')
        && String(stmt.params[0]).includes(`:button-company:implicit:${companyA}:`)) {
        // Change the primary after key derivation, then invalidate the same Env family's cache.
        switched = true;
        const activeEnv = requestEnv!;
        expect((await userSecurity(activeEnv)).valueCompanyId).toBe(companyA);
        await query({ text: 'UPDATE res_users SET company_id = $1 WHERE id = $2', params: [companyB, admin] });
        await activeEnv.model('ir.rule').browse([...rule.ids]).write({ name: 'Refreshed during button request' });
        expect(activeEnv.security.promise).toBeUndefined();
        expect((await userSecurity(activeEnv)).valueCompanyId).toBe(companyB);
      }
      return query(stmt);
    });
    try {
      await ok(buttonPath, body);
      expect(switched).toBe(true);
      expect(await read()).toEqual([{ id, x_number: 'A/001' }]);

      // A fresh request sees B and uses a different scope, even with the same key.
      await ok(buttonPath, body);
      expect(await read()).toEqual([{ id, x_number: 'B/001' }]);
      await root.model('res.users').browse(admin).write({ company_id: companyA });
      await ok(buttonPath, body);
      expect(await read()).toEqual([{ id, x_number: 'B/001' }]); // A replay does not write again.
    } finally {
      interceptor.mockRestore();
      captureEnv.mockRestore();
      await root.model('res.users').browse(admin).write({ company_id: companyA });
    }
  });

  it('rejects repeated company IDs in button and probe without applying a second write', async () => {
    const id = await newRecord();
    const ids = [id];
    const input = { ids, action, idempotency_key: 'no-duplicate-companies' };
    expect(await ok(buttonPath, { ...input, ...selection(companyA) })).toEqual({ result: 1 });
    const badRequest = { status: 400, body: { error: { message: expect.stringContaining('Company IDs must be unique') } } };
    expect(await request(buttonPath, { ...input, ...selection(companyA, companyA) })).toMatchObject(badRequest);
    expect(await request(probePath, { ids, ...selection(companyA, companyA) })).toMatchObject(badRequest);
    await expectCount(id, companyA, 1);
  });

  it('keeps the active company in the key when the same companies are supplied in a different order', async () => {
    const id = await newRecord();
    const input = { ids: [id], action, idempotency_key: 'ordered-company-key' };
    await ok(buttonPath, { ...input, ...selection(companyA, companyB) });
    await ok(buttonPath, { ...input, ...selection(companyB, companyA) });
    await expectCount(id, companyA, 1);
    await expectCount(id, companyB, 1);
  });

  it('refuses a legacy key with unknown company without replaying the cached result or rerunning the action', async () => {
    const id = await newRecord();
    const key = 'legacy-company-key';
    await ensureServiceTables(handle.env({ uid: 1 }));
    await handle.driver.query({
      text: `INSERT INTO nx_api_idempotency (scope_key, tenant_uid, endpoint, model, request_hash, status_code, response_json)
             VALUES ($1, $2, 'button', $3, 'legacy', 200, $4::jsonb)`,
      params: [`${admin}:button:${model}:${key}`, admin, model, JSON.stringify({ result: 'legacy response' })],
    });
    const response = await request(buttonPath, { ids: [id], action, idempotency_key: key, ...selection(companyB) });
    expect(response).toMatchObject({ status: 422, body: { error: { message: expect.stringContaining('predates company scoping') } } });
    expect(JSON.stringify(response.body)).not.toContain('legacy response');
    await expectCount(id, companyA, 0);
    await expectCount(id, companyB, 0);
  });
});
