import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AccessError, DataImportService, ImportBatchService, PgliteTenantManager, ValidationError, ensureSecurityTables, securityModels, writeModuleSecurity,
  type Env, type ModelDef, type TenantHandle,
} from '../src/index.js';

const all = { read: true, write: true, create: true, unlink: true };
const models: ModelDef[] = [
  ...securityModels,
  { name: 'ib.tag', origin: 'module', fields: {
    name: { type: 'char', required: true },
    item_ids: { type: 'many2many', comodel: 'ib.item', relationTable: 'ib_item_tag', column1: 'tag_id', column2: 'item_id' },
    default_item_id: { type: 'many2one', comodel: 'ib.item', companyDependent: true },
  } },
  { name: 'ib.item', origin: 'module', fields: {
    name: { type: 'char', required: true },
    code: { type: 'char' },
    title: { type: 'char', translate: true },
    active: { type: 'boolean', default: true },
    qty: { type: 'integer' },
    owner_id: { type: 'many2one', comodel: 'res.users' },
    parent_ref: { type: 'many2one', comodel: 'ib.item' },
    tag_ids: { type: 'many2many', comodel: 'ib.tag', relationTable: 'ib_item_tag', column1: 'item_id', column2: 'tag_id' },
    peer_ids: { type: 'many2many', comodel: 'ib.item', relationTable: 'ib_item_peer', column1: 'a_id', column2: 'b_id' },
    line_ids: { type: 'one2many', comodel: 'ib.line', inverseName: 'item_id' },
  } },
  { name: 'ib.line', origin: 'module', fields: {
    name: { type: 'char' },
    item_id: { type: 'many2one', comodel: 'ib.item', required: true, ondelete: 'cascade' },
  } },
  { name: 'ib.use', origin: 'module', fields: {
    item_id: { type: 'many2one', comodel: 'ib.item' },
    item_ids: { type: 'many2many', comodel: 'ib.item' },
  } },
  // every document writes its own log line, like an automation would
  { name: 'ib.doc', origin: 'module', recName: 'name', fields: { note: { type: 'char' }, name: { type: 'char' }, ref: { type: 'char', unique: true }, total: { type: 'float' } },
    constraints: [{ name: 'log', check: async (docs) => {
      for (const id of docs.ids) {
        const logs = docs.env.model('ib.log');
        if (!(await logs.searchCount([['doc_id', '=', id]]))) await logs.create({ doc_id: id, text: 'made' });
      }
    } }] },
  // every order opens a folder and points at it
  { name: 'ib.folder', origin: 'module', fields: { name: { type: 'char' } } },
  { name: 'ib.order', origin: 'module', fields: { name: { type: 'char' }, folder_id: { type: 'many2one', comodel: 'ib.folder', ondelete: 'restrict' } },
    constraints: [{ name: 'folder', check: async (docs) => {
      for (const row of await docs.read(['folder_id'])) {
        if (!row.folder_id) await docs.env.model('ib.order').browse(row.id as number).write({ folder_id: (await docs.env.model('ib.folder').create({ name: 'auto' })).ids[0]! });
      }
    } }] },
  // automations make a head with lines, two linked folders and a label; every declaration order here is the unfavourable one
  { name: 'ib.aline', origin: 'module', fields: { trip_id: { type: 'many2one', comodel: 'ib.trip' }, head_id: { type: 'many2one', comodel: 'ib.head', ondelete: 'restrict' } } },
  { name: 'ib.head', origin: 'module', fields: { trip_id: { type: 'many2one', comodel: 'ib.trip' } } },
  { name: 'ib.p', origin: 'module', fields: { name: { type: 'char' } } },
  { name: 'ib.q', origin: 'module', fields: { p_id: { type: 'many2one', comodel: 'ib.p', ondelete: 'restrict' } } },
  { name: 'ib.label', origin: 'module', fields: { name: { type: 'char' } } },
  { name: 'ib.trip', origin: 'module', fields: {
    name: { type: 'char' }, p_id: { type: 'many2one', comodel: 'ib.p' }, q_id: { type: 'many2one', comodel: 'ib.q' }, label_ids: { type: 'many2many', comodel: 'ib.label' },
  }, constraints: [{ name: 'make', check: async (docs) => {
    for (const row of await docs.read(['p_id'])) {
      if (row.p_id) continue;
      const make = async (model: string, values: Record<string, unknown>) => (await docs.env.model(model).create(values)).ids[0]!;
      const p = await make('ib.p', { name: 'p' });
      const head = await make('ib.head', { trip_id: row.id });
      await make('ib.aline', { trip_id: row.id, head_id: head });
      await docs.env.model('ib.trip').browse(row.id as number).write({
        p_id: p, q_id: await make('ib.q', { p_id: p }), label_ids: [{ op: 'link', id: await make('ib.label', { name: 'auto' }) }],
      });
    }
  } }] },
  { name: 'ib.base', origin: 'module', fields: { name: { type: 'char' }, owner_id: { type: 'many2one', comodel: 'res.users' } } },
  { name: 'ib.child', origin: 'module', delegates: { 'ib.base': 'base_id' }, fields: { base_id: { type: 'many2one', comodel: 'ib.base', required: true, ondelete: 'restrict' }, extra: { type: 'char' } } },
  { name: 'ib.log', description: 'Log line', origin: 'module', fields: { doc_id: { type: 'many2one', comodel: 'ib.doc' }, text: { type: 'char' } } },
];

