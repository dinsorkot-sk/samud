import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ensureMetadataTables, MetadataStore, ModelRegistry, ValidationError, type Env, type TenantHandle } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/engine/auth.service';
import { studioDraftRegistry } from '../src/engine/engine.controller';
import { EngineService } from '../src/engine/engine.service';
import { PacksService, parseStarterPack, type StarterPack } from '../src/engine/packs.service';

const MAIN = 'pamain';
const SRC = 'pasrc';
const DST = 'padst';
const adminPassword = 'pack-active-field-admin-password';

let app: INestApplication;
let base: URL;
let engine: EngineService;
let packs: PacksService;
let main: TenantHandle;
let admin = '';

const makePack = (name: string, steps: unknown[]): StarterPack => parseStarterPack(JSON.stringify({
  name, version: '1.0.0', title: `${name} fixture`, description: 'archive flag step fixture', modules: ['base'], params: {}, steps,
}), `${name}.json`);
const fresh = (handle: TenantHandle) => async (): Promise<Env> => handle.env({ uid: 1 });
const apply = (handle: TenantHandle, pack: StarterPack) => packs.apply(handle, fresh(handle), pack, {});
const revisions = async (handle: TenantHandle) => (await MetadataStore.for(handle).listRevisions()).revisions.map((r) => r.summary);
const flagColumn = async (handle: TenantHandle, table: string, order = 'id'): Promise<unknown[]> =>
  (await handle.driver.query<{ v: unknown }>({ text: `SELECT x_flag AS v FROM "${table}" ORDER BY ${order}`, params: [] })).map((r) => r.v);
const itemSteps = (model: string, flagExtra: Record<string, unknown> = { default: true }) => [
  { model: { name: model, description: model } },
  { field: { model, name: 'x_name', type: 'char' } },
  { field: { model, name: 'x_active', type: 'boolean', ...flagExtra } },
];

async function get(path: string, token: string) {
  const request = () => fetch(new URL(`/api/${path}`, base), { headers: { authorization: `Bearer ${token}` } });
  // the server closes idle keep-alive sockets; a slow test between two calls can leave the client a reset one
  const response = await request().catch(() => request());
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

beforeAll(async () => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
  vi.stubEnv('SAMUD_TENANTS', `${MAIN},${SRC},${DST}`);
  vi.stubEnv('SAMUD_MODULES', 'base');
  app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  await app.listen(0, '127.0.0.1');
  base = new URL(await app.getUrl());
  engine = app.get(EngineService);
  packs = app.get(PacksService);
  main = await engine.tenant(MAIN);
  await app.get(AuthService).provisionPassword(SRC, 'admin', adminPassword);
  const login = await fetch(new URL('/api/auth/login', base), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: SRC, login: 'admin', password: adminPassword }),
  });
  admin = ((await login.json()) as { accessToken: string }).accessToken;
}, 120_000);

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
});

