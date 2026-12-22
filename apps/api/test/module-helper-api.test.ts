import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { type ModuleManifest, type TenantHandle } from '@samud/engine';
import { TENANT_HEADER, UID_HEADER } from '@samud/shared';
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { EngineService, MODULES } from '../src/engine/engine.service';
import { PacksService, parseStarterPack } from '../src/engine/packs.service';

// A module-declared expression helper reaches the API through the normal catalog (MODULES): the test module is added
// before the app boots, installed in the tenant, and used by a Studio computed field applied through a starter pack.
const apit: ModuleManifest = {
  name: 'apit', version: '1.0.0', depends: ['base'],
  models: [{ name: 'apit.marker', origin: 'module', fields: { name: { type: 'char' } } }],
  expressionHelpers: { apit_triple: { pure: true, sync: (x: unknown) => Number(x) * 3 } },
};

const pgUrl = inject('pgUrl' as never) as string | null | undefined;
const tenant = pgUrl ? `module-helper-${process.pid}` : 'module-helper';
const PACK = parseStarterPack(JSON.stringify({
  name: 'helper_demo', version: '1.0.0', title: 'Helper demo', description: 'Computed field using a module helper', modules: ['base'], params: {},
  steps: [
    { model: { name: 'x_hd_item' } },
    { field: { model: 'x_hd_item', name: 'x_qty', type: 'float' } },
    { field: { model: 'x_hd_item', name: 'x_triple', type: 'float', computeExpr: 'apit_triple(x_qty)', depends: ['x_qty'], store: true } },
  ],
}), 'helper-demo.json');

let app: INestApplication;
let handle: TenantHandle;
let admin: number;

beforeAll(async () => {
  MODULES.push(apit);
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('SAMUD_DB', pgUrl ? 'postgres' : 'pglite');
  if (pgUrl) vi.stubEnv('SAMUD_PG_URL', pgUrl);
  vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
  vi.stubEnv('SAMUD_TENANTS', tenant);
  vi.stubEnv('SAMUD_MODULES', 'base,apit');
  vi.stubEnv('SAMUD_DEV_AUTH', '1');
  app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  await app.listen(0, '127.0.0.1');
  handle = await app.get(EngineService).tenant(tenant);
  const packs = app.get(PacksService);
  const load = packs.load.bind(packs);
  vi.spyOn(packs, 'load').mockImplementation(async (name) => (name === PACK.name ? PACK : load(name)));
  [admin] = (await handle.env({ uid: 1 }).model('res.users').search([['login', '=', 'admin']])).ids;
}, 120_000);

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
  const at = MODULES.indexOf(apit);
  if (at >= 0) MODULES.splice(at, 1);
});

describe('module-declared helper through the API', { timeout: 60_000 }, () => {
  it('computes a Studio field with the helper of an installed module', async () => {
    const base = new URL(await app.getUrl());
    const response = await fetch(new URL('/api/packs/helper_demo/apply', base), {
      method: 'POST', headers: { 'content-type': 'application/json', [TENANT_HEADER]: tenant, [UID_HEADER]: String(admin) }, body: JSON.stringify({ params: {} }),
    });
    expect(response.status, JSON.stringify(await response.clone().json())).toBeLessThan(300);
    const env = handle.env({ uid: 1 });
    const [id] = (await env.model('x_hd_item').create({ x_qty: 4 })).ids;
    const [row] = await env.model('x_hd_item').browse([id!]).read(['x_triple']);
    expect(row!.x_triple).toBe(12);
  });

  it('serves the pack list and rejects an unknown pack with 422 from the real packs directory', async () => {
    const base = new URL(await app.getUrl());
    const headers = { 'content-type': 'application/json', [TENANT_HEADER]: tenant, [UID_HEADER]: String(admin) };
    const list = await fetch(new URL('/api/packs', base), { headers });
    expect(list.status).toBe(200);
    expect(Array.isArray(((await list.json()) as { packs: unknown[] }).packs)).toBe(true);
    const unknown = await fetch(new URL('/api/packs/no_such_pack/apply', base), { method: 'POST', headers, body: JSON.stringify({ params: {} }) });
    expect(unknown.status).toBe(422);
  });
});