let mgr: PgliteTenantManager;
let tenant: TenantHandle;
let root: Env;
let alice: Env;
let bob: Env;
let admin: Env;
let mainCompany: number;

beforeAll(async () => {
  mgr = new PgliteTenantManager({ models: async () => models });
  tenant = await mgr.open('import-batches');
  await ensureSecurityTables(tenant.driver);
  root = tenant.env({ uid: 1 });
  const [company] = (await root.model('res.company').create({ name: 'Main' })).ids;
  mainCompany = company!;
  const [group] = (await root.model('res.groups').create({ name: 'Users', code: 'test.user' })).ids;
  const [system] = (await root.model('res.groups').create({ name: 'System', code: 'base.group_system' })).ids;
  const user = async (login: string, groups: unknown[]) =>
    tenant.env({ uid: (await root.model('res.users').create({ name: login, login, company_id: company, group_ids: [...groups] })).ids[0]! });
  await writeModuleSecurity(tenant.driver, 'ib', [
    { model: 'ib.item', group: 'test.user', perms: all },
    { model: 'ib.line', group: 'test.user', perms: all },
    { model: 'ib.tag', group: 'test.user', perms: all },
    { model: 'res.users', group: 'test.user', perms: { read: true, write: false, create: false, unlink: false } },
  ], [
    { name: 'own_items', model: 'ib.item', groups: [], perms: all, domain: ['|', ['owner_id', '=', null], ['owner_id', '=', { $ctx: 'uid' }]] },
  ]);
  alice = await user('alice', [group]);
  bob = await user('bob', [group]);
  admin = await user('adm', [group, system]);
  await root.model('ib.tag').create({ name: 'red' });
}, 60_000);

afterAll(() => mgr.closeAll());

const load = (env: Env, header: string[], rows: (string | number | null)[][], options = {}) => new DataImportService(env).load('ib.item', header, rows, options);
const exists = async (name: string) => (await root.withContext({ activeTest: false }).model('ib.item').searchCount([['name', '=', name]])) > 0;