describe('pack step activeField (#52)', { timeout: 120_000 }, () => {
  it('validates the step shape', () => {
    const shape = (activeField: unknown) => () => makePack('pa_shape', [{ activeField }]);
    expect(shape({ model: 'x_a', field: 'name' })).toThrow();
    expect(shape({ model: 'x_a', field: 'x_ok', extra: 1 })).toThrow();
    expect(shape({ field: 'x_ok' })).toThrow();
    expect(shape({ model: 'x_a' })).toThrow();
    expect(shape({ model: 'x_a', field: 7 })).toThrow();
    expect(shape({ model: 'x_a', field: 'x_ok' })).not.toThrow();
    expect(shape({ model: 'x_a', field: null })).not.toThrow();
    expect(() => makePack('pa_shape', [{ activeField: { model: 'x_a', field: 'x_ok' }, recName: { model: 'x_a', field: 'x_ok' } }])).toThrow();
  });

  it('refuses a flag that is not a stored boolean with default true, before anything is applied', async () => {
    const refuse = async (name: string, extraSteps: unknown[], flag: string, message: RegExp, flagExtra?: Record<string, unknown>) => {
      const model = `x_pa_${name}`;
      await expect(apply(main, makePack(`pa_bad_${name}`, [
        ...itemSteps(model, flagExtra),
        { field: { model, name: 'x_calc', type: 'boolean', computeExpr: 'true', store: true, depends: [], default: true } },
        ...extraSteps,
        { activeField: { model, field: flag } },
      ]))).rejects.toThrow(message);
      // preflight runs first: the model of the pack was not created
      expect(main.registry.models.has(model)).toBe(false);
    };
    await refuse('nodefault', [], 'x_active', /Archive field 'x_pa_nodefault\.x_active' must have default: true/, {});
    await refuse('falsedefault', [], 'x_active', /must have default: true/, { default: false });
    await refuse('missing', [], 'x_missing', /Archive field 'x_pa_missing\.x_missing' does not exist yet; put the activeField step after the field step that adds it/);
    await refuse('char', [], 'x_name', /Archive field 'x_pa_char\.x_name' must be a stored boolean field, defined by an earlier step/);
    await refuse('computed', [], 'x_calc', /Archive field 'x_pa_computed\.x_calc' must be a stored boolean field/);
    await expect(apply(main, makePack('pa_bad_module', [{ activeField: { model: 'res.partner', field: 'x_flag' } }])))
      .rejects.toThrow(/'res\.partner' is not a custom model of this tenant/);
    await expect(apply(main, makePack('pa_bad_unknown', [{ activeField: { model: 'x_pa_nope', field: 'x_flag' } }]))).rejects.toThrow(/x_pa_nope/);
  });

  it('refuses an activeField step that comes before the step that adds its field, and accepts it after', async () => {
    const model = 'x_pa_order';
    await expect(apply(main, makePack('pa_order_bad', [
      { model: { name: model, description: model } },
      { activeField: { model, field: 'x_active' } },
      { field: { model, name: 'x_active', type: 'boolean', default: true } },
    ]))).rejects.toThrow(/Archive field 'x_pa_order\.x_active' does not exist yet; put the activeField step after the field step that adds it/);
    expect(main.registry.models.has(model)).toBe(false);
    await apply(main, makePack('pa_order_ok', [
      { model: { name: model, description: model } },
      { field: { model, name: 'x_active', type: 'boolean', default: true } },
      { activeField: { model, field: 'x_active' } },
    ]));
    expect(main.registry.get(model).def.activeField).toBe('x_active');
  });

  it('refuses a readonly flag and a flag with writeGroups, because users archive by writing it', async () => {
    await expect(apply(main, makePack('pa_ro', [...itemSteps('x_pa_ro', { default: true, readonly: true }), { activeField: { model: 'x_pa_ro', field: 'x_active' } }])))
      .rejects.toThrow(/Archive field 'x_pa_ro\.x_active' must not be readonly: users archive records by writing it/);
    expect(main.registry.models.has('x_pa_ro')).toBe(false);
    await expect(apply(main, makePack('pa_wg', [
      ...itemSteps('x_pa_wg', { default: true, writeGroups: ['base.group_system'] }), { activeField: { model: 'x_pa_wg', field: 'x_active' } },
    ]))).rejects.toThrow(/Archive field 'x_pa_wg\.x_active' must not have writeGroups/);
    expect(main.registry.models.has('x_pa_wg')).toBe(false);
  });

  it('refuses a switch from one flag field to another, and allows clearing first, which makes archived rows visible', async () => {
    const steps = [
      ...itemSteps('x_pa_sw'),
      { field: { model: 'x_pa_sw', name: 'x_other', type: 'boolean', default: true } },
      { activeField: { model: 'x_pa_sw', field: 'x_active' } },
      { record: { id: 'sw_live', model: 'x_pa_sw', values: { x_name: 'Live' } } },
      { record: { id: 'sw_old', model: 'x_pa_sw', values: { x_name: 'Old', x_active: false } } },
    ];
    await apply(main, makePack('pa_sw_a', steps));
    const names = async () => (await main.env({ uid: 1 }).model('x_pa_sw').searchRead([], ['x_name'], { order: 'id asc' })).map((r) => r.x_name);
    expect(await names()).toEqual(['Live']);
    const switchTo = makePack('pa_sw_b', [{ activeField: { model: 'x_pa_sw', field: 'x_other' } }]);
    const message = /'x_pa_sw' already archives with 'x_active'; clear it first with \{ activeField: \{ model: 'x_pa_sw', field: null \} \}, because rows archived under 'x_active' become visible again/;
    await expect(apply(main, switchTo)).rejects.toThrow(message);
    expect(main.registry.get('x_pa_sw').def.activeField).toBe('x_active');
    expect(await names()).toEqual(['Live']);
    // the same switch inside one pack is refused too, before any step of that pack is applied
    await expect(apply(main, makePack('pa_sw_c', [
      ...itemSteps('x_pa_sw2'), { field: { model: 'x_pa_sw2', name: 'x_other', type: 'boolean', default: true } },
      { activeField: { model: 'x_pa_sw2', field: 'x_active' } }, { activeField: { model: 'x_pa_sw2', field: 'x_other' } },
    ]))).rejects.toThrow(/'x_pa_sw2' already archives with 'x_active'/);
    expect(main.registry.models.has('x_pa_sw2')).toBe(false);
    // re-applying the same flag is not a switch
    expect((await apply(main, makePack('pa_sw_d', [{ activeField: { model: 'x_pa_sw', field: 'x_active' } }]))).unchanged).toBe(1);
    // clearing first, then the other field: the archived row is visible, archived state is not carried
    const cleared = await apply(main, makePack('pa_sw_e', [{ activeField: { model: 'x_pa_sw', field: null } }, { activeField: { model: 'x_pa_sw', field: 'x_other' } }]));
    expect(cleared.updated).toBe(2);
    expect(main.registry.get('x_pa_sw').def.activeField).toBe('x_other');
    expect(await names()).toEqual(['Live', 'Old']);
  });

  it('refuses an existing field that lacks default true, even when the pack field step matches it', async () => {
    await apply(main, makePack('pa_exist_a', itemSteps('x_pa_exist', {})));
    await expect(apply(main, makePack('pa_exist_b', [{ activeField: { model: 'x_pa_exist', field: 'x_active' } }])))
      .rejects.toThrow(/must have default: true/);
    expect(main.registry.get('x_pa_exist').def.activeField).toBeUndefined();
  });

  const basic = makePack('pa_basic', [
    ...itemSteps('x_pa_item'),
    { activeField: { model: 'x_pa_item', field: 'x_active' } },
    { record: { id: 'live', model: 'x_pa_item', values: { x_name: 'Live' } } },
    { record: { id: 'old', model: 'x_pa_item', values: { x_name: 'Old', x_active: false } } },
  ]);

  it('applies the flag inside the schema batch, right after the field steps, and filters on it', async () => {
    const before = await revisions(main);
    const swap = vi.spyOn(main.registry as ModelRegistry, 'swap');
    try {
      expect(await apply(main, basic)).toEqual({
        pack: 'pa_basic', version: '1.0.0', created: { models: 1, fields: 2, records: 2, menus: 0, views: 0 }, updated: 1, unchanged: 0,
      });
      expect((await revisions(main)).length - before.length).toBe(1);
      expect((await revisions(main))[0]).toBe('Pack pa_basic steps 1-4');
      expect(swap).toHaveBeenCalledTimes(1);
    } finally {
      swap.mockRestore();
    }
    expect(main.registry.get('x_pa_item').def.activeField).toBe('x_active');
    const env = main.env({ uid: 1 });
    expect(await env.model('x_pa_item').searchRead([], ['x_name'])).toEqual([{ id: expect.any(Number), x_name: 'Live' }]);
    expect((await env.withContext({ activeTest: false }).model('x_pa_item').searchRead([], ['x_name'], { order: 'id asc' })).map((r) => r.x_name)).toEqual(['Live', 'Old']);
  });

  it('is idempotent: a second apply writes 0 revisions and 0 registry swaps, and counts the step as unchanged', async () => {
    const before = await revisions(main);
    const swap = vi.spyOn(main.registry as ModelRegistry, 'swap');
    try {
      expect(await apply(main, basic)).toEqual({
        pack: 'pa_basic', version: '1.0.0', created: { models: 0, fields: 0, records: 0, menus: 0, views: 0 }, updated: 0, unchanged: 6,
      });
      expect(await revisions(main)).toEqual(before);
      expect(swap).not.toHaveBeenCalled();
    } finally {
      swap.mockRestore();
    }
  });

  it('clears the flag with field null, and a pack can clear it again idempotently', async () => {
    await apply(main, makePack('pa_clear', [...itemSteps('x_pa_clear'), { activeField: { model: 'x_pa_clear', field: 'x_active' } }]));
    expect(main.registry.get('x_pa_clear').def.activeField).toBe('x_active');
    const cleared = makePack('pa_clear', [{ activeField: { model: 'x_pa_clear', field: null } }]);
    expect((await apply(main, cleared)).updated).toBe(1);
    expect(main.registry.get('x_pa_clear').def.activeField).toBeUndefined();
    expect((await apply(main, cleared)).unchanged).toBe(1);
  });

  it('keeps the resume semantics: a failed batch commits the earlier steps one by one and a retry finishes', async () => {
    const pack = makePack('pa_resume', [
      ...itemSteps('x_pa_res'),
      { activeField: { model: 'x_pa_res', field: 'x_active' } },
      { field: { model: 'x_pa_res', name: 'x_fail_me', type: 'char' } },
      { record: { id: 'r1', model: 'x_pa_res', values: { x_name: 'Resumed', x_fail_me: 'ok' } } },
    ]);
    const original = main.driver.query.bind(main.driver);
    const spy = vi.spyOn(main.driver, 'query').mockImplementation((sql) => (
      sql.text.includes('INSERT INTO nx_field (') && sql.params[1] === 'x_fail_me'
        ? Promise.reject(new ValidationError('injected failure')) : original(sql)));
    try {
      await expect(apply(main, pack)).rejects.toThrow(
        "Pack 'pa_resume' failed at step 5 (field x_pa_res.x_fail_me); completed steps 1-4 of 6: injected failure",
      );
    } finally {
      spy.mockRestore();
    }
    // the flag step before the failure stayed committed
    expect(main.registry.get('x_pa_res').def.activeField).toBe('x_active');
    expect(main.registry.get('x_pa_res').fields.has('x_fail_me')).toBe(false);
    expect(await apply(main, pack)).toEqual({
      pack: 'pa_resume', version: '1.0.0', created: { models: 0, fields: 1, records: 1, menus: 0, views: 0 }, updated: 0, unchanged: 4,
    });
    expect(await main.env({ uid: 1 }).model('x_pa_res').searchRead([], ['x_name'])).toEqual([{ id: expect.any(Number), x_name: 'Resumed' }]);
  });

  it('names a failing activeField step, rolls the batch back, and resumes from that step', async () => {
    const pack = makePack('pa_resume_flag', [...itemSteps('x_pa_resf'), { activeField: { model: 'x_pa_resf', field: 'x_active' } }]);
    const original = main.driver.query.bind(main.driver);
    const spy = vi.spyOn(main.driver, 'query').mockImplementation((sql) => (
      sql.text.includes('UPDATE nx_model SET active_field') ? Promise.reject(new ValidationError('injected flag failure')) : original(sql)));
    try {
      await expect(apply(main, pack)).rejects.toThrow(
        "Pack 'pa_resume_flag' failed at step 4 (activeField x_pa_resf); completed steps 1-3 of 4: injected flag failure",
      );
    } finally {
      spy.mockRestore();
    }
    expect(main.registry.get('x_pa_resf').def.activeField).toBeUndefined();
    expect(await apply(main, pack)).toMatchObject({ created: { models: 0, fields: 0 }, updated: 1, unchanged: 3 });
    expect(main.registry.get('x_pa_resf').def.activeField).toBe('x_active');
  });

  it('rolls back a failed batch that contains setModelActiveField, including the NULL backfill', async () => {
    const store = MetadataStore.for(main);
    await store.createModel({ name: 'x_pa_rb', fields: { x_name: { type: 'char' }, x_flag: { type: 'boolean' } } });
    await main.driver.query({ text: `INSERT INTO x_pa_rb (x_name, x_flag) VALUES ('n', NULL), ('f', false), ('t', true)`, params: [] });
    await expect(store.batch(async (writer) => {
      await writer.setModelActiveField('x_pa_rb', 'x_flag');
      await writer.createModel({ name: 'x_pa_rb_new', fields: { x_flag: { type: 'boolean' } } });
      await writer.setModelActiveField('x_pa_rb_new', 'x_flag');
      throw new Error('boom');
    })).rejects.toThrow('boom');
    expect(main.registry.get('x_pa_rb').def.activeField).toBeUndefined();
    expect(main.registry.models.has('x_pa_rb_new')).toBe(false);
    expect((await main.driver.query({ text: `SELECT active_field FROM nx_model WHERE name = 'x_pa_rb'`, params: [] }))[0]).toEqual({ active_field: null });
    expect(await flagColumn(main, 'x_pa_rb', 'id')).toEqual([null, false, true]);
    expect((await main.env({ uid: 1 }).model('x_pa_rb').search([])).ids).toHaveLength(3);
    // the same batch without the failure commits flag and backfill together
    await store.batch(async (writer) => { await writer.setModelActiveField('x_pa_rb', 'x_flag'); });
    expect(await flagColumn(main, 'x_pa_rb', 'id')).toEqual([true, false, true]);
    expect((await main.env({ uid: 1 }).model('x_pa_rb').search([])).ids).toHaveLength(2);
  });

  it('backfills NULL to TRUE when a published draft switches the flag on, and keeps false archived', async () => {
    const store = MetadataStore.for(main);
    await store.createModel({ name: 'x_pa_dr', fields: { x_name: { type: 'char' }, x_flag: { type: 'boolean' } } });
    await main.driver.query({ text: `INSERT INTO x_pa_dr (x_name, x_flag) VALUES ('n', NULL), ('f', false), ('t', true), ('n2', NULL)`, params: [] });
    const draft = await store.createDraft({ summary: 'switch the archive flag on' });
    await store.updateDraft(draft.id, (snapshot) => { snapshot.models.find((m) => m.name === 'x_pa_dr')!.active_field = 'x_flag'; });
    expect(await flagColumn(main, 'x_pa_dr')).toEqual([null, false, true, null]);
    await store.publishRevision(draft.id);
    expect(main.registry.get('x_pa_dr').def.activeField).toBe('x_flag');
    expect(await flagColumn(main, 'x_pa_dr')).toEqual([true, false, true, true]);
    expect((await main.env({ uid: 1 }).model('x_pa_dr').searchRead([], ['x_name'], { order: 'id asc' })).map((r) => r.x_name)).toEqual(['n', 't', 'n2']);
  });

  it('stores an explicit null flag as NULL, which hides the record, while an omitted flag takes the default', async () => {
    const env = main.env({ uid: 1 });
    const [omitted] = (await env.model('x_pa_item').create({ x_name: 'Omitted' })).ids;
    const [explicit] = (await env.model('x_pa_item').create({ x_name: 'Explicit null', x_active: null })).ids;
    const rows = await main.driver.query<{ id: number; x_active: boolean | null }>({
      text: `SELECT id, x_active FROM x_pa_item WHERE id = ANY($1) ORDER BY id`, params: [[omitted, explicit]],
    });
    expect(rows).toEqual([{ id: omitted, x_active: true }, { id: explicit, x_active: null }]);
    expect((await env.model('x_pa_item').search([['id', 'in', [omitted, explicit]]])).ids).toEqual([omitted]);
    expect((await env.withContext({ activeTest: false }).model('x_pa_item').search([['id', 'in', [omitted, explicit]]])).ids).toHaveLength(2);
    // it is still readable by id
    expect((await env.model('x_pa_item').browse([explicit!]).read(['x_name']))[0]!.x_name).toBe('Explicit null');
  });

  it('exports the flag as an activeField step after the field steps, lists it in Studio, and the export applies on another tenant', async () => {
    const source = await engine.tenant(SRC);
    await apply(source, makePack('pa_src', [
      ...itemSteps('x_pa_exp'),
      { activeField: { model: 'x_pa_exp', field: 'x_active' } },
      { model: { name: 'x_pa_exp_plain', description: 'No flag' } },
      { field: { model: 'x_pa_exp_plain', name: 'x_name', type: 'char' } },
    ]));
    const exported = await get('packs/export', admin);
    expect(exported.status).toBe(200);
    const steps = (exported.body as unknown as StarterPack).steps;
    const flagIndex = steps.findIndex((s) => 'activeField' in s);
    expect(steps.filter((s) => 'activeField' in s)).toEqual([{ activeField: { model: 'x_pa_exp', field: 'x_active' } }]);
    const lastField = steps.map((s, i) => ('field' in s ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
    expect(flagIndex).toBeGreaterThan(lastField);
    const studio = (await get('studio/models', admin)).body.models as { name: string; activeField?: string | null }[];
    expect(studio.find((m) => m.name === 'x_pa_exp')!.activeField).toBe('x_active');
    expect(studio.find((m) => m.name === 'x_pa_exp_plain')!.activeField ?? null).toBeNull();

    // round trip: the exported pack is valid and sets the same flag on a fresh tenant, twice
    const parsed = parseStarterPack(JSON.stringify(exported.body), 'export.json');
    const target = await engine.tenant(DST);
    await apply(target, parsed);
    expect(target.registry.get('x_pa_exp').def.activeField).toBe('x_active');
    expect(target.registry.get('x_pa_exp_plain').def.activeField).toBeUndefined();
    const again = await apply(target, parsed);
    expect(again.created).toEqual({ models: 0, fields: 0, records: 0, menus: 0, views: 0 });
    expect(again.updated).toBe(0);
  });

  it('leaves a Studio flag that the step would refuse out of the export, so the exported pack still applies', async () => {
    const source = await engine.tenant(SRC);
    const store = MetadataStore.for(source);
    const flagged = (name: string, flag: Record<string, unknown>) => store.createModel({
      name, activeField: 'x_flag', fields: { x_name: { type: 'char' }, x_flag: { type: 'boolean', ...flag } },
    });
    await flagged('x_pa_nd_none', {});
    await flagged('x_pa_nd_ro', { default: true, readonly: true });
    await flagged('x_pa_nd_wg', { default: true, writeGroups: ['base.group_system'] });
    await flagged('x_pa_nd_ok', { default: true });
    const exported = await get('packs/export', admin);
    const steps = (exported.body as unknown as StarterPack).steps;
    // only the flag the step accepts is exported; the models and their fields stay
    expect(steps.filter((s) => 'activeField' in s).map((s) => (s as { activeField: { model: string } }).activeField.model)).toEqual(expect.arrayContaining(['x_pa_nd_ok']));
    for (const name of ['x_pa_nd_none', 'x_pa_nd_ro', 'x_pa_nd_wg']) {
      expect(steps.some((s) => 'activeField' in s && s.activeField.model === name)).toBe(false);
      expect(steps.some((s) => 'model' in s && s.model.name === name)).toBe(true);
      expect(steps.some((s) => 'field' in s && s.field.model === name && s.field.name === 'x_flag')).toBe(true);
    }
    // the exported pack passes the preflight of a tenant that has none of these models
    const parsed = parseStarterPack(JSON.stringify(exported.body), 'export.json');
    const target = await engine.tenant(DST);
    await apply(target, parsed);
    expect(target.registry.get('x_pa_nd_ok').def.activeField).toBe('x_flag');
    for (const name of ['x_pa_nd_none', 'x_pa_nd_ro', 'x_pa_nd_wg']) expect(target.registry.get(name).def.activeField).toBeUndefined();
  });

  it('maps active_field of a draft snapshot into the draft registry used by Studio draft previews', async () => {
    const store = MetadataStore.for(main);
    await store.createModel({ name: 'x_pa_snap', fields: { x_name: { type: 'char' }, x_flag: { type: 'boolean', default: true } } });
    const draft = await store.createDraft({ summary: 'draft registry flag' });
    await store.updateDraft(draft.id, (snapshot) => { snapshot.models.find((m) => m.name === 'x_pa_snap')!.active_field = 'x_flag'; });
    const snapshot = (await store.getRevision(draft.id))!.snapshot;
    expect(snapshot.models.find((m) => m.name === 'x_pa_snap')!.active_field).toBe('x_flag');
    const registry = await studioDraftRegistry(main, snapshot);
    expect(registry.models.get('x_pa_snap')!.def.activeField).toBe('x_flag');
    // the live registry is not touched by the draft
    expect(main.registry.get('x_pa_snap').def.activeField).toBeUndefined();
  });

  it('keeps the flag in the Studio snapshot mapping used by the registry rebuild', async () => {
    // a published revision snapshot carries active_field and a full registry reload keeps the flag
    expect((await MetadataStore.for(main).getActiveRevision()).snapshot.models.find((m) => m.name === 'x_pa_item')!.active_field).toBe('x_active');
    await main.registry.reload();
    expect(main.registry.get('x_pa_item').def.activeField).toBe('x_active');
  });

  it('upgrades a tenant whose nx_model has no active_field column: the column is added and the flag step applies', async () => {
    await main.driver.query({ text: `ALTER TABLE nx_model DROP COLUMN active_field`, params: [] });
    const has = async () => (await main.driver.query({
      text: `SELECT 1 FROM information_schema.columns WHERE table_name = 'nx_model' AND column_name = 'active_field'`, params: [],
    })).length === 1;
    expect(await has()).toBe(false);
    await ensureMetadataTables(main.driver);
    expect(await has()).toBe(true);
    await main.registry.reload();
    // old rows hold NULL, so no model has the flag yet and its rows (one archived) are all visible
    expect(main.registry.get('x_pa_item').def.activeField).toBeUndefined();
    const env = main.env({ uid: 1 });
    const archived = (await env.model('x_pa_item').search([['x_name', '=', 'Old']])).ids;
    expect(archived).toHaveLength(1);
    // re-applying the pack sets the flag again; rows keep their values (false stays archived)
    expect(await apply(main, basic)).toMatchObject({ created: { models: 0, fields: 0, records: 0 }, updated: 1 });
    expect(main.registry.get('x_pa_item').def.activeField).toBe('x_active');
    expect((await env.model('x_pa_item').search([['x_name', '=', 'Old']])).ids).toEqual([]);
    expect((await env.withContext({ activeTest: false }).model('x_pa_item').search([['x_name', '=', 'Old']])).ids).toEqual(archived);
  });
});
