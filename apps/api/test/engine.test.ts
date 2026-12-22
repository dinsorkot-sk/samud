import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ButtonService, MailThreadService, ServerActionService } from '@samud/engine';
import { errorResponseSchema, TENANT_HEADER, UID_HEADER } from '@samud/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { EngineService } from '../src/engine/engine.service';
import { ReportPdfService } from '../src/engine/report-pdf.service';

let app: INestApplication;
let base: URL;
let admin: number;
let bob: number;

const call = async (method: 'GET' | 'POST', path: string, uid: number | null, body?: unknown, tenant = 't1') => {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (uid !== null) {
    headers[TENANT_HEADER] = tenant;
    headers[UID_HEADER] = String(uid);
  }
  const res = await fetch(new URL(path, base), { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};
const post = (path: string, uid: number | null, body: unknown = {}, tenant?: string) => call('POST', path, uid, body, tenant);
const errorType = (b: Record<string, unknown>) => errorResponseSchema.parse(b).error.type;

beforeAll(async () => {
  vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
  vi.stubEnv('SAMUD_TENANTS', 't1');
  vi.stubEnv('SAMUD_MODULES', 'base');
  vi.stubEnv('SAMUD_DEV_AUTH', '1');
  app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  await app.listen(0, '127.0.0.1');
  base = new URL(await app.getUrl());
  const su = (await app.get(EngineService).tenant('t1')).env({ uid: 1 });
  [admin] = (await su.model('res.users').search([['login', '=', 'admin']])).ids;
}, 60_000);

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
});

describe('authentication (development headers)', () => {
  it('rejects missing headers, the superuser id, unknown users and unknown tenants', async () => {
    expect((await post('/api/model/res.users/search_read', null)).status).toBe(401);
    expect((await post('/api/model/res.users/search_read', 1)).status).toBe(403);
    expect((await post('/api/model/res.users/search_read', 99_999)).status).toBe(403);
    const other = await post('/api/model/res.users/search_read', admin, {}, 'nope');
    expect(other.status).toBe(403);
    expect(errorType(other.body)).toBe('access');
  });

  it('requires a valid bearer credential when Authorization is present', async () => {
    const response = await fetch(new URL('/api/model/res.company/search_read', base), {
      method: 'POST',
      headers: { 'content-type': 'application/json', [TENANT_HEADER]: 't1', [UID_HEADER]: String(admin), authorization: 'Bearer invalid' },
      body: '{}',
    });
    expect(response.status).toBe(401);
  });
});

