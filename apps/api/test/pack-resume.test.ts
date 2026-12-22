import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ConfigParameterService, ExternalIdService, ValidationError, type TenantHandle } from '@samud/engine';
import { TENANT_HEADER, UID_HEADER } from '@samud/shared';
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { EngineService } from '../src/engine/engine.service';
import { PacksService, parseStarterPack, type StarterPack } from '../src/engine/packs.service';

const pgUrl = inject('pgUrl' as never) as string | null | undefined;
const tenant = pgUrl ? `pack-resume-${process.pid}` : 'pack-resume';
let app: INestApplication;
let base: URL;
let handle: TenantHandle;
let admin: number;
let companies: number[];
let service: PacksService;

const modelOf = (name: string) => `x_${name}`;
const versionKey = (name: string) => `pack.${name}.version`;
const root = () => handle.env({ uid: 1 });
const config = () => new ConfigParameterService(root());
const xmlIds = () => new ExternalIdService(root());

function fixture(name: string, opts: { perCompany?: boolean; extra?: unknown[] } = {}): StarterPack {
  const model = modelOf(name);
  return parseStarterPack(JSON.stringify({
    name, version: '1.2.0', freshFrom: '1.1.0', title: 'Resume fixture', description: 'Retry a pack', modules: ['base'],
    params: opts.perCompany ? { company: { model: 'res.company', label: 'Company' } } : {},
    steps: [
      { model: { name: model } },
      { field: { model, name: 'x_name', type: 'char' } },
      { record: { id: 'seed', model, values: { x_name: 'Seed' }, noupdate: true, perCompany: opts.perCompany } },
      { menu: { id: 'open', slug: name.replace(/_/g, '-'), name: 'Open', model, parent: 'base.menu_settings' } },
      { view: { id: 'list', model, type: 'list', arch: { tag: 'list', children: [{ tag: 'field', attrs: { name: 'x_name' } }] } } },
      ...(opts.extra ?? []),
    ],
  }), `${name}.json`);
}

