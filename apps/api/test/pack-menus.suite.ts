/**
 * Starter-pack menus (T9), on a business-neutral inline pack (test/fixtures/role-pack.ts): a pack gives the tenant
 * employee menus that each role sees only in part, applying again creates nothing twice, Studio stays Settings-only,
 * and a tenant that applied an older version is refused instead of being half upgraded.
 */
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ConfigParameterService } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it, vi, type MockInstance } from 'vitest';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/engine/auth.service';
import { EngineService } from '../src/engine/engine.service';
import { PacksService } from '../src/engine/packs.service';
import { ROLE_PACK, rolePack } from './fixtures/role-pack';

type Json = Record<string, unknown>;
interface Res { status: number; body: Json }
interface Menu { xmlId: string; name: string; action?: string; slug: string; children: Menu[] }

export function packMenusSuite(pgUrl?: string): void {
  const TENANT = pgUrl ? `pmenus_${Date.now().toString(36)}` : 'pmenus';
  type Login = 'admin' | 'acct' | 'alice' | 'mgr';
  type SuEnv = ReturnType<Awaited<ReturnType<EngineService['tenant']>>['env']>;
  let app: INestApplication;
  let base: URL;
  let su: SuEnv;
  let load: MockInstance | undefined;
  const tokens = {} as Record<Login, string>;
  const ids: Record<string, number> = {};

  async function call(method: 'GET' | 'POST', path: string, body: unknown, token: string): Promise<Res> {
    const response = await fetch(new URL(`/api/${path}`, base), {
      method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : {}) as Json };
  }
  const apply = (who: Login = 'admin') => call('POST', `packs/${ROLE_PACK}/apply`, { params: {} }, tokens[who]);
  const menuTree = async (who: Login) => {
    const res = await call('GET', 'ui/menus', undefined, tokens[who]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.menus as Menu[];
  };
  const flat = (menus: Menu[]): Menu[] => menus.flatMap((m) => [m, ...flat(m.children)]);
  const names = async (who: Login) => flat(await menuTree(who)).map((m) => m.name);
  const WORK = ['Work', 'Orders'];
  const BOOKS = ['Books', 'Bills'];

  beforeAll(async () => {
    vi.stubEnv('NODE_ENV', 'production');
    if (pgUrl) { vi.stubEnv('SAMUD_DB', 'postgres'); vi.stubEnv('SAMUD_PG_URL', pgUrl); } else { vi.stubEnv('SAMUD_DB', 'pglite'); vi.stubEnv('SAMUD_DATA_DIR', ':memory:'); }
    vi.stubEnv('SAMUD_TENANTS', TENANT);
    vi.stubEnv('SAMUD_MODULES', 'base');
    app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
    await app.listen(0, '127.0.0.1');
    base = new URL(await app.getUrl());
    load = vi.spyOn(app.get(PacksService), 'load').mockImplementation(async () => rolePack());
    su = (await app.get(EngineService).tenant(TENANT)).env({ uid: 1 });
    const find = async (model: string, domain: unknown[]) => (await su.model(model).search(domain as never, { limit: 1, order: 'id' })).ids[0]!;
    ids.company = (await su.model('res.company').search([], { limit: 1, order: 'id' })).ids[0]!;
    const auth = app.get(AuthService);
    const login = async (l: Login) => {
      const password = `${l}-menus-password-unique`;
      await auth.provisionPassword(TENANT, l, password);
      const res = await fetch(new URL('/api/auth/login', base), {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: TENANT, login: l, password }),
      });
      tokens[l] = ((await res.json()) as { accessToken: string }).accessToken;
    };
    await login('admin');
    // before the pack there is no Work or Books menu for anybody
    expect(await names('admin')).not.toContain('Work');
    const applied = await apply();
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    ids.firstApply = (applied.body.created as { menus: number }).menus;
    const roles: Record<string, string> = { acct: 'rd.billing', alice: 'rd.seller', mgr: 'rd.lead' };
    for (const [l, code] of Object.entries(roles)) {
      await su.model('res.users').create({
        name: l, login: l, company_id: ids.company, company_ids: [ids.company], group_ids: [await find('res.groups', [['code', '=', code]])],
      });
      await login(l as Login);
    }
  }, 240_000);

  afterAll(async () => {
    load?.mockRestore();
    await app?.close();
    vi.unstubAllEnvs();
  });

  describe(`pack menus (${pgUrl ? 'PostgreSQL' : 'PGlite'})`, { timeout: 120_000 }, () => {
    it('creates the employee menus once, each opening the action of its model', async () => {
      expect(ids.firstApply).toBe(4);
      const tree = await menuTree('acct');
      const work = tree.find((m) => m.name === 'Work')!;
      expect(work.children.map((c) => c.name)).toEqual(['Orders']);
      expect(work.children.map((c) => c.action)).toEqual([`pack_${ROLE_PACK}.action_orders`]);
      // readable URL segments derived from the ids: /app/work/orders
      expect([work.slug, ...work.children.map((c) => c.slug)]).toEqual(['work', 'orders']);
      const action = await call('GET', `ui/action/pack_${ROLE_PACK}.action_orders`, undefined, tokens.acct);
      expect(action.status, JSON.stringify(action.body)).toBe(200);
      expect(action.body).toMatchObject({ model: 'x_rd_order' });
    });

    it('shows the seller and the lead the work menus only', async () => {
      for (const who of ['alice', 'mgr'] as const) {
        const seen = await names(who);
        for (const n of WORK) expect(seen, `${who} sees ${n}`).toContain(n);
        for (const n of BOOKS) expect(seen, `${who} must not see ${n}`).not.toContain(n);
      }
    });

    it('shows billing everything', async () => {
      const seen = await names('acct');
      for (const n of [...WORK, ...BOOKS]) expect(seen, `acct sees ${n}`).toContain(n);
    });

    it('does not give a settings administrator without a role the employee menus', async () => {
      // (Settings has its own Studio entries per model; the pack's menus are what must stay hidden)
      const seen = flat(await menuTree('admin')).map((m) => m.xmlId);
      for (const id of ['work', 'orders', 'books', 'bills']) expect(seen).not.toContain(`pack_${ROLE_PACK}.menu_${id}`);
    });

    it('applies again without creating or rewriting anything, menus included', async () => {
      const before = flat(await menuTree('acct')).map((m) => m.xmlId).sort();
      const again = await apply();
      expect(again.status, JSON.stringify(again.body)).toBe(200);
      expect(again.body).toMatchObject({ created: { models: 0, fields: 0, records: 0, menus: 0 } });
      expect(flat(await menuTree('acct')).map((m) => m.xmlId).sort()).toEqual(before);
      const third = await apply();
      expect(third.body).toMatchObject({ created: { menus: 0 } });
    });

    it('keeps Studio, and so new menus, to Settings administrators', async () => {
      for (const who of ['alice', 'mgr', 'acct'] as const) {
        const res = await call('POST', 'studio/model', { name: 'x_sneaky', description: 'Sneaky' }, tokens[who]);
        expect(res.status, `${who}: ${JSON.stringify(res.body)}`).toBe(403);
      }
      expect((await apply('alice')).status).toBe(403);
      expect((await names('acct')).filter((n) => n === 'Sneaky')).toHaveLength(0);
    });

    it('refuses incompatible upgrades and downgrades, and accepts the recorded current version', async () => {
      const key = `pack.${ROLE_PACK}.version`;
      const param = async (value: string | null) => {
        const model = su.model('ir.config_parameter');
        const existing = await model.search([['key', '=', key]]);
        if (value === null) await existing.unlink();
        else if (existing.ids.length) await existing.write({ value });
        else await model.create({ key, value });
      };
      const stored = async () => (await su.model('ir.config_parameter').search([['key', '=', key]])).ids.length;
      const value = () => new ConfigParameterService(su).get(key);
      expect(await stored()).toBe(1);
      // a recorded version older than freshFrom (1.1.0)
      await param('1.0.0');
      const old = await apply();
      expect(old.status, JSON.stringify(old.body)).toBe(422);
      expect(JSON.stringify(old.body)).toMatch(/สร้าง tenant ใหม่/);
      expect(JSON.stringify(old.body)).toMatch(/create a new tenant/);
      // pack records without any recorded version (installed before versions were kept)
      await param(null);
      const legacy = await apply();
      expect(legacy.status, JSON.stringify(legacy.body)).toBe(422);
      expect(JSON.stringify(legacy.body)).toMatch(/create a new tenant/);
      // freshFrom itself is upgraded in place
      await param('1.1.0');
      expect((await apply()).status).toBe(200);
      expect(await value()).toBe('1.2.0');
      // A newer version can own different definitions. An older pack must leave its changes intact.
      await param('1.3.0');
      const db = (await app.get(EngineService).tenant(TENANT)).driver;
      await db.query({ text: 'UPDATE nx_menu SET name = $1 WHERE xml_id = $2', params: ['Newer orders menu', `pack_${ROLE_PACK}.menu_orders`] });
      const before = await menuTree('acct');
      expect(flat(before).map((menu) => menu.name)).toContain('Newer orders menu');
      const downgrade = await apply();
      expect(downgrade.status, JSON.stringify(downgrade.body)).toBe(422);
      expect(downgrade.body).toMatchObject({ error: { message: expect.stringContaining('cannot downgrade installed version 1.3.0') } });
      expect(await value()).toBe('1.3.0');
      expect(await menuTree('acct')).toEqual(before);
    });
  });
}
