import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { TenantHandle } from '@samud/engine';
import { TENANT_HEADER, UID_HEADER } from '@samud/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { EngineService } from '../src/engine/engine.service';
import { PacksService, parseStarterPack, type StarterPack } from '../src/engine/packs.service';

const tenant = `pack-expressions-${process.pid}`;
let app: INestApplication;
let base: URL;
let handle: TenantHandle;
let admin: number;
let service: PacksService;

function fixture(name: string, expressions: unknown): StarterPack {
  const model = `x_${name}`;
  return parseStarterPack(JSON.stringify({
    name, version: '1.0.0', title: 'Expression fixture', description: 'Pack model hooks', modules: ['base'], params: {},
    steps: [
      { model: { name: model } },
      { field: { model, name: 'x_name', type: 'char' } },
      { field: { model, name: 'x_copy', type: 'char' } },
      { field: { model, name: 'x_amount', type: 'float' } },
      { expressions: { model, ...(expressions as object) } },
    ],
  }), `${name}.json`);
}

async function apply(pack: StarterPack) {
  const response = await fetch(new URL(`/api/packs/${pack.name}/apply`, base), {
    method: 'POST',
    headers: { 'content-type': 'application/json', [TENANT_HEADER]: tenant, [UID_HEADER]: String(admin) },
    body: JSON.stringify({ params: {} }),
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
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
  service = app.get(PacksService);
  [admin] = (await handle.env({ uid: 1 }).model('res.users').search([['login', '=', 'admin']])).ids;
}, 60_000);

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
});

describe('pack expressions step', () => {
  it('applies onchange and constraints, and is unchanged on re-apply', async () => {
    const pack = fixture('pack_expr_apply', {
      onchange: { x_name: "[['x_copy', x_name]]" },
      constraints: [{ name: 'x_amount_nonnegative', expression: 'x_amount >= 0', fields: ['x_amount'], message: 'Amount must be nonnegative' }],
    });
    const load = vi.spyOn(service, 'load').mockResolvedValue(pack);
    try {
      const first = await apply(pack);
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({ updated: 1 });
      const second = await apply(pack);
      expect(second.status).toBe(200);
      expect(second.body).toMatchObject({ unchanged: 5 });

      const env = handle.env({ uid: 1 });
      const onchange = await env.model('x_pack_expr_apply').onchange({ x_name: 'Hoodie' }, 'x_name');
      expect(onchange).toEqual({ x_copy: 'Hoodie' });
      await expect(env.model('x_pack_expr_apply').create({ x_amount: -1 })).rejects.toThrow('Amount must be nonnegative');
      await expect(env.model('x_pack_expr_apply').create({ x_amount: 1 })).resolves.toBeDefined();
    } finally { load.mockRestore(); }
  });

  it.each([
    { name: 'pack_expr_badfield', expressions: { onchange: { missing: "[['x_copy', 'x']]" } }, error: /Unknown onchange field/ },
    { name: 'pack_expr_badconstraint', expressions: { constraints: [{ name: 'x_check', expression: 'x_amount > 0', fields: ['missing'] }] }, error: /Unknown constraint field/ },
    { name: 'pack_expr_badsyntax', expressions: { onchange: { x_name: 'x_name +' } }, error: /Invalid onchange/ },
  ])('rejects invalid expression pack step ($name)', async ({ name, expressions, error }) => {
    const pack = fixture(name, expressions);
    const load = vi.spyOn(service, 'load').mockResolvedValue(pack);
    try {
      const result = await apply(pack);
      expect(result.status).toBe(422);
      expect(JSON.stringify(result.body)).toMatch(error);
      const modelRows = await handle.driver.query({ text: 'SELECT 1 FROM nx_model WHERE name = $1', params: [`x_${name}`] });
      expect(modelRows).toHaveLength(0);
    } finally { load.mockRestore(); }
  });

  it('keeps hooks added in Studio when the pack is re-applied', async () => {
    const packHooks = {
      onchange: { x_name: "[['x_copy', x_name]]" },
      constraints: [{ name: 'x_amount_nonnegative', expression: 'x_amount >= 0', fields: ['x_amount'], message: 'Amount must be nonnegative' }],
    };
    const pack = fixture('pack_expr_merge', packHooks);
    const load = vi.spyOn(service, 'load').mockResolvedValue(pack);
    try {
      expect((await apply(pack)).status).toBe(200);
      const studio = await fetch(new URL('/api/studio/expressions', base), {
        method: 'POST',
        headers: { 'content-type': 'application/json', [TENANT_HEADER]: tenant, [UID_HEADER]: String(admin) },
        body: JSON.stringify({
          model: 'x_pack_expr_merge',
          onchange: packHooks.onchange,
          constraints: [...packHooks.constraints, { name: 'x_amount_cap', expression: 'x_amount < 1000', fields: ['x_amount'], message: 'Amount too large' }],
        }),
      });
      expect(studio.status).toBe(200);
      const again = await apply(pack);
      expect(again.status).toBe(200);
      const env = handle.env({ uid: 1 });
      await expect(env.model('x_pack_expr_merge').create({ x_amount: 5000 })).rejects.toThrow('Amount too large');
      await expect(env.model('x_pack_expr_merge').create({ x_amount: -1 })).rejects.toThrow('Amount must be nonnegative');
      expect(await env.model('x_pack_expr_merge').onchange({ x_name: 'Cap' }, 'x_name')).toEqual({ x_copy: 'Cap' });
    } finally { load.mockRestore(); }
  });

  it('rejects an expressions step on a custom model the pack does not declare', async () => {
    const owner = fixture('pack_expr_owner', { onchange: { x_name: "[['x_copy', x_name]]" } });
    const ownerLoad = vi.spyOn(service, 'load').mockResolvedValue(owner);
    try { expect((await apply(owner)).status).toBe(200); } finally { ownerLoad.mockRestore(); }
    const intruder = parseStarterPack(JSON.stringify({
      name: 'pack_expr_intruder', version: '1.0.0', title: 'Other pack', description: 'Targets a model it does not declare', modules: ['base'], params: {},
      steps: [{ expressions: { model: 'x_pack_expr_owner', onchange: { x_name: "[['x_copy', 'hijack']]" } } }],
    }), 'pack_expr_intruder.json');
    const load = vi.spyOn(service, 'load').mockResolvedValue(intruder);
    try {
      const result = await apply(intruder);
      expect(result.status).toBe(422);
      expect(JSON.stringify(result.body)).toMatch(/not a model declared by this pack/);
    } finally { load.mockRestore(); }
  });

  it('rejects an expressions step targeting a module model', async () => {
    const pack = parseStarterPack(JSON.stringify({
      name: 'pack_expr_module', version: '1.0.0', title: 'Invalid target', description: 'Must be custom', modules: ['base'], params: {},
      steps: [{ expressions: { model: 'res.partner', onchange: { name: "[['name', 'Other']]" } } }],
    }), 'pack_expr_module.json');
    const load = vi.spyOn(service, 'load').mockResolvedValue(pack);
    try {
      const result = await apply(pack);
      expect(result.status).toBe(422);
      expect(JSON.stringify(result.body)).toMatch(/not a custom model/);
    } finally { load.mockRestore(); }
  });
});