async function apply(pack: StarterPack, company?: number) {
  const response = await fetch(new URL(`/api/packs/${pack.name}/apply`, base), {
    method: 'POST',
    headers: { 'content-type': 'application/json', [TENANT_HEADER]: tenant, [UID_HEADER]: String(admin) },
    body: JSON.stringify({ params: company === undefined ? {} : { company } }),
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

async function state(name: string) {
  const model = modelOf(name);
  const module = `pack_${name}`;
  const db = handle.driver;
  return {
    model: (await db.query<{ id: number }>({ text: 'SELECT id FROM nx_model WHERE name = $1', params: [model] })).map(({ id }) => id),
    field: (await db.query<{ id: number }>({ text: "SELECT id FROM nx_field WHERE model = $1 AND name = 'x_name'", params: [model] })).map(({ id }) => id),
    record: await xmlIds().lookup(module, 'seed'),
    menu: await db.query({ text: 'SELECT xml_id, action FROM nx_menu WHERE module = $1', params: [module] }),
    action: await db.query({ text: 'SELECT xml_id FROM nx_action WHERE module = $1', params: [module] }),
    view: await db.query({ text: 'SELECT xml_id FROM nx_view WHERE module = $1', params: [module] }),
  };
}

beforeAll(async () => {
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('SAMUD_DB', pgUrl ? 'postgres' : 'pglite');
  if (pgUrl) vi.stubEnv('SAMUD_PG_URL', pgUrl);
  vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
  vi.stubEnv('SAMUD_TENANTS', tenant);
  vi.stubEnv('SAMUD_MODULES', 'base');
  vi.stubEnv('SAMUD_DEV_AUTH', '1');
  app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  await app.listen(0, '127.0.0.1');
  base = new URL(await app.getUrl());
  handle = await app.get(EngineService).tenant(tenant);
  service = app.get(PacksService);
  [admin] = (await root().model('res.users').search([['login', '=', 'admin']])).ids;
  const [first] = (await root().model('res.company').search([], { limit: 1 })).ids;
  const [second] = (await root().model('res.company').create({ name: 'Second company' })).ids;
  companies = [first, second];
  await root().model('res.users').browse(admin).write({ company_ids: companies });
}, 60_000);

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
});

describe('pack apply retry', { timeout: 30_000 }, () => {
  it.each([
    { name: 'after_model', table: 'nx_field', steps: 1, label: 'field' },
    { name: 'after_field', table: 'nx_model_data', steps: 2, label: 'record seed' },
    { name: 'after_record', table: 'nx_menu', steps: 3, label: 'menu open' },
    { name: 'after_menu', table: 'nx_view', steps: 4, label: 'view list' },
  ])('preserves committed ids and resumes $name', async ({ name, table, steps, label }) => {
    const pack = fixture(name);
    const load = vi.spyOn(service, 'load').mockResolvedValue(pack);
    const original = handle.driver.query.bind(handle.driver);
    const fail = vi.spyOn(handle.driver, 'query').mockImplementation((sql) => {
      if (sql.text.includes(`INSERT INTO ${table} (`) && (sql.params[0] === `pack_${name}` || sql.params[0] === modelOf(name))) {
        return Promise.reject(steps === 4 ? new Error('injected private detail') : new ValidationError('injected step failure'));
      }
      return original(sql);
    });
    try {
      const failed = await apply(pack);
      expect(failed.status).toBe(steps === 4 ? 500 : 422);
      expect(failed.body).toMatchObject({ error: { type: steps === 4 ? 'internal' : 'validation', message: expect.stringContaining(`step ${steps + 1} (${label}`) } });
      expect(failed.body).toMatchObject({ error: { message: expect.stringContaining(`completed steps 1-${steps} of 5`) } });
      expect(JSON.stringify(failed.body)).not.toContain('injected private detail');
      fail.mockRestore();

      const before = await state(name);
      expect(before.model).toHaveLength(1);
      expect(before.field).toHaveLength(steps >= 2 ? 1 : 0);
      expect(Boolean(before.record)).toBe(steps >= 3);
      expect(await root().model(modelOf(name)).searchCount([])).toBe(steps >= 3 ? 1 : 0);
      expect(before.menu).toHaveLength(steps >= 4 ? 1 : 0);
      expect(before.action).toHaveLength(steps >= 4 ? 1 : 0);
      expect(before.view).toHaveLength(0);
      expect(await config().get(versionKey(name))).toBe(pack.version);
      if (before.record) await root().model(modelOf(name)).browse(before.record.resId).write({ x_name: 'Edited locally' });

      const retried = await apply(pack);
      expect(retried.status, JSON.stringify(retried.body)).toBe(200);
      const after = await state(name);
      expect(after.model).toEqual(before.model);
      expect(after.field).toHaveLength(1);
      if (before.field.length) expect(after.field).toEqual(before.field);
      expect(after.menu).toHaveLength(1);
      expect(after.action).toHaveLength(1);
      expect(after.view).toHaveLength(1);
      if (before.record) expect(after.record).toEqual(before.record);
      if (before.menu.length) expect(after.menu).toEqual(before.menu);
      expect(await root().model(modelOf(name)).searchRead([], ['x_name'])).toEqual([
        { id: after.record?.resId, x_name: before.record ? 'Edited locally' : 'Seed' },
      ]);
    } finally {
      fail.mockRestore();
      load.mockRestore();
    }
  });

  it.each([
    { name: 'bad_ref', step: { record: { id: 'bad', model: 'x_bad_ref', values: { x_name: { $ref: 'missing' } } } }, cause: /unknown reference/ },
    { name: 'bad_view', step: { view: { id: 'bad', model: 'x_bad_view', type: 'list', arch: { tag: 'list', children: [{ tag: 'field', attrs: { name: 'missing' } }] } } }, cause: /unknown field/ },
    { name: 'bad_patch', step: { view: { id: 'bad', model: 'x_bad_patch', type: 'list', inherit: { from: 'list', patches: [{ target: 'field[name=x_name]', position: 'attributes', attrs: { name: 'missing' } }] } } }, cause: /unknown field/ },
    { name: 'bad_parent', step: { menu: { id: 'bad', name: 'Bad', parent: 'missing' } }, cause: /unknown parent/ },
    { name: 'bad_slug', step: { menu: { id: 'bad', slug: 'bad-slug', name: 'Bad', parent: 'base.menu_settings' } }, cause: /already used/ },
  ])('rejects $name before any pack mutations', async ({ name, step, cause }) => {
    const pack = fixture(name, { extra: [step] });
    const load = vi.spyOn(service, 'load').mockResolvedValue(pack);
    try {
      const result = await apply(pack);
      expect(result.status).toBe(422);
      expect(result.body).toMatchObject({ error: { message: expect.stringMatching(cause) } });
      expect(result.body).toMatchObject({ error: { message: expect.stringContaining('preflight step 6') } });
      expect(await state(name)).toEqual({ model: [], field: [], record: undefined, menu: [], action: [], view: [] });
      expect(await config().get(versionKey(name))).toBeNull();
    } finally { load.mockRestore(); }
  });

  it('keeps stable per-company ids and serializes concurrent applies', async () => {
    const name = 'per_company_retry';
    const pack = fixture(name, { perCompany: true, extra: [{
      record: { id: 'linked', model: modelOf(name), perCompany: true, values: { x_name: { $jsonText: { $ref: 'seed' } } } },
    }] });
    const load = vi.spyOn(service, 'load').mockResolvedValue(pack);
    const lookup = (company: number, id: string) => xmlIds().lookup(`pack_${name}_c${company}`, id);
    try {
      const [one, another, two] = await Promise.all([apply(pack, companies[0]), apply(pack, companies[0]), apply(pack, companies[1])]);
      expect([one, another, two].map(({ status }) => status), JSON.stringify([one, another, two])).toEqual([200, 200, 200]);
      expect([one, another].map(({ body }) => (body.created as { records: number }).records).sort()).toEqual([0, 2]);
      const first = await lookup(companies[0], 'seed');
      const second = await lookup(companies[1], 'seed');
      expect(first?.resId).toBeTypeOf('number');
      expect(second?.resId).toBeTypeOf('number');
      expect(first?.resId).not.toBe(second?.resId);
      for (const [company, seed] of [[companies[0], first], [companies[1], second]] as const) {
        const linked = await lookup(company, 'linked');
        expect(await root().model(modelOf(name)).browse(linked!.resId).read(['x_name'])).toEqual([{ id: linked!.resId, x_name: String(seed!.resId) }]);
        expect((await apply(pack, company)).body).toMatchObject({ created: { records: 0 }, updated: 0 });
        expect(await lookup(company, 'seed')).toEqual(seed);
        expect(await lookup(company, 'linked')).toEqual(linked);
      }
      expect(await root().model(modelOf(name)).searchCount([])).toBe(4);
    } finally { load.mockRestore(); }
  });

  it('honors the minimum version on retry and never downgrades the recorded version', async () => {
    const pack = fixture('resume_version');
    const load = vi.spyOn(service, 'load').mockResolvedValue(pack);
    try {
      await config().set(versionKey(pack.name), '1.0.0');
      expect((await apply(pack)).status).toBe(422);
      expect((await state(pack.name)).model).toEqual([]);
      await config().set(versionKey(pack.name), '1.1.0');
      expect((await apply(pack)).status).toBe(200);
      expect(await config().get(versionKey(pack.name))).toBe('1.2.0');
      await config().set(versionKey(pack.name), '1.3.0');
      const before = await state(pack.name);
      const outdated = await apply(pack);
      expect(outdated.status).toBe(422);
      expect(outdated.body).toMatchObject({ error: { message: expect.stringContaining('cannot downgrade installed version 1.3.0') } });
      expect(await config().get(versionKey(pack.name))).toBe('1.3.0');
      expect(await state(pack.name)).toEqual(before);
    } finally { load.mockRestore(); }
  });

  it('reserves an upgrade version on partial apply and refuses writing with the previous pack', async () => {
    const old = fixture('partial_upgrade');
    const newer = { ...old, version: '1.3.0' };
    const load = vi.spyOn(service, 'load').mockResolvedValue(newer);
    const original = handle.driver.query.bind(handle.driver);
    const fail = vi.spyOn(handle.driver, 'query').mockImplementation((sql) => {
      if (sql.text.includes('INSERT INTO nx_view (') && sql.params[0] === `pack_${old.name}`) {
        return Promise.reject(new ValidationError('injected upgrade failure'));
      }
      return original(sql);
    });
    try {
      await config().set(versionKey(old.name), old.version);
      expect((await apply(newer)).status).toBe(422);
      expect(await config().get(versionKey(old.name))).toBe(newer.version);
      const partial = await state(old.name);
      expect(partial.record?.resId).toBeTypeOf('number');
      expect(partial.view).toEqual([]);
      fail.mockRestore();
      load.mockResolvedValue(old);
      expect((await apply(old)).status).toBe(422);
      expect(await state(old.name)).toEqual(partial);
      load.mockResolvedValue(newer);
      expect((await apply(newer)).status).toBe(200);
      expect((await state(old.name)).record).toEqual(partial.record);
    } finally {
      fail.mockRestore();
      load.mockRestore();
    }
  });

  it.each(['record', 'update', 'nested update'])('rejects inline child creation in a %s step before writes', async (operation) => {
    const name = 'inline_child_' + operation.replace(' ', '_');
    const model = modelOf(name);
    const create = { op: 'create', values: { x_name: 'Anonymous child' } };
    const pack = fixture(name, { extra: [
      { field: { model, name: 'x_parent', type: 'many2one', comodel: model } },
      { field: { model, name: 'x_children', type: 'one2many', comodel: model, inverseName: 'x_parent' } },
      operation === 'record'
        ? { record: { id: 'forbidden', model, values: { x_children: [create] } } }
        : { update: { model, target: { $ref: 'seed' }, values: {
          x_children: [operation === 'update' ? create : { op: 'update', id: { $ref: 'seed' }, values: { x_children: [create] } }],
        } } },
    ] });
    const load = vi.spyOn(service, 'load').mockResolvedValue(pack);
    try {
      const result = await apply(pack);
      expect(result.status).toBe(422);
      expect(result.body).toMatchObject({ error: { message: expect.stringMatching(/preflight step 8.*child as a pack record with an external ID/) } });
      expect((await state(name)).model).toEqual([]);
      expect(await config().get(versionKey(name))).toBeNull();
    } finally { load.mockRestore(); }
  });

  it('reuses the external ID of a relational child committed before failure', async () => {
    const name = 'stable_child';
    const model = modelOf(name);
    const pack = fixture(name, { extra: [
      { field: { model, name: 'x_parent', type: 'many2one', comodel: model } },
      { field: { model, name: 'x_children', type: 'one2many', comodel: model, inverseName: 'x_parent' } },
      { record: { id: 'child', model, values: { x_name: 'Child', x_parent: { $ref: 'seed' } } } },
      { menu: { id: 'child_list', name: 'Children', model, parent: 'base.menu_settings' } },
    ] });
    const load = vi.spyOn(service, 'load').mockResolvedValue(pack);
    const original = handle.driver.query.bind(handle.driver);
    const fail = vi.spyOn(handle.driver, 'query').mockImplementation((sql) =>
      sql.text.includes('INSERT INTO nx_menu (') && sql.params.includes(`pack_${name}.menu_child_list`)
        ? Promise.reject(new ValidationError('injected failure after child commit'))
        : original(sql));
    try {
      const failed = await apply(pack);
      expect(failed.status).toBe(422);
      expect(failed.body).toMatchObject({ error: { message: expect.stringContaining('completed steps 1-8 of 9') } });
      const seed = await xmlIds().lookup(`pack_${name}`, 'seed');
      const child = await xmlIds().lookup(`pack_${name}`, 'child');
      expect(child?.resId).toBeTypeOf('number');
      fail.mockRestore();
      expect((await apply(pack)).status).toBe(200);
      expect(await xmlIds().lookup(`pack_${name}`, 'child')).toEqual(child);
      expect(await root().model(model).searchRead([['x_parent', '=', seed!.resId]], ['x_name'])).toEqual([
        { id: child!.resId, x_name: 'Child' },
      ]);
    } finally {
      fail.mockRestore();
      load.mockRestore();
    }
  });

  it.each([
    { op: 'delete', type: 'one2many', step: 'record' },
    { op: 'unlink', type: 'one2many', step: 'nested update' },
    { op: 'delete', type: 'many2many', step: 'update' },
    { op: 'unlink', type: 'many2many', step: 'update' },
  ])('rejects $op on $type in a $step before writes', async ({ op, type, step }) => {
    const name = `forbidden_${type}_${op}`;
    const model = modelOf(name);
    const child = `${model}_child`;
    const target = { $ref: 'seed' };
    const command = { op, id: target };
    const before = await state(name);
    const schema = type === 'one2many'
      ? [
          { field: { model, name: 'x_parent', type: 'many2one', comodel: model } },
          { field: { model, name: 'x_items', type, comodel: model, inverseName: 'x_parent' } },
        ]
      : [{ model: { name: child } }, { field: { model, name: 'x_items', type, comodel: child } }];
    const values = { x_items: [step === 'nested update' ? { op: 'update', id: target, values: { x_items: [command] } } : command] };
    const pack = fixture(name, { extra: [...schema, step === 'record'
      ? { record: { id: 'forbidden', model, values } }
      : { update: { model, target, values } },
    ] });
    const load = vi.spyOn(service, 'load').mockResolvedValue(pack);
    try {
      const result = await apply(pack);
      expect(result.status).toBe(422);
      expect(result.body).toMatchObject({
        error: { message: expect.stringContaining(`cannot use a ${op} command in a replayable step; use the final list of related IDs`) },
      });
      expect(await state(name)).toEqual(before);
      expect(await config().get(versionKey(name))).toBeNull();
    } finally { load.mockRestore(); }
  });

  it.each([
    { name: 'retry_detaches_child', required: false },
    { name: 'retry_deletes_child', required: true },
  ])('retries a destination ID list after $name', async ({ name, required }) => {
    const model = modelOf(name);
    const child = `${model}_child`;
    const basePack = fixture(name, { extra: [
      { model: { name: child } },
      { field: { model: child, name: 'x_parent', type: 'many2one', comodel: model, required } },
      { field: { model, name: 'x_children', type: 'one2many', comodel: child, inverseName: 'x_parent' } },
    ] });
    const load = vi.spyOn(service, 'load').mockResolvedValue(basePack);
    const original = handle.driver.query.bind(handle.driver);
    try {
      const setup = await apply(basePack);
      expect(setup.status, JSON.stringify(setup.body)).toBe(200);
      const seed = await xmlIds().lookup(`pack_${name}`, 'seed');
      expect(seed?.resId).toBeTypeOf('number');
      const parent = seed!.resId;
      const children = root().model(child);
      const [keep, drop] = (await children.create([{ x_parent: parent }, { x_parent: parent }])).ids;
      await xmlIds().bind(`pack_${name}`, 'keep_child', child, keep);
      const pack: StarterPack = { ...basePack, steps: [...basePack.steps,
        { update: { model, target: { $ref: 'seed' }, values: { x_children: [{ $ref: 'keep_child' }] } } },
        { menu: { id: 'retry', slug: name.replace(/_/g, '-') + '-retry', name: 'Retry', model, parent: 'base.menu_settings' } },
      ] };
      load.mockResolvedValue(pack);
      const fail = vi.spyOn(handle.driver, 'query').mockImplementation((sql) =>
        sql.text.includes('INSERT INTO nx_menu (') && sql.params.includes(`pack_${name}.menu_retry`)
          ? Promise.reject(new ValidationError('injected failure after assigning child IDs'))
          : original(sql));
      try {
        const failed = await apply(pack);
        expect(failed.status, JSON.stringify(failed.body)).toBe(422);
        expect(failed.body).toMatchObject({ error: { message: expect.stringContaining('completed steps 1-9 of 10') } });
      } finally { fail.mockRestore(); }

      const attached = async () => (await children.search([['x_parent', '=', parent]])).ids;
      expect(await attached()).toEqual([keep]);
      const remaining = async () => (await children.search([['id', '=', drop]])).ids;
      expect(await remaining()).toEqual(required ? [] : [drop]);
      const retry = await apply(pack);
      expect(retry.status, JSON.stringify(retry.body)).toBe(200);
      expect(retry.body).toMatchObject({ updated: 0, created: { records: 0, menus: 1 } });
      expect(await attached()).toEqual([keep]);
      expect(await remaining()).toEqual(required ? [] : [drop]);
    } finally { load.mockRestore(); }
  });

  it('keeps existing company IDs and rejects a pack with the colliding reserved suffix', async () => {
    const name = 'namespace_owner';
    const model = modelOf(name);
    const pack = fixture(name, { perCompany: true });
    const load = vi.spyOn(service, 'load').mockResolvedValue(pack);
    try {
      expect((await apply(pack, companies[0])).status).toBe(200);
      const namespace = `pack_${name}_c${companies[0]}`;
      const original = await xmlIds().lookup(namespace, 'seed');
      expect(original?.model).toBe(model);
      const collision = { ...pack, name: `${name}_c${companies[0]}` };
      expect(() => parseStarterPack(JSON.stringify(collision), 'collision.json')).toThrow(/reserved company suffix/);
      load.mockResolvedValue(collision);
      expect((await apply(collision, companies[0])).status).toBe(422);
      expect(await config().get(versionKey(collision.name))).toBeNull();
      load.mockResolvedValue(pack);
      expect((await apply(pack, companies[0])).status).toBe(200);
      expect(await xmlIds().lookup(namespace, 'seed')).toEqual(original);
    } finally { load.mockRestore(); }
  });

  it('validates $search using staged computed search and company-dependent fields', async () => {
    const name = 'search_domain';
    const model = modelOf(name);
    const pack = fixture(name, { extra: [
      { field: { model, name: 'x_search_name', type: 'char', computeExpr: 'x_name', depends: ['x_name'], searchExpr: { '=': "[['x_name', '=', value]]" } } },
      { field: { model, name: 'x_company_score', type: 'integer', companyDependent: true, default: 0 } },
      { update: { model, target: { $ref: 'seed' }, values: { x_company_score: 7 } } },
      { record: { id: 'found', model, values: {
        x_name: { $jsonText: { $search: { model, domain: [['x_search_name', '=', 'Seed'], ['x_company_score', '=', 7]] } } },
      } } },
    ] });
    const load = vi.spyOn(service, 'load').mockResolvedValue(pack);
    try {
      const result = await apply(pack);
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      const seed = await xmlIds().lookup(`pack_${name}`, 'seed');
      const found = await xmlIds().lookup(`pack_${name}`, 'found');
      expect(await root().model(model).browse(found!.resId).read(['x_name'])).toMatchObject([{ x_name: String(seed!.resId) }]);
    } finally { load.mockRestore(); }
  });

  it.skipIf(!pgUrl)('serializes two PostgreSQL workers across commits and checks the version after waiting', async () => {
    const old = fixture('pg_pack_lock');
    const newer = { ...old, version: '1.3.0' };
    const second = await NestFactory.createApplicationContext(AppModule, { logger: false, abortOnError: false });
    let releaseStep!: () => void;
    const stepReleased = new Promise<void>((resolve) => { releaseStep = resolve; });
    let reachedStep!: () => void;
    const stepReached = new Promise<void>((resolve) => { reachedStep = resolve; });
    const original = handle.driver.query.bind(handle.driver);
    const fail = vi.spyOn(handle.driver, 'query').mockImplementation(async (sql) => {
      if (sql.text.includes('INSERT INTO nx_view (') && sql.params[0] === `pack_${old.name}`) {
        reachedStep();
        await stepReleased;
      }
      return original(sql);
    });
    let inflight: Promise<unknown>[] = [];
    try {
      const secondHandle = await second.get(EngineService).tenant(tenant);
      const applyNewer = service.apply(handle, async () => handle.env({ uid: admin }), newer, {});
      inflight = [applyNewer];
      await Promise.race([stepReached, applyNewer]);
      const applyOlder = second.get(PacksService).apply(secondHandle, async () => secondHandle.env({ uid: admin }), old, {});
      const rejected = expect(applyOlder).rejects.toThrow('cannot downgrade installed version 1.3.0');
      inflight.push(rejected);
      await vi.waitFor(async () => {
        const [row] = await handle.driver.query<{ waiting: boolean }>({
          text: "SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())) AS waiting",
          params: [],
        });
        expect(row?.waiting).toBe(true);
      }, { timeout: 5_000 });
      expect((await state(old.name)).record?.resId).toBeTypeOf('number');
      releaseStep();
      await applyNewer;
      await rejected;
      expect(await config().get(versionKey(old.name))).toBe(newer.version);
    } finally {
      releaseStep();
      await Promise.allSettled(inflight);
      fail.mockRestore();
      await second.close();
    }
  }, 120_000);

  it.skipIf(!pgUrl)('stops at the next step when the PostgreSQL apply lock connection is lost', async () => {
    const name = 'pg_pack_lock_lost';
    const pack = fixture(name, { extra: [
      { record: { id: 'after_loss', model: modelOf(name), values: { x_name: 'After reconnect' } } },
    ] });
    const load = vi.spyOn(service, 'load').mockResolvedValue(pack);
    const original = handle.driver.query.bind(handle.driver);
    let terminated = false;
    const disconnect = vi.spyOn(handle.driver, 'query').mockImplementation(async (sql) => {
      if (sql.text.includes('INSERT INTO nx_view (') && sql.params[0] === `pack_${name}`) {
        // Terminate only the dedicated session holding this fixture's exact lock in this tenant DB.
        const [result] = await original<{ terminated: boolean }>({
          text: `SELECT pg_terminate_backend(pid, 5000) AS terminated
                 FROM pg_locks WHERE locktype = 'advisory' AND granted AND objsubid = 1
                   AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
                   AND ((classid::bigint << 32) | objid::bigint) = hashtextextended($1, 0)
                   AND pid <> pg_backend_pid()`,
          params: [`nx.pack.apply:${tenant}:${name}`],
        });
        terminated = result?.terminated === true;
      }
      return original(sql);
    });
    try {
      const failed = await apply(pack);
      expect(terminated).toBe(true);
      expect(failed.status, JSON.stringify(failed.body)).toBe(500);
      expect(failed.body).toMatchObject({ error: { message: expect.stringContaining('step 6 (record after_loss); completed steps 1-5 of 6') } });
      expect((await state(name)).view).toHaveLength(1); // the step already in progress can still commit
      expect(await xmlIds().lookup(`pack_${name}`, 'after_loss')).toBeUndefined();
      disconnect.mockRestore();

      const retry = await apply(pack);
      expect(retry.status, JSON.stringify(retry.body)).toBe(200);
      expect(retry.body).toMatchObject({ created: { records: 1, views: 0 } });
      expect((await state(name)).view).toHaveLength(1);
      expect(await root().model(modelOf(name)).searchCount([])).toBe(2);
    } finally {
      disconnect.mockRestore();
      load.mockRestore();
    }
  }, 120_000);

});