describe('duplicates', () => {
  it('finds existing, archived and repeated rows, in any letter case, and leaves them out on request', async () => {
    const [kept, archived] = (await root.model('ib.item').create([{ name: 'Pork Belly', code: 'P1' }, { name: 'หมูสับ', code: 'P2', active: false }])).ids;
    const rows = [['  pork belly ', 1], ['หมูสับ', 2], ['New one', 3], ['NEW ONE', 4], [null, 5]];
    const check = await load(alice, ['name', 'qty'], rows.slice(0, 4), { dryRun: true, duplicateField: 'name', onDuplicate: 'skip', sourceRows: [2, 3, 5, 8] });
    expect(check).toMatchObject({ ok: true, created: 1, skipped: 3, duplicateCount: 3, batchId: null });
    expect(check.duplicates).toEqual([
      { row: 2, value: 'pork belly', id: kept }, { row: 3, value: 'หมูสับ', id: archived }, { row: 8, value: 'NEW ONE', id: null },
    ]);
    const only = await load(alice, ['name', 'qty'], rows.slice(0, 4), { dryRun: true, duplicateField: 'name' });
    expect(only).toMatchObject({ created: 4, skipped: 0, duplicateCount: 3 });
    // without the option nothing changes for existing callers
    expect(await load(alice, ['name'], [['Pork Belly']], { dryRun: true })).toMatchObject({ created: 1, duplicateCount: 0, duplicates: [], skipped: 0 });
    const real = await load(alice, ['name', 'qty'], rows.slice(0, 4), { duplicateField: 'name', onDuplicate: 'skip' });
    expect(real).toMatchObject({ ok: true, created: 1, skipped: 3 });
    expect(real.ids).toHaveLength(1);
  });

  it('does not count updates, leaves out the sub-rows of a skipped record and hides records of others', async () => {
    const [mine] = (await root.model('ib.item').create({ name: 'Upd', code: 'U1' })).ids;
    const [secret] = (await root.model('ib.item').create({ name: 'Secret', owner_id: bob.uid })).ids;
    const res = await load(alice, ['.id', 'name', 'line_ids/name'], [
      [mine!, 'Upd', null], [null, 'upd', 'a'], [null, null, 'b'], [null, 'Secret', null],
    ], { dryRun: true, duplicateField: 'name', onDuplicate: 'skip' });
    expect(res).toMatchObject({ ok: true, updated: 1, created: 1, skipped: 1 });
    expect(res.duplicates).toEqual([{ row: 2, value: 'upd', id: mine }]);
    expect(res.duplicates.some((d) => d.id === secret)).toBe(false);
  });

  it('offers the fields that can tell duplicates, unique ones and the name first', async () => {
    expect(await new DataImportService(root).matchFields('ib.doc')).toEqual({ all: ['ref', 'name', 'note'], telling: ['ref', 'name'] });
    expect(await new DataImportService(alice).matchFields('ib.item')).toEqual({ all: ['name', 'code'], telling: ['name'] });
  });

  it('stays quick when most rows and records repeat one value', async () => {
    await tenant.driver.query({ text: `INSERT INTO ib_item(name, code, active) SELECT 'Many ' || i, 'BKK', true FROM generate_series(1, 3000) i`, params: [] });
    const [first] = await tenant.driver.query<{ id: number }>({ text: `SELECT min(id) AS id FROM ib_item WHERE code = 'BKK'`, params: [] });
    const service = new DataImportService(root);
    const started = Date.now();
    const res = await service.load('ib.item', ['name', 'code'], Array.from({ length: 3000 }, (_, i) => [`Row ${i}`, 'bkk']), { dryRun: true, duplicateField: 'code', onDuplicate: 'skip' });
    expect(res).toMatchObject({ ok: true, created: 0, skipped: 3000, duplicateCount: 3000 });
    expect(res.duplicates[0]).toEqual({ row: 1, value: 'bkk', id: Number(first!.id) });
    expect(Date.now() - started).toBeLessThan(10_000);
    await tenant.driver.query({ text: `DELETE FROM ib_item WHERE code = 'BKK'`, params: [] });
  });

  it('accepts only an imported, plain text column', async () => {
    await expect(load(alice, ['name'], [['x']], { duplicateField: 'code' })).rejects.toBeInstanceOf(ValidationError);
    await expect(load(alice, ['name', 'qty'], [['x', 1]], { duplicateField: 'qty' })).rejects.toBeInstanceOf(ValidationError);
    await expect(load(alice, ['name', 'title'], [['x', 'y']], { duplicateField: 'title' })).rejects.toBeInstanceOf(ValidationError);
  });
});