describe('model RPC', () => {
  it('admin manages users; data comes back with length for paging', async () => {
    const groups = await post('/api/model/res.groups/search_read', admin, { domain: [['code', '=', 'base.group_user']], fields: ['code'] });
    expect(groups.status).toBe(200);
    const gid = (groups.body.records as { id: number }[])[0].id;
    const company = (await post('/api/model/res.company/search_read', admin, { fields: ['name'] })).body.records as { id: number }[];
    const created = await post('/api/model/res.users/create', admin, {
      values: { name: 'Bob', login: 'bob', company_id: company[0].id, group_ids: [gid] },
    });
    expect(created.status).toBe(200);
    [bob] = created.body.ids as number[];
    const page = await post('/api/model/res.users/search_read', admin, { fields: ['login'], limit: 1, order: 'login asc' });
    expect(page.body).toMatchObject({ records: [{ login: 'admin' }], length: 2 });
  });

  it('enforces engine access for normal users', async () => {
    const denied = await post('/api/model/res.company/create', bob, { values: { name: 'X' } });
    expect(denied.status).toBe(403);
    expect(errorType(denied.body)).toBe('access');
    const esc = await post('/api/model/res.users/write', bob, { ids: [bob], values: { group_ids: [1] } });
    expect(esc.status).toBe(403);
    expect((await post('/api/model/res.users/write', bob, { ids: [bob], values: { name: 'Bobby' } })).status).toBe(200);
    expect((await post('/api/model/res.users/write', bob, { ids: [admin], values: { name: 'x' } })).status).toBe(403);
  });

  it('review regressions: self-write limits, prototype methods, internal tables, error text, bounds', async () => {
    const login = await post('/api/model/res.users/write', bob, { ids: [bob], values: { login: 'admin2' } });
    expect([login.status, errorType(login.body)]).toEqual([403, 'access']);
    expect((await post('/api/model/res.users/write', bob, { ids: [bob], values: { active: false } })).status).toBe(403);
    const view = await call('GET', '/api/ui/view/res.users/form', bob);
    expect((view.body.fields as Record<string, { readonly: boolean }>).login.readonly).toBe(true);
    for (const m of ['constructor', 'toString', 'hasOwnProperty']) {
      expect((await post(`/api/model/res.users/call/${m}`, admin, {})).status).toBe(400);
    }
    expect((await post('/api/model/nx_access/search_read', admin, {})).status).toBe(400);
    expect((await post('/api/model/nx_rule/search_read', admin, {})).status).toBe(400);
    const dup = await post('/api/model/res.users/write', admin, { ids: [bob], values: { login: 'admin' } });
    expect(dup.status).toBe(422);
    expect(errorResponseSchema.parse(dup.body).error.message).toBe('Duplicate value for a unique field (login)');
    const big = await post('/api/model/res.users/search_read', admin, { domain: [['id', 'in', Array.from({ length: 5000 }, (_, i) => i + 1)]] });
    expect(big.status).toBe(400);
    expect((await post('/api/model/res.users/search_read', admin, { offset: 10_000_000 })).status).toBe(400);
  });

  it('maps validation, missing records, malformed requests and unknown methods', async () => {
    const v = await post('/api/model/res.company/create', admin, { values: { name: '' } });
    expect([v.status, errorType(v.body)]).toEqual([422, 'validation']);
    const m = await post('/api/model/res.company/read', admin, { ids: [987_654] });
    expect([m.status, errorType(m.body)]).toEqual([404, 'missing']);
    const b = await post('/api/model/res.company/search_read', admin, { limit: 5000 });
    expect([b.status, errorType(b.body)]).toEqual([400, 'bad_request']);
    const d = await post('/api/model/res.company/search_read', admin, { domain: [['id', '>', 0], '!'] });
    expect(d.status).toBe(400);
    expect((await post('/api/model/res.company/call/drop_everything', admin, {})).status).toBe(400);
    expect((await post('/api/model/no.such/search_read', admin, {})).status).toBe(400);
  });

  it('write, onchange and unlink round-trip', async () => {
    const [cid] = (await post('/api/model/res.company/create', admin, { values: { name: 'Branch' } })).body.ids as number[];
    expect((await post('/api/model/res.company/write', admin, { ids: [cid], values: { name: 'Branch 2' } })).status).toBe(200);
    expect((await post('/api/model/res.company/read', admin, { ids: [cid], fields: ['name'] })).body.records).toEqual([{ id: cid, name: 'Branch 2' }]);
    expect((await post('/api/model/res.company/onchange', admin, { values: { name: 'a' }, field: 'name' })).body).toEqual({ value: {} });
    expect((await post('/api/model/res.company/unlink', admin, { ids: [cid] })).status).toBe(200);
    expect((await post('/api/model/res.company/search_count', admin, { domain: [['id', '=', cid]] })).body).toEqual({ count: 0 });
  });

  it('serves ORM metadata, context defaults, display names, grouped reads and copies', async () => {
    const defaults = await post('/api/model/res.company/default_get', admin, {
      fields: ['name'], context: { defaults: { name: 'Team T16' } },
    });
    expect(defaults).toEqual({ status: 200, body: { values: { name: 'Team T16' } } });
    const created = await post('/api/model/res.company/create', admin, {
      values: {}, context: { defaults: { name: 'Team T16' } },
    });
    expect(created.status).toBe(200);
    const [id] = created.body.ids as number[];
    const copied = await post('/api/model/res.company/copy', admin, { id, defaults: { name: 'Team T16 Copy' } });
    expect(copied.status).toBe(200);
    const [copyId] = copied.body.ids as number[];
    expect(copyId).not.toBe(id);
    expect(await post('/api/model/res.company/name_search', admin, { name: 'Team T16' })).toMatchObject({
      status: 200, body: { records: expect.arrayContaining([
        { id, display_name: 'Team T16' }, { id: copyId, display_name: 'Team T16 Copy' },
      ]) },
    });
    expect(await post('/api/model/res.company/read_group', admin, {
      groupBy: ['name'], domain: [['id', 'in', [id, copyId]]], aggregates: [{ field: 'id', op: 'count' }],
    })).toMatchObject({
      status: 200, body: { groups: expect.arrayContaining([
        { name: 'Team T16', __count: 1, id_count: 1 }, { name: 'Team T16 Copy', __count: 1, id_count: 1 },
      ]) },
    });
    expect(await post('/api/model/res.company/read_group', admin, {
      domain: [['id', 'in', [id, copyId]]],
    })).toEqual({ status: 200, body: { groups: [{ __count: 2 }] } });
    const metadata = await post('/api/model/res.users/fields_get', bob, { fields: ['name', 'group_ids'] });
    expect(metadata).toMatchObject({ status: 200, body: { fields: { name: { type: 'char' } } } });
    expect(metadata.body.fields).not.toHaveProperty('group_ids');
    expect((await post('/api/model/res.company/read_group', admin, {
      aggregates: [{ field: 'id', op: 'median' }],
    })).status).toBe(400);
    expect((await post('/api/model/res.company/default_get', admin, {
      fields: ['name'], context: { uid: 1 },
    })).status).toBe(400);
    expect((await post('/api/model/res.company/copy', bob, { id })).status).toBe(403);
    expect((await post('/api/model/res.users/read_group', bob, {
      aggregates: [{ field: 'group_ids', op: 'count' }],
    })).status).toBe(403);
  });

  it('keeps archived rows out of search and count unless requested', async () => {
    expect((await post('/api/model/res.users/write', admin, { ids: [bob], values: { active: false } })).status).toBe(200);
    try {
      const query = { domain: [['id', '=', bob]], fields: ['display_name'] };
      expect(await post('/api/model/res.users/search_read', admin, query)).toEqual({
        status: 200, body: { records: [], length: 0 },
      });
      expect(await post('/api/model/res.users/search_read', admin, { ...query, context: { activeTest: false } })).toEqual({
        status: 200, body: { records: [{ id: bob, display_name: 'Bobby' }], length: 1 },
      });
      expect(await post('/api/model/res.users/read', admin, { ids: [bob], fields: ['active'] })).toEqual({
        status: 200, body: { records: [{ id: bob, active: false }] },
      });
      expect((await post('/api/model/res.users/search_count', admin, { domain: [['id', '=', bob], '!'] })).status).toBe(400);
    } finally {
      expect((await post('/api/model/res.users/write', admin, { ids: [bob], values: { active: true } })).status).toBe(200);
    }
  });
});

