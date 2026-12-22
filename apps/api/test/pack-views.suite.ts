/**
 * Pack `menu` actions with domain/context/viewTypes (P1) and the pack `view` step (P2). Inline packs are applied through
 * the service on a tenant with only the base module and one Studio model, so no starter pack is needed.
 */
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/engine/auth.service';
import { EngineService } from '../src/engine/engine.service';
import { PacksService, parseStarterPack, type PackResult } from '../src/engine/packs.service';

type Json = Record<string, unknown>;
interface Res { status: number; body: Json }
type Step = Record<string, unknown>;

export function packViewsSuite(pgUrl?: string): void {
  const TENANT = pgUrl ? `pviews_${Date.now().toString(36)}` : 'pviews';
  let app: INestApplication;
  let base: URL;
  let admin = '';
  let member = '';
  let adminId = 0;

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
  /** applies an inline pack as the administrator */
  async function applyPack(steps: Step[], name = 'viewtest'): Promise<PackResult> {
    const pack = parseStarterPack(JSON.stringify({ name, version: '1.0.0', title: 't', description: 'd', modules: ['base'], params: {}, steps }), 'inline.json');
    const engine = app.get(EngineService);
    return app.get(PacksService).apply(await engine.tenant(TENANT), () => engine.env(TENANT, adminId), pack, {});
  }
  const parse = (steps: Step[]) => parseStarterPack(JSON.stringify({ name: 'viewtest', version: '1.0.0', title: 't', description: 'd', modules: ['base'], params: {}, steps }), 'inline.json');
  const field = (name: string) => ({ tag: 'field', attrs: { name } });
  const view = (xmlId: string, type: string) => ((model: string) => call('GET', `ui/view/${model}/${type}`, undefined, xmlId));
  const arch = async (type: string, token: string) => (await ok('GET', `ui/view/x_book/${type}`, undefined, token)) as { xmlId: string | null; arch: { tag: string; children?: { tag: string; attrs?: Json; children?: unknown[] }[] }; fields: Record<string, unknown> };
  const names = (node: unknown): string[] => {
    const n = node as { tag: string; attrs?: { name?: string }; children?: unknown[] };
    return [...(n.tag === 'field' && n.attrs?.name ? [n.attrs.name] : []), ...(n.children ?? []).flatMap(names)];
  };
  void view;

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
    adminId = (await su.model('res.users').search([['login', '=', 'admin']])).ids[0]!;
    await su.model('res.users').create({ name: 'Mia Member', login: 'member', company_id: companyId, company_ids: [companyId], group_ids: [groupId] });
    const auth = app.get(AuthService);
    const login = async (l: string) => {
      const password = `${l}-views-password-unique`;
      await auth.provisionPassword(TENANT, l, password);
      const res = await call('POST', 'auth/login', { tenant: TENANT, login: l, password }, '');
      return (res.body as { accessToken: string }).accessToken;
    };
    // `call` sends an empty bearer for the login: use a plain fetch instead
    const plain = async (l: string) => {
      const password = `${l}-views-password-unique`;
      await auth.provisionPassword(TENANT, l, password);
      const r = await fetch(new URL('/api/auth/login', base), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: TENANT, login: l, password }) });
      return ((await r.json()) as { accessToken: string }).accessToken;
    };
    void login;
    admin = await plain('admin');
    member = await plain('member');
    await ok('POST', 'studio/model', { name: 'x_book', description: 'Book' });
    for (const [name, type, extra] of [['x_title', 'char', {}], ['x_price', 'float', {}], ['x_note', 'text', {}], ['x_date', 'date', {}], ['x_partner_id', 'many2one', { comodel: 'res.partner' }]] as const) {
      await ok('POST', 'studio/field', { model: 'x_book', name, type, ...extra });
    }
    await ok('POST', 'studio/field', { model: 'x_book', name: 'x_secret', type: 'integer', computeExpr: '1 + 1', groups: ['base.group_system'] });
    const [userGroup] = (await su.model('res.groups').search([['code', '=', 'base.group_user']])).ids;
    await su.model('ir.model.access').create({ name: 'x_book users', model_name: 'x_book', group_id: userGroup, perm_read: true, perm_write: true, perm_create: true });
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    vi.unstubAllEnvs();
  });

  describe(`pack actions and views (${pgUrl ? 'PostgreSQL' : 'PGlite'})`, { timeout: 60_000 }, () => {
    it('stores domain, context and view types on the action of a menu step and applies again without rewriting', async () => {
      const menu = {
        menu: {
          id: 'books', name: 'หนังสือ', model: 'x_book', groups: ['base.group_user'],
          domain: [['x_price', '>', 0]], context: { defaults: { x_price: 5 }, nx_page: 'books' }, viewTypes: ['list', 'form', 'kanban'],
        },
      };
      const first = await applyPack([menu]);
      expect(first.created.menus).toBe(1);
      const action = await ok('GET', 'ui/action/pack_viewtest.action_books', undefined, member);
      expect(action).toMatchObject({ model: 'x_book', viewTypes: ['list', 'form', 'kanban'], domain: [['x_price', '>', 0]], context: { defaults: { x_price: 5 }, nx_page: 'books' } });
      const again = await applyPack([menu]);
      expect(again).toMatchObject({ created: { menus: 0 }, updated: 0 });
      expect(again.unchanged).toBe(1);
      // a changed domain updates the action and the menu stays one
      const changed = await applyPack([{ menu: { ...menu.menu, domain: [['x_price', '>', 1]] } }]);
      expect(changed).toMatchObject({ created: { menus: 0 }, updated: 1 });
      expect((await ok('GET', 'ui/action/pack_viewtest.action_books', undefined, member)).domain).toEqual([['x_price', '>', 1]]);
      const tree = (await ok('GET', 'ui/menus', undefined, member)).menus as { name: string }[];
      expect(tree.filter((m) => m.name === 'หนังสือ')).toHaveLength(1);
    });

    it('refuses an action context with a key that is not defaults, lang or nx_*, a domain without a model and oversized data', () => {
      expect(() => parse([{ menu: { id: 'm1', name: 'x', model: 'x_book', context: { company_id: 1 } } }])).toThrow(/context key 'company_id'/);
      expect(() => parse([{ menu: { id: 'm2', name: 'x', model: 'x_book', context: { defaults: [1] } } }])).toThrow(/defaults must be an object/);
      expect(() => parse([{ menu: { id: 'm3', name: 'x', domain: [['x_price', '>', 0]] } }])).toThrow(/need a model/);
      expect(() => parse([{ menu: { id: 'm4', name: 'x', model: 'x_book', viewTypes: ['sheet'] } }])).toThrow();
      expect(() => parse([{ menu: { id: 'm5', name: 'x', model: 'x_book', context: { nx_big: 'x'.repeat(70_000) } } }])).toThrow(/too large/);
    });

    it('writes a view, serves it to a user and applies again without rewriting', async () => {
      const list = { view: { id: 'book_list', model: 'x_book', type: 'list', arch: { tag: 'list', children: [field('x_title'), field('x_price')] } } };
      const first = await applyPack([list]);
      expect(first.created.views).toBe(1);
      const served = await arch('list', member);
      expect(served.xmlId).toBe('pack_viewtest.view_book_list');
      expect(names(served.arch)).toEqual(['x_title', 'x_price']);
      expect(Object.keys(served.fields).sort()).toEqual(['x_price', 'x_title']);
      expect(await applyPack([list])).toMatchObject({ created: { views: 0 }, updated: 0, unchanged: 1 });
      const edited = { view: { ...list.view, arch: { tag: 'list', children: [field('x_title')] } } };
      expect(await applyPack([edited])).toMatchObject({ created: { views: 0 }, updated: 1 });
      expect(names((await arch('list', member)).arch)).toEqual(['x_title']);
    });

    it('refuses a view that names an unknown field, a bad group, an unknown model or both or neither of arch and inherit, in Thai', async () => {
      const bad = (id: string, over: Record<string, unknown>) => applyPack([{ view: { id, model: 'x_book', type: 'form', arch: { tag: 'form', children: [field('x_title')] }, ...over } }]);
      await expect(bad('v1', { arch: { tag: 'form', children: [field('x_nope')] } })).rejects.toThrow(/ไม่พบฟิลด์ 'x_nope' ในโมเดล 'x_book'/);
      await expect(bad('v2', { groups: ['base.no_such_group'] })).rejects.toThrow(/ไม่พบกลุ่ม 'base.no_such_group'/);
      await expect(bad('v3', { arch: { tag: 'form', children: [{ tag: 'sheet', attrs: { groups: 'base.group_user' }, children: [] }] } })).rejects.toThrow(/attrs.groups ต้องเป็นรายการรหัสกลุ่ม/);
      await expect(bad('v4', { model: 'x_missing' })).rejects.toThrow(/โมเดลที่ไม่รู้จัก 'x_missing'/);
      expect(() => parse([{ view: { id: 'v5', model: 'x_book', type: 'form' } }])).toThrow(/exactly one of arch or inherit/);
      expect(() => parse([{ view: { id: 'v6', model: 'x_book', type: 'form', arch: { tag: 'form' }, inherit: { from: 'a', patches: [{ target: 'form', position: 'inside' }] } } }])).toThrow(/exactly one of arch or inherit/);
      // a deeply nested or huge arch is refused
      let deep: Record<string, unknown> = { tag: 'group' };
      for (let i = 0; i < 20; i++) deep = { tag: 'group', children: [deep] };
      await expect(bad('v7', { arch: { tag: 'form', children: [deep] } })).rejects.toThrow(/ซ้อนลึกเกิน/);
    });

    it('serves the view of the group the user is in, lowest priority first, and a view for everybody to the rest', async () => {
      await applyPack([
        { view: { id: 'book_form_all', model: 'x_book', type: 'form', priority: 20, arch: { tag: 'form', children: [{ tag: 'sheet', children: [field('x_title'), field('x_price')] }] } } },
        { view: { id: 'book_form_admin', model: 'x_book', type: 'form', priority: 5, groups: ['base.group_system'], arch: { tag: 'form', children: [{ tag: 'sheet', children: [field('x_title'), field('x_price'), field('x_note')] }] } } },
      ]);
      expect((await arch('form', admin)).xmlId).toBe('pack_viewtest.view_book_form_admin');
      expect(names((await arch('form', admin)).arch)).toEqual(['x_title', 'x_price', 'x_note']);
      expect((await arch('form', member)).xmlId).toBe('pack_viewtest.view_book_form_all');
      expect(names((await arch('form', member)).arch)).toEqual(['x_title', 'x_price']);
    });

    it('leaves out a field a user may not see even when the view lists it', async () => {
      await applyPack([{ view: { id: 'book_search', model: 'x_book', type: 'search', arch: { tag: 'search', children: [field('x_title'), field('x_secret')] } } }]);
      expect(names((await arch('search', admin)).arch)).toEqual(['x_title', 'x_secret']);
      const served = await arch('search', member);
      expect(names(served.arch)).toEqual(['x_title']);
      expect(Object.keys(served.fields)).toEqual(['x_title']);
    });

    it('applies an inheriting view, refuses patches that do not fit and an unknown parent', async () => {
      await applyPack([{ view: { id: 'book_form_plus', model: 'x_book', type: 'form', inherit: { from: 'book_form_all', patches: [{ target: 'field[name=x_price]', position: 'after', node: field('x_note') }] } } }]);
      expect(names((await arch('form', member)).arch)).toEqual(['x_title', 'x_price', 'x_note']);
      await expect(applyPack([{ view: { id: 'book_form_bad', model: 'x_book', type: 'form', inherit: { from: 'book_form_all', patches: [{ target: 'field[name=x_gone]', position: 'after', node: field('x_note') }] } } }]))
        .rejects.toThrow(/do not apply/);
      await expect(applyPack([{ view: { id: 'book_form_orphan', model: 'x_book', type: 'form', inherit: { from: 'nope', patches: [{ target: 'form', position: 'inside', node: field('x_note') }] } } }]))
        .rejects.toThrow(/ไม่พบ view แม่ 'nope'/);
      await expect(applyPack([{ view: { id: 'book_form_field', model: 'x_book', type: 'form', inherit: { from: 'book_form_all', patches: [{ target: 'form', position: 'inside', node: field('x_missing') }] } } }]))
        .rejects.toThrow(/ไม่พบฟิลด์ 'x_missing'/);
    });

    it('serves Gantt and Map bindings and rolls back an invalid inheriting view', async () => {
      const served = async (type: string) => ok('GET', `ui/view/x_book/${type}`, undefined, member);
      await applyPack([
        { view: { id: 'timeline', model: 'x_book', type: 'gantt', arch: { tag: 'gantt', attrs: { date_start: 'x_date', date_stop: 'x_date' } } } },
        { view: { id: 'timeline_label', model: 'x_book', type: 'gantt', inherit: {
          from: 'timeline', patches: [{ target: 'gantt', position: 'attributes', attrs: { string: 'Book timeline' } }],
        } } },
        { view: { id: 'locations', model: 'x_book', type: 'map', arch: { tag: 'map', attrs: { res_partner: 'x_partner_id' } } } },
      ], 'advanced_specs');
      expect(await served('gantt')).toMatchObject({ arch: { attrs: { string: 'Book timeline' } }, fields: { x_date: { type: 'date' } } });
      expect(await served('map')).toMatchObject({ arch: { attrs: { res_partner: 'x_partner_id' } }, fields: { x_partner_id: { comodel: 'res.partner' } } });
      await expect(applyPack([{ view: {
        id: 'broken', model: 'x_book', type: 'gantt', inherit: { from: 'pack_advanced_specs.view_timeline_label', patches: [
          { target: 'gantt', position: 'attributes', attrs: { date_stop: null } },
        ] },
      } }], 'invalid_advanced')).rejects.toThrow(/date_start and date_stop/);
      await expect(applyPack([{ view: { id: 'broken', model: 'x_book', type: 'map', arch: { tag: 'map', attrs: { res_partner: 'x_date' } } } }], 'invalid_location'))
        .rejects.toThrow(/res_partner/);
      expect(await served('gantt')).toMatchObject({ arch: { attrs: { date_stop: 'x_date' } } });
    });

    it('checks the domain of a filter in a view, and a context nested too deeply in a pack menu', async () => {
      const search = (domain: unknown) => ({ view: { id: 'book_search_filter', model: 'x_book', type: 'search', arch: { tag: 'search', children: [field('x_title'), { tag: 'filter', attrs: { name: 'f', string: 'F', domain } }] } } });
      await expect(applyPack([search([['x_nope', '=', 1]])])).rejects.toThrow(/domain ไม่ถูกต้อง/);
      await expect(applyPack([search([['x_title', '~~', 'a']])])).rejects.toThrow(/domain ไม่ถูกต้อง/);
      expect((await applyPack([search([['x_price', '>', 0]])])).created.views).toBe(1);
      let modest: Record<string, unknown> = { leaf: 1 };
      for (let i = 0; i < 30; i++) modest = { next: modest };
      expect(() => parse([{ menu: { id: 'deep', name: 'x', model: 'x_book', context: { nx_deep: modest } } }])).toThrow(/nested too deeply/);
      expect(() => parse([{ menu: { id: 'deepd', name: 'x', model: 'x_book', domain: [[[[[[[[[['x_title', '=', 1]]]]]]]]]] } }])).toThrow(/nested too deeply/);
      await expect(applyPack([{ menu: { id: 'baddomain', name: 'x', model: 'x_book', domain: [['x_nope', '=', 1]] } }])).rejects.toThrow(/domain ไม่ถูกต้อง/);
    });
  });
}
