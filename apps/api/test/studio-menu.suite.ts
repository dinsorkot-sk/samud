/**
 * `POST /api/studio/menu` (U2): a Settings administrator gives a model created in Studio an app menu and window action so the
 * people of the tenant can open it. Nobody else may, module models are refused, the menu shows only to users who may read the
 * model, and posting again does not duplicate it.
 */
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/engine/auth.service';
import { EngineService } from '../src/engine/engine.service';

type Json = Record<string, unknown>;
interface Res { status: number; body: Json }
interface Menu { xmlId: string; name: string; action?: string; sequence: number; slug: string; children: Menu[] }

export function studioMenuSuite(pgUrl?: string): void {
  const TENANT = pgUrl ? `smenu_${Date.now().toString(36)}` : 'smenu';
  let app: INestApplication;
  let base: URL;
  let admin = '';
  let member = '';

  async function call(method: 'GET' | 'POST', path: string, body: unknown, token: string): Promise<Res> {
    const response = await fetch(new URL(`/api/${path}`, base), {
      method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : {}) as Json };
  }
  const ok = async (method: 'GET' | 'POST', path: string, body: unknown, token = admin) => {
    const res = await call(method, path, body, token);
    if (res.status !== 200) throw new Error(`${path}: HTTP ${res.status} ${JSON.stringify(res.body).slice(0, 400)}`);
    return res.body;
  };
  const flat = (menus: Menu[]): Menu[] => menus.flatMap((m) => [m, ...flat(m.children)]);
  const menusOf = async (token: string) => flat((await ok('GET', 'ui/menus', undefined, token)).menus as Menu[]);
  const client = (res: Res) => { expect(res.status, JSON.stringify(res.body)).toBeGreaterThanOrEqual(400); expect(res.status).toBeLessThan(500); };

  beforeAll(async () => {
    vi.stubEnv('NODE_ENV', 'production');
    if (pgUrl) { vi.stubEnv('SAMUD_DB', 'postgres'); vi.stubEnv('SAMUD_PG_URL', pgUrl); } else { vi.stubEnv('SAMUD_DB', 'pglite'); vi.stubEnv('SAMUD_DATA_DIR', ':memory:'); }
    vi.stubEnv('SAMUD_TENANTS', TENANT);
    vi.stubEnv('SAMUD_MODULES', 'base');
    app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
    await app.listen(0, '127.0.0.1');
    base = new URL(await app.getUrl());
    const su = (await app.get(EngineService).tenant(TENANT)).env({ uid: 1 });
    const [companyId] = (await su.model('res.company').search([], { limit: 1 })).ids;
    const [groupId] = (await su.model('res.groups').search([['code', '=', 'base.group_user']])).ids;
    await su.model('res.users').create({ name: 'Mia Member', login: 'member', company_id: companyId, company_ids: [companyId], group_ids: [groupId] });
    const auth = app.get(AuthService);
    const login = async (l: string) => {
      const password = `${l}-smenu-password-unique`;
      await auth.provisionPassword(TENANT, l, password);
      const r = await fetch(new URL('/api/auth/login', base), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: TENANT, login: l, password }) });
      return ((await r.json()) as { accessToken: string }).accessToken;
    };
    admin = await login('admin');
    member = await login('member');
    // x_book: everybody may use it; x_vault: Settings only
    for (const [name, description] of [['x_book', 'Book'], ['x_vault', 'Vault']] as const) {
      await ok('POST', 'studio/model', { name, description });
      await ok('POST', 'studio/field', { model: name, name: 'x_title', type: 'char' });
    }
    await ok('POST', 'model/ir.model.access/create', { values: { name: 'x_book users', model_name: 'x_book', group_id: groupId, perm_read: true, perm_write: true, perm_create: true } });
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    vi.unstubAllEnvs();
  });

  describe(`studio/menu (${pgUrl ? 'PostgreSQL' : 'PGlite'})`, { timeout: 60_000 }, () => {
    it('gives a Studio model an app menu and action that the people who may read it see', async () => {
      expect((await menusOf(member)).map((m) => m.name)).not.toContain('หนังสือ');
      const res = await ok('POST', 'studio/menu', { model: 'x_book', name: 'หนังสือ', groups: ['base.group_user'], sequence: 5 });
      expect(res).toMatchObject({ menu: 'studio.menu_app_x_book', action: 'studio.action_app_x_book', outcome: 'created' });
      const seen = (await menusOf(member)).find((m) => m.name === 'หนังสือ')!;
      expect(seen).toMatchObject({ xmlId: 'studio.menu_app_x_book', action: 'studio.action_app_x_book', sequence: 5 });
      expect(await ok('GET', 'ui/action/studio.action_app_x_book', undefined, member)).toMatchObject({ model: 'x_book', viewTypes: ['list', 'form'] });
    });

    it('posting again changes nothing, and a change updates the same menu instead of adding one', async () => {
      const same = await ok('POST', 'studio/menu', { model: 'x_book', name: 'หนังสือ', groups: ['base.group_user'], sequence: 5 });
      expect(same.outcome).toBe('unchanged');
      const renamed = await ok('POST', 'studio/menu', { model: 'x_book', name: 'คลังหนังสือ', groups: ['base.group_user'], sequence: 7, domain: [['x_title', '!=', false]], context: { nx_page: 'books' } });
      expect(renamed.outcome).toBe('updated');
      const books = (await menusOf(member)).filter((m) => m.xmlId === 'studio.menu_app_x_book');
      expect(books).toHaveLength(1);
      expect(books[0]).toMatchObject({ name: 'คลังหนังสือ', sequence: 7 });
      expect(await ok('GET', 'ui/action/studio.action_app_x_book', undefined, member)).toMatchObject({ domain: [['x_title', '!=', false]], context: { nx_page: 'books' } });
    });

    it('takes the name from the model description and nests under an existing menu, but never under itself', async () => {
      const res = await ok('POST', 'studio/menu', { model: 'x_vault', parent: 'studio.menu_app_x_book', groups: ['base.group_system'] });
      expect(res.outcome).toBe('created');
      const tree = (await ok('GET', 'ui/menus', undefined, admin)).menus as Menu[];
      const parent = tree.find((m) => m.xmlId === 'studio.menu_app_x_book')!;
      expect(parent.children.map((c) => c.name)).toEqual(['Vault']);
      // under itself, or under its own child: refused
      client(await call('POST', 'studio/menu', { model: 'x_book', parent: 'studio.menu_app_x_book' }, admin));
      client(await call('POST', 'studio/menu', { model: 'x_book', parent: 'studio.menu_app_x_vault' }, admin));
    });

    it('gives the menu a readable slug, takes a custom one, and refuses a slug a sibling already uses', async () => {
      const tree = (await ok('GET', 'ui/menus', undefined, admin)).menus as (Menu & { slug: string; children: (Menu & { slug: string })[] })[];
      const book = tree.find((m) => m.xmlId === 'studio.menu_app_x_book')!;
      expect(book.slug).toBe('book');
      expect(book.children.find((c) => c.xmlId === 'studio.menu_app_x_vault')?.slug).toBe('vault');
      expect((await ok('POST', 'studio/menu', { model: 'x_vault', parent: 'studio.menu_app_x_book', groups: ['base.group_system'], slug: 'safe' })).outcome).toBe('updated');
      const again = (await ok('GET', 'ui/menus', undefined, admin)).menus as typeof tree;
      expect(again.find((m) => m.xmlId === 'studio.menu_app_x_book')!.children.find((c) => c.xmlId === 'studio.menu_app_x_vault')?.slug).toBe('safe');
      // malformed, reserved, or already taken at the same level
      client(await call('POST', 'studio/menu', { model: 'x_vault', parent: 'studio.menu_app_x_book', slug: 'Bad Slug' }, admin));
      client(await call('POST', 'studio/menu', { model: 'x_vault', parent: 'studio.menu_app_x_book', slug: 'new' }, admin));
      await ok('POST', 'studio/menu', { model: 'x_vault', parent: 'studio.menu_app_x_book', groups: ['base.group_system'] });
      client(await call('POST', 'studio/menu', { model: 'x_book', slug: 'settings' }, admin));
    });

    it('is for Settings administrators only: every other user is refused and nothing is created', async () => {
      const before = (await menusOf(admin)).length;
      const res = await call('POST', 'studio/menu', { model: 'x_vault', name: 'Vault' }, member);
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect((await call('POST', 'studio/menu', { model: 'x_vault', name: 'Vault' }, '')).status).toBe(401);
      expect((await menusOf(admin)).length).toBe(before);
    });

    it('hides the menu from users who may not read the model, even when its groups include them', async () => {
      await ok('POST', 'studio/menu', { model: 'x_vault', name: 'ตู้นิรภัย', parent: 'studio.menu_app_x_book', groups: ['base.group_system'] });
      expect((await menusOf(admin)).map((m) => m.name)).toContain('ตู้นิรภัย');
      expect((await menusOf(member)).map((m) => m.name)).not.toContain('ตู้นิรภัย');
    });

    it('refuses module models, protected models, unknown models, groups and parents, and a context with keys it does not allow', async () => {
      for (const model of ['res.partner', 'res.users', 'ir.button']) client(await call('POST', 'studio/menu', { model, name: 'x' }, admin));
      client(await call('POST', 'studio/menu', { model: 'x_missing', name: 'x' }, admin));
      const group = await call('POST', 'studio/menu', { model: 'x_book', groups: ['base.no_such_group'] }, admin);
      client(group);
      expect(JSON.stringify(group.body)).toMatch(/ไม่พบกลุ่ม/);
      const parent = await call('POST', 'studio/menu', { model: 'x_book', parent: 'studio.menu_nope' }, admin);
      client(parent);
      expect(JSON.stringify(parent.body)).toMatch(/ไม่พบเมนูแม่/);
      client(await call('POST', 'studio/menu', { model: 'x_book', context: { company_id: 1 } }, admin));
      client(await call('POST', 'studio/menu', { model: 'x_book', viewTypes: ['sheet'] }, admin));
      client(await call('POST', 'studio/menu', { model: 'x_book', extra: true }, admin));
    });

    it('checks the domain of a menu against the model and refuses deeply nested context or domain without a server error', async () => {
      // a domain that names a field the model does not have, or an operator that does not exist, is refused when the menu is made
      const unknownField = await call('POST', 'studio/menu', { model: 'x_book', domain: [['x_nope', '=', 1]] }, admin);
      client(unknownField);
      expect(unknownField.status).toBe(422);
      expect(JSON.stringify(unknownField.body)).toMatch(/domain ไม่ถูกต้อง/);
      const badOperator = await call('POST', 'studio/menu', { model: 'x_book', domain: [['x_title', '~~', 'a']] }, admin);
      client(badOperator);
      expect(JSON.stringify(badOperator.body)).toMatch(/domain ไม่ถูกต้อง/);
      // a good one still goes through
      expect((await call('POST', 'studio/menu', { model: 'x_book', name: 'คลังหนังสือ', groups: ['base.group_user'], sequence: 7, domain: [['x_title', 'ilike', 'a']] }, admin)).status).toBe(200);
      // nesting: a modest one is refused by the depth limit, a hostile one (thousands of levels) never becomes a 500
      let modest: Record<string, unknown> = { leaf: 1 };
      for (let i = 0; i < 30; i++) modest = { next: modest };
      const deep = await call('POST', 'studio/menu', { model: 'x_book', context: { nx_deep: modest } }, admin);
      client(deep);
      expect(JSON.stringify(deep.body)).toMatch(/nested too deeply/);
      client(await call('POST', 'studio/menu', { model: 'x_book', domain: [[[[[[[[[['x_title', '=', 1]]]]]]]]]] }, admin));
      const hostile = await fetch(new URL('/api/studio/menu', base), {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${admin}` },
        body: `{"model":"x_book","context":{"nx_deep":${'{"a":'.repeat(3000)}1${'}'.repeat(3000)}}}`,
      });
      expect(hostile.status).toBeGreaterThanOrEqual(400);
      expect(hostile.status).toBeLessThan(500);
    });
  });
}