describe('UI metadata', () => {
  it('serves per-user menus and generated views', async () => {
    const adminMenus = await call('GET', '/api/ui/menus', admin);
    expect(adminMenus.status).toBe(200);
    const tree = (adminMenus.body.menus as { name: string; children: { name: string }[] }[]).map((m) => [m.name, m.children.map((c) => c.name)]);
    expect(tree).toEqual([['Settings', ['Users', 'Groups', 'Companies', 'Technical']]]);
    expect((await call('GET', '/api/ui/menus', bob)).body.menus).toEqual([]); // Settings is for base.group_system
    const view = await call('GET', '/api/ui/view/res.users/form', bob);
    expect(view.status).toBe(200);
    expect(Object.keys(view.body.fields as object)).not.toContain('group_ids'); // restricted field hidden
    expect((await call('GET', '/api/ui/view/res.users/nonsense', admin)).status).toBe(400);
  });
});

describe('no-code Studio', () => {
  it('persists NX-Expr hooks and uses them through model RPC', async () => {
    const model = 'x_expr_task';
    expect((await post('/api/studio/model', admin, { name: model })).status).toBe(200);
    expect((await post('/api/studio/field', admin, {
      model, name: 'x_qty', type: 'integer', defaultExpr: '2 + 1',
    })).status).toBe(200);
    expect((await post('/api/studio/field', admin, { model, name: 'x_note', type: 'char' })).status).toBe(200);
    expect(await post(`/api/model/${model}/default_get`, admin, { fields: ['x_qty'] })).toEqual({
      status: 200, body: { values: { x_qty: 3 } },
    });
    const created = await post(`/api/model/${model}/create`, admin, { values: {} });
    expect(created.status).toBe(200);
    const [id] = created.body.ids as number[];

    expect((await post('/api/studio/field', admin, {
      model, name: 'x_double', type: 'integer', computeExpr: 'record.x_qty * 2', store: true,
    })).status).toBe(200);
    const read = () => post(`/api/model/${model}/read`, admin, { ids: [id], fields: ['x_qty', 'x_double'] });
    expect(await read()).toEqual({ status: 200, body: { records: [{ id, x_qty: 3, x_double: 6 }] } });

    const expressions = {
      model,
      onchange: { x_qty: '[["x_note", "qty=" + record.x_qty]]' },
      constraints: [{ name: 'positive_qty', expression: 'record.x_qty > 0', message: 'Quantity must be positive' }],
    };
    expect((await post('/api/studio/expressions', bob, expressions)).status).toBe(403);
    expect((await post('/api/studio/expressions', admin, expressions)).status).toBe(200);
    expect(await post(`/api/model/${model}/onchange`, admin, { field: 'x_qty', values: { x_qty: 4 } })).toEqual({
      status: 200, body: { value: { x_note: 'qty=4' } },
    });
    expect((await post(`/api/model/${model}/write`, admin, { ids: [id], values: { x_qty: 4 } })).status).toBe(200);
    expect(await post(`/api/model/${model}/write`, admin, { ids: [id], values: { x_qty: 0 } })).toMatchObject({
      status: 422, body: { error: { message: 'Quantity must be positive' } },
    });
    expect(await read()).toEqual({ status: 200, body: { records: [{ id, x_qty: 4, x_double: 8 }] } });
    expect((await post('/api/studio/expressions', admin, {
      model,
      onchange: { x_qty: '[["x_note", "qty=" + record.x_qty], ["x_double", record.x_qty * 2]]' },
    })).status).toBe(200);
    expect(await post(`/api/model/${model}/onchange`, admin, { field: 'x_qty', values: { x_qty: 5 } })).toEqual({
      status: 200, body: { value: { x_note: 'qty=5', x_double: 10 } },
    });
    expect(await read()).toEqual({ status: 200, body: { records: [{ id, x_qty: 4, x_double: 8 }] } });
    expect((await post('/api/studio/field', admin, { model, name: 'x_locked', type: 'char', readonly: true })).status).toBe(200);
    expect((await post('/api/studio/expressions', admin, {
      model,
      onchange: { x_note: '[["x_locked", record.x_note]]' },
    })).status).toBe(200);
    expect(await post(`/api/model/${model}/onchange`, admin, { field: 'x_note', values: { x_note: 'abc' } })).toMatchObject({
      status: 422, body: { error: { message: `Onchange cannot update read-only field '${model}.x_locked'` } },
    });
    expect((await post('/api/studio/field', admin, {
      model, name: 'x_invalid', type: 'integer', defaultExpr: '2 +',
    })).status).toBe(422);
    expect((await post('/api/studio/field', admin, {
      model, name: 'x_bad_value', type: 'integer', computeExpr: '"not an integer"', store: true,
    })).status).toBe(422);
    const fields = await post(`/api/model/${model}/fields_get`, admin);
    expect(fields.body.fields).not.toHaveProperty('x_bad_value');
  }, 30_000);

  it('limits Studio to Settings admins and creates a model, field, and view usable by the generic API', async () => {
    const denied = await call('GET', '/api/studio/models', bob);
    expect([denied.status, errorType(denied.body)]).toEqual([403, 'access']);

    const created = await post('/api/studio/model', admin, { name: 'x_studio_task', description: 'Tasks' });
    expect(created.status).toBe(200);
    expect(await post('/api/studio/field', admin, {
      model: 'x_studio_task', name: 'x_title', type: 'char', label: 'Title', translate: true,
    })).toMatchObject({ status: 200, body: { field: 'x_title' } });
    expect(await post('/api/studio/field', admin, {
      model: 'x_studio_task', name: 'x_cost', type: 'float', digits: [9, 2], copy: false, aggregator: 'sum',
    })).toMatchObject({ status: 200 });
    expect(await post('/api/studio/field', admin, {
      model: 'x_studio_task', name: 'x_required', type: 'char', required: true, default: 'draft',
    })).toMatchObject({ status: 200 });
    const studioModels = await call('GET', '/api/studio/models', admin);
    expect(studioModels.body.models).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: 'x_studio_task',
        fields: expect.arrayContaining([
          expect.objectContaining({ name: 'x_cost', digits: [9, 2], copy: false, aggregator: 'sum' }),
          expect.objectContaining({ name: 'x_required', required: true }),
        ]),
      }),
    ]));
    const view = await post('/api/studio/view', admin, {
      model: 'x_studio_task', name: 'x_task_list', type: 'list',
      arch: { tag: 'list', children: [{ tag: 'field', attrs: { name: 'x_title' } }] },
    });
    expect(view).toMatchObject({ status: 200, body: { xmlId: 'studio.x_task_list' } });
    const duplicate = await post('/api/studio/view', admin, {
      model: 'x_studio_task', name: 'x_second_list', type: 'list',
      arch: { tag: 'list', children: [{ tag: 'field', attrs: { name: 'x_title' } }] },
    });
    expect([duplicate.status, errorType(duplicate.body)]).toEqual([422, 'validation']);
    const generated = await call('GET', '/api/ui/view/x_studio_task/list', admin);
    expect(generated.body).toMatchObject({ xmlId: 'studio.x_task_list' });
    const [id] = (await post('/api/model/x_studio_task/create', admin, { values: { x_title: 'Draft' } })).body.ids as number[];
    // request languages must be active (T25)
    expect((await post('/api/model/x_studio_task/write', admin, {
      ids: [id], values: { x_title: 'ร่าง' }, context: { lang: 'th_TH' },
    })).status).toBe(422);
    const thai = await post('/api/model/res.lang/search_read', admin, {
      domain: [['code', '=', 'th_TH']], fields: ['id'], context: { activeTest: false },
    });
    const thaiId = (thai.body.records as { id: number }[])[0]!.id;
    expect((await post(`/api/model/res.lang/call/action_activate`, admin, { ids: [thaiId] })).status).toBe(200);
    expect(await post('/api/model/x_studio_task/write', admin, {
      ids: [id], values: { x_title: 'ร่าง' }, context: { lang: 'th_TH' },
    })).toEqual({ status: 200, body: { ok: true } });
    expect(await post('/api/model/x_studio_task/read', admin, {
      ids: [id], fields: ['x_title'], context: { lang: 'th_TH' },
    })).toEqual({ status: 200, body: { records: [{ id, x_title: 'ร่าง' }] } });
    expect((await post('/api/model/x_studio_task/read', admin, { ids: [id], fields: ['x_title'] })).body.records)
      .toEqual([{ id, x_title: 'Draft' }]);
    expect((await post('/api/model/x_studio_task/read', admin, {
      ids: [id], fields: ['x_title'], context: { lang: 'a'.repeat(33) },
    })).status).toBe(400);
  }, 30_000);

  it('rejects malformed Studio views without storing them and checks tenant access', async () => {
    const invalid = await post('/api/studio/view', admin, {
      model: 'x_studio_task', name: 'x_invalid', type: 'list',
      arch: { tag: 'list', children: [{ tag: 'field', attrs: { name: 'missing' } }] },
    });
    expect([invalid.status, errorType(invalid.body)]).toEqual([422, 'validation']);
    const unchanged = await call('GET', '/api/ui/view/x_studio_task/list', admin);
    expect(unchanged.body).toMatchObject({ xmlId: 'studio.x_task_list' });
    expect(await post('/api/studio/model', admin, { name: 'x_other' }, 'unknown')).toMatchObject({ status: 403 });
  });
});