describe('undo', () => {
  it('removes everything one import created, once, and forgets its external ids', async () => {
    const service = new ImportBatchService(alice);
    const res = await load(alice, ['id', 'name', 'tag_ids', 'line_ids/name'], [['u_1', 'Undo A', 'red', 'l1'], [null, null, null, 'l2'], ['u_2', 'Undo B', null, null]], { fileName: 'stock.xlsx' });
    expect(res).toMatchObject({ ok: true, created: 4 });
    const [batch] = await service.list('ib.item');
    expect(batch).toMatchObject({ id: res.batchId, fileName: 'stock.xlsx', created: 4, updated: 0, undone: false, own: true });
    expect(await service.undo('ib.item', res.batchId!)).toEqual({ ok: true, removed: 4, blockers: [] });
    expect(await exists('Undo A') || await exists('Undo B')).toBe(false);
    expect(await root.model('ib.line').searchCount([['name', 'in', ['l1', 'l2']]])).toBe(0);
    expect(await tenant.driver.query({ text: `SELECT 1 FROM nx_model_data WHERE name IN ('u_1','u_2')`, params: [] })).toEqual([]);
    expect((await service.list('ib.item'))[0]).toMatchObject({ undone: true });
    await expect(service.undo('ib.item', res.batchId!)).rejects.toThrow(/already undone/);
    // the same file can be imported again
    expect(await load(alice, ['id', 'name'], [['u_1', 'Undo A']])).toMatchObject({ ok: true, created: 1 });
  });

  it('keeps everything when a record was edited, is in use or got a new line, and says which', async () => {
    const service = new ImportBatchService(alice);
    const res = await load(alice, ['name'], [['K1'], ['K2'], ['K3'], ['K4'], ['K5']]);
    const [k1, k2, k3, k4, k5] = res.ids as [number, number, number, number, number];
    await alice.model('ib.item').browse(k1).write({ qty: 9 });
    const [use] = (await root.model('ib.use').create({ item_id: k2, item_ids: [k3] })).ids;
    const [line] = (await root.model('ib.line').create({ item_id: k4, name: 'later' })).ids;
    // ib.use is outside alice's rights: it still blocks, but is not named
    const undone = await service.undo('ib.item', res.batchId!);
    expect(undone).toMatchObject({ ok: false, removed: 0 });
    expect(undone.blockers).toHaveLength(4);
    expect(undone.blockers).toEqual(expect.arrayContaining([
      { reason: 'edited', model: 'ib.item', name: 'K1' },
      { reason: 'used', model: 'ib.item', name: 'K2' },
      { reason: 'used', model: 'ib.item', name: 'K3' },
      { reason: 'used', model: 'ib.item', name: 'K4', usedBy: 'ib.line', usedByLabel: 'ib.line' },
    ]));
    for (const n of ['K1', 'K2', 'K3', 'K4', 'K5']) expect(await exists(n)).toBe(true);
    // records deleted by hand no longer matter
    await root.model('ib.use').browse(use!).unlink();
    await root.model('ib.line').browse(line!).unlink();
    await root.model('ib.item').browse(k1).unlink();
    await root.model('ib.item').browse(k5).write({ parent_ref: k2 });
    expect((await service.undo('ib.item', res.batchId!)).blockers).toEqual([{ reason: 'edited', model: 'ib.item', name: 'K5' }]);
    await root.model('ib.item').browse(k5).unlink();
    expect(await service.undo('ib.item', res.batchId!)).toMatchObject({ ok: true, removed: 3 });
  });

  it('takes along records that were created automatically for the imported ones, but not later ones', async () => {
    const service = new ImportBatchService(root);
    const res = await new DataImportService(root).load('ib.doc', ['name'], [['D1'], ['D2']]);
    expect(res).toMatchObject({ ok: true, created: 2 });
    expect(await root.model('ib.log').searchCount([])).toBe(2);
    const [later] = (await root.model('ib.log').create({ doc_id: res.ids[0], text: 'by hand' })).ids;
    expect(await service.undo('ib.doc', res.batchId!)).toEqual({
      ok: false, removed: 0, blockers: [{ reason: 'used', model: 'ib.doc', name: 'D1', usedBy: 'ib.log', usedByLabel: 'Log line' }],
    });
    await root.model('ib.log').browse(later!).unlink();
    expect(await service.undo('ib.doc', res.batchId!)).toMatchObject({ ok: true, removed: 4 });
    expect(await root.model('ib.doc').searchCount([]) + await root.model('ib.log').searchCount([])).toBe(0);
  });

  it('is blocked by links others made in a shared relation table, on the same model and per company', async () => {
    const service = new ImportBatchService(root);
    const [older] = (await root.model('ib.item').create({ name: 'Older' })).ids;
    const [blue] = (await root.model('ib.tag').create({ name: 'blue' })).ids;
    const res = await new DataImportService(root).load('ib.item', ['name', 'tag_ids', 'peer_ids'], [['L1', 'red', 'Older'], ['L2', null, null], ['L3', null, null]]);
    expect(res.ok).toBe(true);
    const [l1, l2, l3] = res.ids as [number, number, number];
    const red = (await root.model('ib.tag').search([['name', '=', 'red']])).ids[0]!;
    const reasons = async () => (await service.undo('ib.item', res.batchId!)).blockers.map((b) => `${b.name}:${b.usedBy}`);

    await root.model('ib.item').browse(older!).write({ peer_ids: [{ op: 'link', id: l1 }] });
    expect(await reasons()).toEqual(['L1:ib.item']);
    await root.model('ib.item').browse(older!).write({ peer_ids: [{ op: 'set', ids: [] }] });

    await root.model('ib.tag').browse(blue!).write({ item_ids: [{ op: 'link', id: l2 }] });
    await root.model('ib.tag').browse(red).write({ item_ids: [{ op: 'link', id: l2 }] });
    expect(await reasons()).toEqual(['L2:ib.tag']);
    await root.model('ib.tag').browse([blue!, red]).write({ item_ids: [{ op: 'unlink', id: l2 }] });

    const main = tenant.env({ uid: 1, companyIds: [mainCompany] });
    await main.model('ib.tag').browse(blue!).write({ default_item_id: l3 });
    expect(await reasons()).toEqual(['L3:ib.tag']);
    await main.model('ib.tag').browse(blue!).write({ default_item_id: null });
    expect(await service.undo('ib.item', res.batchId!)).toMatchObject({ ok: true, removed: 3 });
  });

  it('takes along what an automation created and stored on the imported record', async () => {
    const res = await new DataImportService(root).load('ib.order', ['name'], [['O1'], ['O2']]);
    expect(res).toMatchObject({ ok: true, created: 2 });
    expect(await root.model('ib.folder').searchCount([])).toBe(2);
    expect(await new ImportBatchService(root).undo('ib.order', res.batchId!)).toEqual({ ok: true, removed: 4, blockers: [] });
    expect(await root.model('ib.folder').searchCount([]) + await root.model('ib.order').searchCount([])).toBe(0);
  });

  it('deletes automatically created records in an order their own links allow', async () => {
    const res = await new DataImportService(root).load('ib.trip', ['name'], [['T1'], ['T2']]);
    expect(res).toMatchObject({ ok: true, created: 2 });
    expect(await new ImportBatchService(root).undo('ib.trip', res.batchId!)).toEqual({ ok: true, removed: 12, blockers: [] });
    for (const model of ['ib.trip', 'ib.head', 'ib.aline', 'ib.p', 'ib.q', 'ib.label']) expect(await root.model(model).searchCount([])).toBe(0);
  });

  it('imports and undoes a model that delegates fields to a parent record', async () => {
    const res = await new DataImportService(root).load('ib.child', ['name', 'extra'], [['C1', 'x']]);
    expect(res).toMatchObject({ ok: true, created: 1 });
    expect(await root.model('ib.base').searchCount([])).toBe(1);
    expect(await new ImportBatchService(root).undo('ib.child', res.batchId!)).toEqual({ ok: true, removed: 2, blockers: [] });
    expect(await root.model('ib.base').searchCount([])).toBe(0);
  });

  it('belongs to the person who imported, or an administrator, within their own rights', async () => {
    const res = await load(alice, ['name'], [['Mine']]);
    expect((await new ImportBatchService(bob).list('ib.item')).some((b) => b.id === res.batchId)).toBe(false);
    await expect(new ImportBatchService(bob).undo('ib.item', res.batchId!)).rejects.toBeInstanceOf(AccessError);
    await expect(new ImportBatchService(alice).undo('ib.tag', res.batchId!)).rejects.toBeInstanceOf(AccessError);
    expect((await new ImportBatchService(admin).list('ib.item')).find((b) => b.id === res.batchId)).toMatchObject({ own: false });
    // handed over to somebody else: alice can no longer see it, so nothing is deleted and no name leaks
    await tenant.driver.query({ text: `UPDATE ib_item SET owner_id = $1 WHERE id = $2`, params: [bob.uid, res.ids[0]] });
    expect(await new ImportBatchService(alice).undo('ib.item', res.batchId!)).toEqual({
      ok: false, removed: 0, blockers: [{ reason: 'restricted', model: 'ib.item', name: null }],
    });
    expect(await exists('Mine')).toBe(true);
    await tenant.driver.query({ text: `UPDATE ib_item SET owner_id = NULL WHERE id = $1`, params: [res.ids[0]] });
    expect(await new ImportBatchService(admin).undo('ib.item', res.batchId!)).toMatchObject({ ok: true, removed: 1 });
  });

  it('records nothing for dry runs, failed imports and pure updates, and expires old batches', async () => {
    const service = new ImportBatchService(alice);
    const before = (await service.list('ib.item'))[0]!.id;
    expect((await load(alice, ['name'], [['D']], { dryRun: true })).batchId).toBeNull();
    expect((await load(alice, ['name', 'qty'], [['D', 'x']])).batchId).toBeNull();
    const [id] = (await root.model('ib.item').create({ name: 'Old name' })).ids;
    expect(await load(alice, ['.id', 'name'], [[id!, 'New name']])).toMatchObject({ ok: true, updated: 1, batchId: null });
    expect((await service.list('ib.item'))[0]!.id).toBe(before);

    const old = (await load(alice, ['name'], [['Ancient']])).batchId!;
    await tenant.driver.query({ text: `UPDATE nx_import_batch SET create_date = now() - interval '91 days' WHERE id = $1`, params: [old] });
    await expect(service.undo('ib.item', old)).rejects.toBeInstanceOf(AccessError);
    await load(alice, ['name'], [['Fresh']]);
    expect(await tenant.driver.query({ text: `SELECT 1 FROM nx_import_record WHERE batch_id = $1`, params: [old] })).toEqual([]);
  });
});
