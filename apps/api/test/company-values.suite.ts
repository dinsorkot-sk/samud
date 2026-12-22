import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { ModuleManifest } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/engine/auth.service';
import { EngineService, MODULES } from '../src/engine/engine.service';

const model = 'cv_http.entry';
const fixture: ModuleManifest = {
  name: 'cv_http', version: '1.0.0', depends: ['base'],
  models: [{ name: model, origin: 'module', fields: {
    name: { type: 'char' },
    amount: { type: 'integer', companyDependent: true, default: 12 },
    enabled: { type: 'boolean', companyDependent: true, default: true },
  } }],
  access: [{ model, group: 'base.group_user', perms: { read: true, write: true, create: true, unlink: true } }],
};

export function companyValuesSuite(pgUrl?: string) {
  describe('company-dependent fields over authenticated HTTP', () => {
    const tenant = pgUrl ? `cvhttp_${Date.now().toString(36)}` : 'cvhttp';
    let app: INestApplication;
    let base: URL;
    let admin: string, member: string;
    let a: number, b: number, c: number, legacy: number;

    const post = (path: string, body: unknown, token?: string) => fetch(new URL('/api/' + path, base), {
      method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify(body),
    });
    const rpc = (method: string, body: Record<string, unknown>, companyIds?: number[], token = member) =>
      post(`model/${model}/${method}`, { ...body, ...(companyIds ? { context: { companyIds } } : {}) }, token);
    const read = async (companyIds?: number[]) => {
      const res = await rpc('read', { ids: [legacy], fields: ['name', 'amount', 'enabled'] }, companyIds);
      expect(res.status).toBe(200);
      return (await res.json()).records[0];
    };
    async function login(name: string, password: string): Promise<string> {
      const res = await post('auth/login', { tenant, login: name, password });
      expect(res.status).toBe(200);
      return (await res.json()).accessToken;
    }

    beforeAll(async () => {
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('SAMUD_DB', pgUrl ? 'postgres' : 'pglite');
      if (pgUrl) vi.stubEnv('SAMUD_PG_URL', pgUrl);
      vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
      vi.stubEnv('SAMUD_TENANTS', tenant);
      vi.stubEnv('SAMUD_DEV_AUTH', '0');
      vi.stubEnv('SAMUD_MODULES', 'base,cv_http');
      MODULES.push(fixture);
      try { app = await NestFactory.create(AppModule, { logger: false, abortOnError: false }); }
      finally { MODULES.splice(MODULES.indexOf(fixture), 1); }
      await app.listen(0, '127.0.0.1');
      base = new URL(await app.getUrl());
      const su = (await app.get(EngineService).tenant(tenant)).env({ uid: 1 });
      [a, b, c] = (await su.model('res.company').create([{ name: 'HTTP A' }, { name: 'HTTP B' }, { name: 'HTTP C' }])).ids;
      const [group] = (await su.model('res.groups').search([['code', '=', 'base.group_user']])).ids;
      await su.model('res.users').create({ name: 'HTTP Member', login: 'member', company_id: a, company_ids: [a, b], group_ids: [group] });
      [legacy] = (await su.model(model).create({ name: 'Old entry' })).ids;
      const auth = app.get(AuthService);
      await auth.provisionPassword(tenant, 'admin', 'synthetic-cv-admin-password');
      await auth.provisionPassword(tenant, 'member', 'synthetic-cv-member-password');
      admin = await login('admin', 'synthetic-cv-admin-password');
      member = await login('member', 'synthetic-cv-member-password');
    }, 120_000);

    afterAll(async () => { await app?.close(); vi.unstubAllEnvs(); });

    it('validates every requested company and resolves the first one before writing or searching', async () => {
      expect(await read()).toMatchObject({ name: 'Old entry', amount: 12, enabled: true });
      expect((await rpc('write', { ids: [legacy], values: { amount: 99 } }, [a, c])).status).toBe(403);
      expect((await rpc('read', { ids: [legacy], fields: ['name'] }, [a, c])).status).toBe(403);
      expect((await rpc('read', { ids: [legacy], fields: ['amount'] }, [])).status).toBe(400);
      expect((await post(`model/${model}/read`, { ids: [legacy], context: { companyIds: [a, b] } })).status).toBe(401);
      expect(await read([a, b])).toMatchObject({ amount: 12 });
      expect((await rpc('write', { ids: [legacy], values: { amount: 0, enabled: false } }, [a, b])).status).toBe(200);
      expect((await rpc('write', { ids: [legacy], values: { amount: null, enabled: null } }, [b, a])).status).toBe(200);
      expect(await read()).toMatchObject({ amount: 0, enabled: false });
      expect(await read([b, a])).toMatchObject({ amount: null, enabled: null });
      const domain = [['id', '=', legacy], ['amount', '=', 0]];
      expect(await (await rpc('search_count', { domain }, [a, b])).json()).toEqual({ count: 1 });
      expect(await (await rpc('search_count', { domain }, [b, a])).json()).toEqual({ count: 0 });
      const found = await rpc('search_read', { domain, fields: ['amount'], limit: 1, offset: 0 }, [a, b]);
      expect(found.status).toBe(200);
      expect((await found.json()).records).toMatchObject([{ id: legacy, amount: 0 }]);
    });

    it('opts in via Studio and keeps the existing ordinary data and literal defaults', async () => {
      const name = 'x_cv_http_studio';
      expect((await post('studio/model', { name }, admin)).status).toBe(200);
      expect((await post('studio/field', { model: name, name: 'x_note', type: 'char' }, admin)).status).toBe(200);
      const created = await post(`model/${name}/create`, { values: { x_note: 'existing text' } }, admin);
      expect(created.status).toBe(200);
      const { ids } = await created.json();
      expect((await post('studio/field', { model: name, name: 'x_rate', type: 'integer', companyDependent: true, default: 0 }, admin)).status).toBe(200);
      const defaulted = await post(`model/${name}/read`, { ids, fields: ['x_note', 'x_rate'] }, admin);
      expect(defaulted.status).toBe(200);
      expect((await defaulted.json()).records).toMatchObject([{ x_note: 'existing text', x_rate: 0 }]);
      const inventory = await fetch(new URL('/api/studio/models', base), { headers: { authorization: 'Bearer ' + admin } });
      expect(inventory.status).toBe(200);
      expect((await inventory.json()).models.find((m: { name: string }) => m.name === name).fields)
        .toContainEqual(expect.objectContaining({ name: 'x_rate', companyDependent: true }));
    });
  });
}