describe('Studio draft / publish / rollback revisions', () => {
  it('isolates draft edits from active runtime, allows replacing primary views in draft, and supports rollback', async () => {
    const rev1Draft = await post('/api/studio/revisions/draft', admin, { summary: 'v1' });
    expect(rev1Draft.status).toBe(200);
    const rev1Id = (rev1Draft.body.revision as { id: number }).id;

    expect((await post('/api/studio/model', admin, { name: 'x_rev_item', description: 'Rev Item', revisionId: rev1Id })).status).toBe(200);
    expect((await post('/api/studio/field', admin, { model: 'x_rev_item', name: 'x_label', type: 'char', revisionId: rev1Id })).status).toBe(200);
    expect((await post('/api/studio/view', admin, {
      model: 'x_rev_item', name: 'x_rev_list_v1', type: 'list', revisionId: rev1Id,
      arch: { tag: 'list', children: [{ tag: 'field', attrs: { name: 'x_label' } }] },
    })).status).toBe(200);

    // Active runtime does not see the draft model yet
    expect((await post('/api/model/x_rev_item/search_read', admin, {})).status).toBe(400);

    // Publish v1
    const pub1 = await post(`/api/studio/revisions/${rev1Id}/publish`, admin, {});
    expect(pub1.status).toBe(200);
    const created = await post('/api/model/x_rev_item/create', admin, { values: { x_label: 'First' } });
    expect(created.status).toBe(200);
    expect((await call('GET', '/api/ui/view/x_rev_item/list', admin)).body).toMatchObject({ xmlId: 'studio.x_rev_list_v1' });

    // Start v2 draft: add field and replace primary list view in draft
    const rev2Draft = await post('/api/studio/revisions/draft', admin, { summary: 'v2' });
    expect(rev2Draft.status).toBe(200);
    const rev2Id = (rev2Draft.body.revision as { id: number }).id;
    expect((await post('/api/studio/field', admin, { model: 'x_rev_item', name: 'x_extra', type: 'char', revisionId: rev2Id })).status).toBe(200);
    expect((await post('/api/studio/view', admin, {
      model: 'x_rev_item', name: 'x_rev_list_v2', type: 'list', revisionId: rev2Id,
      arch: { tag: 'list', children: [{ tag: 'field', attrs: { name: 'x_label' } }, { tag: 'field', attrs: { name: 'x_extra' } }] },
    })).status).toBe(200);

    // While v2 is still a draft, active runtime keeps v1 view and fields
    expect((await call('GET', '/api/ui/view/x_rev_item/list', admin)).body).toMatchObject({ xmlId: 'studio.x_rev_list_v1' });
    expect((await post('/api/model/x_rev_item/fields_get', admin)).body.fields).not.toHaveProperty('x_extra');

    // A failed publish (e.g. invalid view in a separate discarded draft) leaves v1 intact
    const badView = await post('/api/studio/view', admin, {
      model: 'x_rev_item', name: 'x_rev_bad', type: 'list', revisionId: rev2Id,
      arch: { tag: 'list', children: [{ tag: 'field', attrs: { name: 'x_nope' } }] },
    });
    expect(badView.status).toBe(422);
    expect((await post('/api/model/x_rev_item/search_read', admin, {})).status).toBe(200);

    // Publish v2
    expect((await post(`/api/studio/revisions/${rev2Id}/publish`, admin, {})).status).toBe(200);
    expect((await call('GET', '/api/ui/view/x_rev_item/list', admin)).body).toMatchObject({ xmlId: 'studio.x_rev_list_v2' });
    expect((await post('/api/model/x_rev_item/fields_get', admin)).body.fields).toHaveProperty('x_extra');

    // Rollback to v1 without confirmDestructive is refused (422) because it drops x_extra
    const rbDenied = await post(`/api/studio/revisions/${rev1Id}/rollback`, admin, {});
    expect(rbDenied.status).toBe(422);

    // Rollback with confirmDestructive: true succeeds and restores v1 view
    const rbOk = await post(`/api/studio/revisions/${rev1Id}/rollback`, admin, { confirmDestructive: true });
    expect(rbOk.status).toBe(200);
    expect((await call('GET', '/api/ui/view/x_rev_item/list', admin)).body).toMatchObject({ xmlId: 'studio.x_rev_list_v1' });
    expect((await post('/api/model/x_rev_item/fields_get', admin)).body.fields).not.toHaveProperty('x_extra');
  }, 30_000);

  it('records live Studio field and view edits as new active revisions', async () => {
    const model = 'x_live_revision';
    expect((await post('/api/studio/model', admin, { name: model })).status).toBe(200);
    expect((await post('/api/studio/field', admin, { model, name: 'x_title', type: 'char' })).status).toBe(200);
    const activeRevision = async () => (await call('GET', '/api/studio/revisions', admin)).body.activeRevisionId as number;

    const draft = await post('/api/studio/revisions/draft', admin, { summary: 'stale live edits' });
    const draftId = (draft.body.revision as { id: number }).id;
    const beforeFieldEdit = await activeRevision();
    expect((await post('/api/studio/field', admin, { model, name: 'x_live_field', type: 'char' })).status).toBe(200);
    const afterFieldEdit = await activeRevision();
    expect(afterFieldEdit).not.toBe(beforeFieldEdit);

    expect((await post('/api/studio/view', admin, {
      model, name: 'x_live_list', type: 'list',
      arch: { tag: 'list', children: [{ tag: 'field', attrs: { name: 'x_title' } }] },
    })).status).toBe(200);
    expect(await activeRevision()).not.toBe(afterFieldEdit);
    expect((await post(`/api/studio/revisions/${draftId}/publish`, admin, {})).status).toBe(409);
    expect((await post(`/api/studio/revisions/${draftId}/discard`, admin)).status).toBe(200);
  }, 30_000);

  it('allows one2many fields that target models and inverse fields staged in the same draft', async () => {
    const draft = await post('/api/studio/revisions/draft', admin, { summary: 'draft relations' });
    const revisionId = (draft.body.revision as { id: number }).id;
    expect((await post('/api/studio/model', admin, { name: 'x_draft_parent', revisionId })).status).toBe(200);
    expect((await post('/api/studio/model', admin, { name: 'x_draft_child', revisionId })).status).toBe(200);
    expect((await post('/api/studio/field', admin, {
      model: 'x_draft_child', name: 'x_parent_id', type: 'many2one', comodel: 'x_draft_parent', revisionId,
    })).status).toBe(200);
    expect((await post('/api/studio/field', admin, {
      model: 'x_draft_parent', name: 'x_child_ids', type: 'one2many',
      comodel: 'x_draft_child', inverseName: 'x_parent_id', revisionId,
    })).status).toBe(200);
    expect((await post(`/api/studio/revisions/${revisionId}/discard`, admin)).status).toBe(200);
  }, 30_000);

  it('publishes a core-only approval model with NUMERIC float storage, rejects stale drafts with HTTP 409, and rolls back', async () => {
    const handle = await app.get(EngineService).tenant('t1');
    const draft = await post('/api/studio/revisions/draft', admin, { summary: 'approval v1' });
    expect(draft.status).toBe(200);
    const revisionId = (draft.body.revision as { id: number }).id;
    expect((await post('/api/studio/model', admin, { name: 'x_approval_request', description: 'คำขออนุมัติ', revisionId })).status).toBe(200);
    expect((await post('/api/studio/field', admin, { model: 'x_approval_request', name: 'x_name', type: 'char', revisionId })).status).toBe(200);
    expect((await post('/api/studio/field', admin, { model: 'x_approval_request', name: 'x_amount', type: 'float', revisionId })).status).toBe(200);
    expect((await post('/api/studio/view', admin, {
      model: 'x_approval_request', name: 'x_approval_list_v1', type: 'list', revisionId,
      arch: { tag: 'list', children: [{ tag: 'field', attrs: { name: 'x_name' } }, { tag: 'field', attrs: { name: 'x_amount' } }] },
    })).status).toBe(200);
    expect((await post('/api/model/x_approval_request/search_read', admin, {})).status).toBe(400);
    expect((await post('/api/model/x_approval_request/search_read', bob, {})).status).toBe(400);
    const published = await post(`/api/studio/revisions/${revisionId}/publish`, admin, {});
    expect(published.status).toBe(200);
    expect((await call('GET', '/api/ui/view/x_approval_request/list', admin)).body).toMatchObject({ xmlId: 'studio.x_approval_list_v1' });

    const created = await post('/api/model/x_approval_request/create', admin, { values: { x_name: 'Request A', x_amount: 19.75 }, idempotency_key: 'approval-create-1' });
    expect(created.status).toBe(200);
    const [recordId] = created.body.ids as number[];
    expect(await post('/api/model/x_approval_request/create', admin, { values: { x_name: 'Request A', x_amount: 19.75 }, idempotency_key: 'approval-create-1' }))
      .toEqual(created);
    expect((await post('/api/model/x_approval_request/create', admin, {
      values: { x_name: 'Different Request', x_amount: 19.75 }, idempotency_key: 'approval-create-1',
    })).status).toBe(422);
    const read = await post('/api/model/x_approval_request/read', admin, { ids: [recordId], fields: ['x_name', 'x_amount'] });
    expect(read.body.records).toEqual([{ id: recordId, x_name: 'Request A', x_amount: 19.75 }]);
    const sqlType = await handle.driver.query<{ data_type: string }>(
      { text: "SELECT data_type FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'x_approval_request' AND column_name = 'x_amount'", params: [] },
    );
    expect(sqlType[0]?.data_type).toBe('numeric');

    const concurrentPayload = { values: { x_name: 'Concurrent Request', x_amount: 20 }, idempotency_key: 'approval-create-concurrent' };
    const concurrent = await Promise.all([
      post('/api/model/x_approval_request/create', admin, concurrentPayload),
      post('/api/model/x_approval_request/create', admin, concurrentPayload),
    ]);
    expect(concurrent.map((response) => response.status)).toEqual([200, 200]);
    expect(concurrent[0]).toEqual(concurrent[1]);
    expect((await post('/api/model/x_approval_request/search_count', admin, {
      domain: [['x_name', '=', 'Concurrent Request']],
    })).body.count).toBe(1);

    const stale = await post('/api/studio/revisions/draft', admin, { summary: 'stale' });
    const staleId = (stale.body.revision as { id: number }).id;
    // Simulate another publisher winning after this draft was based on the old active revision.
    await handle.driver.query({ text: 'UPDATE nx_metadata_revision SET base_revision_id = -1 WHERE id = $1', params: [staleId] });
    const conflict = await post(`/api/studio/revisions/${staleId}/publish`, admin, {});
    expect(conflict.status).toBe(409);
    expect((await post('/api/model/x_approval_request/read', admin, { ids: [recordId], fields: ['x_amount'] })).body.records)
      .toEqual([{ id: recordId, x_amount: 19.75 }]);

    // A draft that fails full validation must leave the active v1 model available.
    await handle.driver.query({ text: 'UPDATE nx_metadata_revision SET base_revision_id = $1 WHERE id = $2', params: [revisionId, staleId] });
    const draftView = await post('/api/studio/view', admin, {
      model: 'x_approval_request', name: 'x_approval_v2', type: 'list', revisionId: staleId,
      arch: { tag: 'list', children: [{ tag: 'field', attrs: { name: 'x_name' } }] },
    });
    expect(draftView.status).toBe(200);
    const [draftRow] = await handle.driver.query<{ snapshot: { views: {
      xml_id: string; model: string; type: string; arch: unknown;
      module?: string; priority?: number; inherit_from?: string | null; patches?: unknown; groups?: string[];
    }[] } }>(
      { text: 'SELECT snapshot FROM nx_metadata_revision WHERE id = $1', params: [staleId] },
    );
    const invalidSnapshot = draftRow!.snapshot;
    invalidSnapshot.views.push({
      module: 'studio',
      xml_id: 'studio.x_approval_invalid_form',
      model: 'x_approval_request',
      type: 'form',
      priority: 16,
      arch: { tag: 'form', children: [{ tag: 'field', attrs: { name: 'x_missing' } }] },
      inherit_from: null,
      patches: null,
      groups: [],
    });
    await handle.driver.query({ text: 'UPDATE nx_metadata_revision SET snapshot = $1::jsonb WHERE id = $2', params: [JSON.stringify(invalidSnapshot), staleId] });
    expect((await post(`/api/studio/revisions/${staleId}/publish`, admin, {})).status).toBe(422);
    expect((await post('/api/model/x_approval_request/search_read', admin, {})).status).toBe(200);

    const rollback = await post(`/api/studio/revisions/${revisionId}/rollback`, admin, {});
    expect(rollback.status).toBe(200);
    expect((await call('GET', '/api/ui/view/x_approval_request/list', admin)).body).toMatchObject({ xmlId: 'studio.x_approval_list_v1' });
  }, 30_000);

  it('retries a deadlock wrapped as a recordset concurrency error', async () => {
    const model = 'x_deadlock_retry';
    expect((await post('/api/studio/model', admin, { name: model })).status).toBe(200);
    expect((await post('/api/studio/field', admin, { model, name: 'x_name', type: 'char' })).status).toBe(200);
    const handle = await app.get(EngineService).tenant('t1');
    const driver = handle.driver;
    const query = driver.query.bind(driver);
    let injected = false;
    driver.query = async (sql) => {
      if (!injected && sql.text.includes(`INSERT INTO "${model}"`)) {
        injected = true;
        throw Object.assign(new Error('simulated deadlock'), { code: '40P01' });
      }
      return query(sql);
    };
    let response: Awaited<ReturnType<typeof post>>;
    try {
      response = await post(`/api/model/${model}/create`, admin, {
        values: { x_name: 'Retry me' }, idempotency_key: 'deadlock-retry',
      });
    } finally {
      driver.query = query;
    }
    expect(injected).toBe(true);
    expect(response!.status).toBe(200);
    expect((await post(`/api/model/${model}/search_count`, admin, { domain: [['x_name', '=', 'Retry me']] })).body.count).toBe(1);
  }, 30_000);

  it('runs send_mail and report server actions using base module models', async () => {
    const handle = await app.get(EngineService).tenant('t1');
    const env = handle.env({ uid: admin });
    const [recordId] = (await env.model('res.company').create({ name: 'Approval Action Target' })).ids;
    const [templateId] = (await env.model('mail.template').create({
      name: 'Approval notice', model_name: 'res.company', subject: 'Approved {{ name }}',
      body_html: '<p>{{ name }}</p>', email_to: "'admin@example.test'",
    })).ids;
    const [reportId] = (await env.model('ir.actions.report').create({
      name: 'Approval report', model_name: 'res.company', body_html: '<h1>{{ name }}</h1>',
    })).ids;
    const actions = new ServerActionService(env);
    await env.model('ir.actions.server').create({
      key: 'approval.send_mail', name: 'Approval email', model_name: 'res.company', type: 'send_mail', template_ref: String(templateId),
    });
    await env.model('ir.actions.server').create({
      key: 'approval.report', name: 'Approval report', model_name: 'res.company', type: 'report', report_ref: String(reportId), report_format: 'html',
    });
    const messageIds = await actions.run('approval.send_mail', { model: 'res.company', ids: [recordId] });
    expect(messageIds).toEqual([expect.any(Number)]);
    const sentMessageIds = messageIds as number[];
    const messages = await new MailThreadService(env).messages('res.company', recordId);
    expect(messages).toEqual(expect.arrayContaining([expect.objectContaining({
      id: sentMessageIds[0], subject: 'Approved Approval Action Target', body: '<p>Approval Action Target</p>', message_type: 'email',
    })]));
    expect(await actions.run('approval.report', { model: 'res.company', ids: [recordId] })).toEqual([{
      res_id: recordId, format: 'html', contentType: 'text/html', content: '<h1>Approval Action Target</h1>',
    }]);

    const button = new ButtonService(env);
    await button.define({ model: 'res.company', action: 'approval.report' });
    const [otherRecordId] = (await env.model('res.company').create({ name: 'Another Approval Target' })).ids;
    const once = await post('/api/model/res.company/button', admin, { ids: [recordId], action: 'approval.report', idempotency_key: 'approval-button-1' });
    expect(once.status).toBe(200);
    const replay = await post('/api/model/res.company/button', admin, { ids: [recordId], action: 'approval.report', idempotency_key: 'approval-button-1' });
    expect(replay).toEqual(once);
    expect((await post('/api/model/res.company/button', admin, { ids: [otherRecordId], action: 'approval.report', idempotency_key: 'approval-button-1' })).status).toBe(422);

    await env.model('ir.actions.server').create([
      { key: 'approval.mail_template', name: 'Queue approval email', model_name: 'res.company', type: 'mail_template', template_ref: String(templateId) },
      { key: 'approval.report_pdf', name: 'Approval PDF report', model_name: 'res.company', type: 'report', report_ref: String(reportId), report_format: 'pdf' },
    ]);
    await button.define({ model: 'res.company', action: 'approval.mail_template' });
    await button.define({ model: 'res.company', action: 'approval.report_pdf' });

    const queuedRes = await post('/api/model/res.company/button', admin, { ids: [recordId], action: 'approval.mail_template', idempotency_key: 'approval-mail-tpl-1' });
    expect(queuedRes.status).toBe(200);
    expect(queuedRes.body.result).toEqual([expect.any(Number)]);
    const queuedId = (queuedRes.body.result as number[])[0]!;
    const outbox = await handle.driver.query<{ message_id: number; subject: string; state: string }>({
      text: `SELECT message_id, subject, state FROM nx_mail_outgoing WHERE message_id = $1`,
      params: [queuedId],
    });
    expect(outbox).toEqual([{ message_id: queuedId, subject: 'Approved Approval Action Target', state: 'pending' }]);

    const pdfSpy = vi.spyOn(app.get(ReportPdfService), 'render').mockResolvedValue(new TextEncoder().encode('%PDF-1.7\n% stub\n%%EOF\n'));
    try {
      const pdfBtn = await post('/api/model/res.company/button', admin, { ids: [recordId], action: 'approval.report_pdf', idempotency_key: 'approval-pdf-1' });
      expect(pdfBtn.status).toBe(200);
      expect(pdfBtn.body.result).toEqual([{
        res_id: recordId,
        format: 'pdf',
        contentType: 'application/pdf',
        content: expect.any(String),
      }]);
      const pdfPrefix = Buffer.from((pdfBtn.body.result as Array<{ content: string }>)[0]!.content, 'base64').subarray(0, 5).toString('ascii');
      expect(pdfPrefix).toBe('%PDF-');
    } finally {
      pdfSpy.mockRestore();
    }
  }, 30_000);
});
