import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ConfigParameterService, type TenantHandle } from '@samud/engine';
import { TENANT_HEADER, UID_HEADER } from '@samud/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { EngineService } from '../src/engine/engine.service';
import { PacksService, parseStarterPack, type StarterPack } from '../src/engine/packs.service';

const tenant = `pack-requires-packs-${process.pid}`;
let app: INestApplication;
let base: URL;
let handle: TenantHandle;
let admin: number;
let service: PacksService;

type PackDep = string | { name: string; minVersion?: string };

function makePack(name: string, requires?: { packs?: PackDep[] }, version = '1.0.0'): StarterPack {
  const model = `x_${name}`;
  return parseStarterPack(JSON.stringify({
    name,
    version,
    title: `${name} fixture`,
    description: 'Pack dependency fixture',
    modules: ['base'],
    ...(requires ? { requires } : {}),
    params: {},
    steps: [
      { model: { name: model } },
      { field: { model, name: 'x_name', type: 'char' } },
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

describe('starter pack requires.packs', () => {
  it('rejects a pack that requires itself in the schema', () => {
    expect(() => makePack('req_self', { packs: ['req_self'] })).toThrow(/cannot require itself/i);
    expect(() => makePack('req_self_obj', { packs: [{ name: 'req_self_obj', minVersion: '1.0.0' }] }))
      .toThrow(/cannot require itself/i);
  });

  it('applies a pack without requires normally', async () => {
    const standalone = makePack('req_standalone');
    const load = vi.spyOn(service, 'load').mockResolvedValue(standalone);
    try {
      const res = await apply(standalone);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ created: { models: 1, fields: 1 } });
    } finally { load.mockRestore(); }
  });

  it('rejects a pack when a required pack is missing (including in preflight) without recording version', async () => {
    const child = makePack('req_child_missing', { packs: ['req_missing_dep'] });
    const load = vi.spyOn(service, 'load').mockResolvedValue(child);
    try {
      const res = await apply(child);
      expect(res.status).toBe(422);
      const text = JSON.stringify(res.body);
      expect(text).toMatch(/req_missing_dep/);
      expect(text).toMatch(/apply req_missing_dep first/);

      const env = handle.env({ uid: 1 });
      await expect(
        (service as unknown as {
          preflight: (h: TenantHandle, e: typeof env, p: StarterPack, params: Record<string, number>, m: string) => Promise<void>;
        }).preflight(handle, env, child, {}, 'pack_req_child_missing'),
      ).rejects.toThrow(/apply req_missing_dep first/);

      expect(await new ConfigParameterService(env).get('pack.req_child_missing.version')).toBeNull();
      const rows = await handle.driver.query({
        text: 'SELECT 1 FROM nx_model WHERE name = $1',
        params: ['x_req_child_missing'],
      });
      expect(rows).toHaveLength(0);
    } finally { load.mockRestore(); }
  });

  it('allows a pack when its required pack is present and rejects partial dependencies or outdated minVersion', async () => {
    const basePack = makePack('req_base_dep', undefined, '1.2.0');
    const childOk = makePack('req_child_ok', { packs: [{ name: 'req_base_dep', minVersion: '1.2.0' }] });
    const childPartial = makePack('req_child_partial', { packs: ['req_base_dep', 'req_missing_other'] });
    const childTooNew = makePack('req_child_too_new', { packs: [{ name: 'req_base_dep', minVersion: '2.0.0' }] });

    const load = vi.spyOn(service, 'load').mockImplementation(async (name) => {
      if (name === 'req_base_dep') return basePack;
      if (name === 'req_child_ok') return childOk;
      if (name === 'req_child_partial') return childPartial;
      if (name === 'req_child_too_new') return childTooNew;
      throw new Error(`Unexpected pack ${name}`);
    });
    try {
      expect((await apply(basePack)).status).toBe(200);

      const partialRes = await apply(childPartial);
      expect(partialRes.status).toBe(422);
      expect(JSON.stringify(partialRes.body)).toMatch(/apply req_missing_other first/);
      expect(JSON.stringify(partialRes.body)).not.toMatch(/req_base_dep/);
      expect(await new ConfigParameterService(handle.env({ uid: 1 })).get('pack.req_child_partial.version')).toBeNull();

      const outdatedRes = await apply(childTooNew);
      expect(outdatedRes.status).toBe(422);
      expect(JSON.stringify(outdatedRes.body)).toMatch(/req_base_dep >= 2\.0\.0 \(installed 1\.2\.0\)/);
      expect(JSON.stringify(outdatedRes.body)).toMatch(/apply req_base_dep first/);
      expect(await new ConfigParameterService(handle.env({ uid: 1 })).get('pack.req_child_too_new.version')).toBeNull();

      const checkSpy = vi.spyOn(service as unknown as { checkRequiredPacks: (...args: unknown[]) => Promise<void> }, 'checkRequiredPacks');
      const childRes = await apply(childOk);
      expect(childRes.status).toBe(200);
      expect(childRes.body).toMatchObject({ created: { models: 1, fields: 1 } });
      expect(checkSpy).toHaveBeenCalledTimes(1);

      const reapplyRes = await apply(childOk);
      expect(reapplyRes.status).toBe(200);
      expect(reapplyRes.body).toMatchObject({
        created: { models: 0, fields: 0, records: 0, menus: 0, views: 0 },
      });
      expect(checkSpy).toHaveBeenCalledTimes(2);
      checkSpy.mockRestore();
    } finally { load.mockRestore(); }
  });
});
