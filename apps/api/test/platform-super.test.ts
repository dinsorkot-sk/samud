import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { SUPERUSER_ID } from '@samud/engine';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/engine/auth.service';
import { EngineService } from '../src/engine/engine.service';
import { parseStarterPack } from '../src/engine/packs.service';
import { PlatformTenantRegistry } from '../src/engine/platform-tenants';

let app: INestApplication;
let base: URL;
let engine: EngineService;
let registryDir: string;

const ADMIN_KEY = 'super-secret-platform-admin-key';

async function request(
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const response = await fetch(new URL(`/api/${path}`, base), {
    method,
    headers: {
      connection: 'close',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const content = await response.text();
  return { status: response.status, body: content ? (JSON.parse(content) as Record<string, unknown>) : {} };
}

beforeAll(async () => {
  registryDir = await mkdtemp(join(tmpdir(), 'samud-platform-super-test-'));
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
  vi.stubEnv('SAMUD_REGISTRY_DIR', registryDir);
  vi.stubEnv('SAMUD_TENANTS', 'default');
  vi.stubEnv('SAMUD_MODULES', 'base');
  vi.stubEnv('SAMUD_PLATFORM_ADMIN_KEY', ADMIN_KEY);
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

describe('platform control plane, pack export & studio copilot', () => {
  const tenantSlug = 'nova-labs';
  let tenantAdminToken = '';
  let defaultAdminToken = '';
  let defaultRegularToken = '';

  // Each test below opens one in-memory PGlite tenant (bootstrap + install of base on first use),
  // kept in memory via SAMUD_DATA_DIR=:memory: while SAMUD_REGISTRY_DIR persists platform-tenants.json.
  const TENANT_OPEN_TIMEOUT = 45_000;

  it('provisions a tenant through platform signup', async () => {
    const signup = await request('POST', 'platform/signup', {
      tenant: tenantSlug,
      name: 'Nova Admin',
      email: 'admin@novalabs.io',
      password: 'super-secret-password-123',
      plan: 'starter',
    });
    expect(signup.status).toBe(201);
    tenantAdminToken = signup.body.accessToken as string;
    expect(tenantAdminToken).toBeTruthy();
  }, TENANT_OPEN_TIMEOUT);

  it('sets up default-tenant admin & regular users', async () => {
    const defaultHandle = await engine.tenant('default');
    const suEnv = defaultHandle.env({ uid: SUPERUSER_ID });
    const [companyId] = (await suEnv.model('res.company').search([])).ids;
    const [adminGroupId] = (await suEnv.model('res.groups').search([['code', '=', 'base.group_system']])).ids;
    const [userGroupId] = (await suEnv.model('res.groups').search([['code', '=', 'base.group_user']])).ids;

    const adminUsers = await suEnv.model('res.users').search([['login', '=', 'admin']]);
    const defaultAdminUid = adminUsers.ids[0] ?? (await suEnv.model('res.users').create({
      name: 'Default Admin',
      login: 'admin',
      company_id: companyId,
      company_ids: companyId ? [companyId] : [],
      group_ids: adminGroupId ? [adminGroupId] : [],
    })).ids[0]!;

    const regularCreated = await suEnv.model('res.users').create({
      name: 'Default Regular User',
      login: 'regular@default.local',
      company_id: companyId,
      company_ids: companyId ? [companyId] : [],
      group_ids: userGroupId ? [userGroupId] : [],
    });
    const regularUid = regularCreated.ids[0]!;

    const authService = app.get(AuthService);
    defaultAdminToken = (await authService.issueSession('default', defaultAdminUid, 'Default admin')).token;
    defaultRegularToken = (await authService.issueSession('default', regularUid, 'Default regular')).token;
    expect(defaultAdminToken).toBeTruthy();
    expect(defaultRegularToken).toBeTruthy();
  }, TENANT_OPEN_TIMEOUT);

  it('enforces platform admin authorization on /api/platform/tenants endpoints', async () => {
    const unauth = await request('GET', 'platform/tenants');
    expect(unauth.status).toBe(401);

    const wrongKey = await request('GET', 'platform/tenants', undefined, { 'x-platform-admin-key': 'wrong-key' });
    expect(wrongKey.status).toBe(401);

    const nonDefaultAdmin = await request('GET', 'platform/tenants', undefined, {
      authorization: `Bearer ${tenantAdminToken}`,
    });
    expect(nonDefaultAdmin.status).toBe(403);

    const defaultRegular = await request('GET', 'platform/tenants', undefined, {
      authorization: `Bearer ${defaultRegularToken}`,
    });
    expect(defaultRegular.status).toBe(403);

    const byKey = await request('GET', 'platform/tenants', undefined, { 'x-platform-admin-key': ADMIN_KEY });
    expect(byKey.status).toBe(200);
    expect(Array.isArray(byKey.body.tenants)).toBe(true);
    expect(byKey.body.tenants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ slug: tenantSlug, plan: 'starter', status: 'active' }),
      ]),
    );

    const byDefaultAdmin = await request('GET', 'platform/tenants', undefined, {
      authorization: `Bearer ${defaultAdminToken}`,
    });
    expect(byDefaultAdmin.status).toBe(200);
    expect(byDefaultAdmin.body.tenants).toEqual(byKey.body.tenants);
  });

  it('suspends, resumes, and updates tenant plan with persistence', async () => {
    const suspendRes = await request(
      'POST',
      `platform/tenants/${tenantSlug}/status`,
      { status: 'suspended' },
      { 'x-platform-admin-key': ADMIN_KEY },
    );
    expect(suspendRes.status).toBe(200);
    expect(suspendRes.body.tenant).toMatchObject({ slug: tenantSlug, status: 'suspended' });

    const blockedWhileSuspended = await request('GET', 'platform/tenant', undefined, {
      authorization: `Bearer ${tenantAdminToken}`,
    });
    expect(blockedWhileSuspended.status).toBe(403);

    const resumeRes = await request(
      'POST',
      `platform/tenants/${tenantSlug}/status`,
      { status: 'active' },
      { authorization: `Bearer ${defaultAdminToken}` },
    );
    expect(resumeRes.status).toBe(200);
    expect(resumeRes.body.tenant).toMatchObject({ slug: tenantSlug, status: 'active' });

    const planRes = await request(
      'POST',
      `platform/tenants/${tenantSlug}/plan`,
      { plan: 'enterprise' },
      { 'x-platform-admin-key': ADMIN_KEY },
    );
    expect(planRes.status).toBe(200);
    expect(planRes.body.tenant).toMatchObject({ slug: tenantSlug, plan: 'enterprise' });

    const tenantInfo = await request('GET', 'platform/tenant', undefined, {
      authorization: `Bearer ${tenantAdminToken}`,
    });
    expect(tenantInfo.status).toBe(200);
    expect(tenantInfo.body).toMatchObject({
      slug: tenantSlug,
      plan: 'enterprise',
      status: 'active',
      limits: { users: 1000, companies: 100 },
    });

    const missingRes = await request(
      'POST',
      'platform/tenants/nonexistent-tenant/status',
      { status: 'suspended' },
      { 'x-platform-admin-key': ADMIN_KEY },
    );
    expect(missingRes.status).toBe(404);

    const reloaded = new PlatformTenantRegistry(registryDir);
    expect(reloaded.list()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ slug: tenantSlug, plan: 'enterprise', status: 'active' }),
      ]),
    );
  });

  it('exports custom Studio models, fields, recName, and views via GET /api/packs/export', async () => {
    const forbidden = await request('GET', 'packs/export', undefined, {
      authorization: `Bearer ${defaultRegularToken}`,
    });
    expect(forbidden.status).toBe(403);

    const authHeader = { authorization: `Bearer ${tenantAdminToken}` };

    expect((await request('POST', 'studio/model', { name: 'x_warranty', description: 'Warranty' }, authHeader)).status).toBe(200);
    expect((await request('POST', 'studio/field', {
      model: 'x_warranty', name: 'x_code', type: 'char', label: 'Code', required: true,
    }, authHeader)).status).toBe(200);
    expect((await request('POST', 'studio/field', {
      model: 'x_warranty', name: 'x_amount', type: 'monetary', label: 'Amount',
    }, authHeader)).status).toBe(200);
    expect((await request('POST', 'studio/rec-name', { model: 'x_warranty', field: 'x_code' }, authHeader)).status).toBe(200);
    expect((await request('POST', 'studio/view', {
      name: 'x_warranty_list',
      model: 'x_warranty',
      type: 'list',
      arch: {
        tag: 'list',
        children: [
          { tag: 'field', attrs: { name: 'x_code' } },
          { tag: 'field', attrs: { name: 'x_amount' } },
        ],
      },
    }, authHeader)).status).toBe(200);

    const exported = await request('GET', 'packs/export', undefined, authHeader);
    expect(exported.status).toBe(200);
    expect(exported.body).toMatchObject({
      name: expect.any(String),
      version: '1.0.0',
      freshFrom: '1.0.0',
      modules: ['base'],
      steps: expect.any(Array),
    });

    const parsed = parseStarterPack(JSON.stringify(exported.body), 'export.json');
    expect(parsed.steps).toEqual(
      expect.arrayContaining([
        { model: { name: 'x_warranty', description: 'Warranty' } },
        expect.objectContaining({ field: expect.objectContaining({ model: 'x_warranty', name: 'x_code', type: 'char' }) }),
        expect.objectContaining({ field: expect.objectContaining({ model: 'x_warranty', name: 'x_amount', type: 'monetary' }) }),
        { recName: { model: 'x_warranty', field: 'x_code' } },
        expect.objectContaining({ view: expect.objectContaining({ model: 'x_warranty', type: 'list' }) }),
      ]),
    );
  }, 30_000);

  it('plans Studio models deterministically via POST /api/studio/copilot/plan', async () => {
    const forbidden = await request(
      'POST',
      'studio/copilot/plan',
      { prompt: 'Create a Support Ticket with customer, notes' },
      { authorization: `Bearer ${defaultRegularToken}` },
    );
    expect(forbidden.status).toBe(403);

    const authHeader = { authorization: `Bearer ${tenantAdminToken}` };

    const bad = await request('POST', 'studio/copilot/plan', { prompt: '   ' }, authHeader);
    expect(bad.status).toBe(400);

    const res = await request(
      'POST',
      'studio/copilot/plan',
      {
        prompt: 'Create a Warranty Claim model with title, customer, claim_date, total_amount, qty, active, status, notes',
      },
      authHeader,
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      summary: expect.any(String),
      model: {
        name: 'x_warranty_claim',
        description: 'Warranty Claim',
        recName: 'x_title',
        fields: [
          { name: 'x_title', type: 'char', label: 'Title' },
          { name: 'x_customer', type: 'many2one', label: 'Customer', comodel: 'res.partner' },
          { name: 'x_claim_date', type: 'date', label: 'Claim Date' },
          { name: 'x_total_amount', type: 'monetary', label: 'Total Amount' },
          { name: 'x_qty', type: 'integer', label: 'Qty' },
          { name: 'x_active', type: 'boolean', label: 'Active' },
          { name: 'x_status', type: 'selection', label: 'Status', selection: expect.any(Array) },
          { name: 'x_notes', type: 'text', label: 'Notes' },
        ],
      },
      steps: expect.any(Array),
    });

    const steps = res.body.steps as Array<Record<string, unknown>>;
    expect(steps.some((s) => 'model' in s)).toBe(true);
    expect(steps.some((s) => 'recName' in s)).toBe(true);
    expect(steps.some((s) => 'view' in s && (s.view as { type: string }).type === 'list')).toBe(true);
    expect(steps.some((s) => 'view' in s && (s.view as { type: string }).type === 'form')).toBe(true);
    expect(steps.some((s) => 'menu' in s)).toBe(true);
  });
});
