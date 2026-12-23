import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AccessError, ConcurrencyError, EngineError, MissingRecordError, PgliteTenantManager, ValidationError,
  ensureSecurityTables, securityModels, writeModuleSecurity,
  type Env, type ModelDef, type TenantHandle,
} from '../src/index.js';

const permissions = { read: true, write: true, create: true, unlink: true };
const models: ModelDef[] = [
  ...securityModels,
  {
    name: 'cov.project', origin: 'module', recName: 'name',
    fields: {
      name: { type: 'char', required: true }, active: { type: 'boolean', default: true },
      category: { type: 'selection', selection: [['a', 'A'], ['b', 'B']] },
      amount: { type: 'integer' }, score: { type: 'float' },
      happened_on: { type: 'date' }, happened_at: { type: 'datetime' },
      owner_id: { type: 'many2one', comodel: 'res.users' }, partner_id: { type: 'many2one', comodel: 'cov.partner' },
      tag_ids: { type: 'many2many', comodel: 'cov.tag' }, lines: { type: 'one2many', comodel: 'cov.line', inverseName: 'project_id' },
      secret: { type: 'char', groups: ['test.group_manager'] }, cloned: { type: 'char', copy: false },
    },
  },
  { name: 'cov.partner', origin: 'module', fields: { name: { type: 'char', required: true } } },
  { name: 'cov.unprotected', origin: 'module', fields: { name: { type: 'char' } } },
  {
    name: 'cov.line', origin: 'module',
    fields: {
      name: { type: 'char', required: true }, project_id: { type: 'many2one', comodel: 'cov.project', required: true, ondelete: 'cascade' },
      owner_id: { type: 'many2one', comodel: 'res.users' }, qty: { type: 'integer' },
    },
  },
  { name: 'cov.tag', origin: 'module', fields: { name: { type: 'char', required: true } } },
];

let manager: PgliteTenantManager;
let handle: TenantHandle;
let root: Env;
let alice: Env;
let bobId: number;
let aliceId: number;

beforeAll(async () => {
  manager = new PgliteTenantManager({ models: async () => models });
  handle = await manager.open('recordset-coverage');
  await ensureSecurityTables(handle.driver);
  root = handle.env({ uid: 1 });
  const [companyId] = (await root.model('res.company').create({ name: 'Coverage Co' })).ids;
  const [userGroup] = (await root.model('res.groups').create({ name: 'Coverage user', code: 'base.group_user' })).ids;
  const [managerGroup] = (await root.model('res.groups').create({ name: 'Coverage manager', code: 'test.group_manager' })).ids;
  await root.model('res.users').create({ name: 'System', login: 'recordset-system', company_id: companyId, company_ids: [companyId] });
  [aliceId] = (await root.model('res.users').create({
    name: 'Alice', login: 'recordset-alice', company_id: companyId, company_ids: [companyId], group_ids: [userGroup],
  })).ids;
  [bobId] = (await root.model('res.users').create({
    name: 'Bob', login: 'recordset-bob', company_id: companyId, company_ids: [companyId], group_ids: [userGroup, managerGroup],
  })).ids;
  const access = ['cov.project', 'cov.partner', 'cov.line', 'cov.tag'].map((model) => ({ model, group: 'base.group_user', perms: permissions }));
  await writeModuleSecurity(handle.driver, 'recordset_coverage', access, [
    { name: 'cov_project_owner', model: 'cov.project', groups: [], perms: permissions, domain: [['owner_id', '=', { $ctx: 'uid' }]] as never },
    { name: 'cov_line_owner', model: 'cov.line', groups: [], perms: permissions, domain: [['owner_id', '=', { $ctx: 'uid' }]] as never },
  ]);
  alice = handle.env({ uid: aliceId });
}, 120_000);

afterAll(async () => manager?.closeAll());

describe('Recordset public ORM paths', () => {
  it('covers CRUD, active filtering, row versions and optimistic write checks', async () => {
    const project = root.model('cov.project');
    const created = await project.create([
      { name: 'Alpha', category: 'a', amount: 4, score: 1.5, happened_on: '2026-04-02', happened_at: '2026-04-02T12:00:00Z', owner_id: aliceId },
      { name: 'Beta', category: 'b', amount: 7, score: 2.5, happened_on: '2026-05-01', happened_at: '2026-05-01T12:00:00Z', active: false, owner_id: bobId },
    ]);
    const [first, second] = created.ids;
    expect(await project.searchCount([])).toBe(1);
    expect(await root.withContext({ activeTest: false }).model('cov.project').searchCount([])).toBe(2);
    expect(await project.searchRead([['name', 'ilike', 'alp']], ['name', 'amount'])).toEqual([
      expect.objectContaining({ id: first, name: 'Alpha', amount: 4 }),
    ]);
    const [snapshot] = await project.browse(first!).read(['name', 'write_date'], { withRowVersion: true });
    expect(snapshot).toMatchObject({ name: 'Alpha', _row_version: expect.any(String) });
    const oldStamp = snapshot!.write_date as string;
    await project.browse(first!).write({ name: 'Alpha updated' });
    await expect(project.browse(first!).write({ amount: 5 }, { checkWriteDate: { [first!]: oldStamp } })).rejects.toThrow(ConcurrencyError);
    await expect(project.browse(first!).write({ amount: 5 }, { checkWriteDate: true as never })).rejects.toThrow(ValidationError);
    expect((await project.browse(first!).read(['amount']))[0]?.amount).toBe(4);
    expect(() => project.browse(0)).toThrow(EngineError);
    await expect(project.browse(999_999).read()).rejects.toThrow(MissingRecordError);
    expect(await project.browse([]).read()).toEqual([]);
    await expect(project.search([], { limit: -1 })).rejects.toThrow(EngineError);
    await expect(project.search([], { offset: -1 })).rejects.toThrow(EngineError);
    await project.browse(second!).unlink();
    expect(await project.searchCount([])).toBe(1);
  }, 60_000);

  it('reads visible relations, applies x2many commands, and copies a parent with its children', async () => {
    const project = root.model('cov.project');
    const [partnerId] = (await root.model('cov.partner').create({ name: 'Partner One' })).ids;
    const [tagA, tagB] = (await root.model('cov.tag').create([{ name: 'A' }, { name: 'B' }])).ids;
    const parent = await project.create({
      name: 'Relations source', owner_id: aliceId, partner_id: partnerId, tag_ids: [tagA], cloned: 'omit me',
      lines: [
        { op: 'create', values: { name: 'owned line', qty: 3, owner_id: aliceId } },
        { op: 'create', values: { name: 'foreign line', qty: 8, owner_id: bobId } },
      ],
    });
    const row = (await parent.read(['partner_id', 'tag_ids', 'lines']))[0]!;
    expect(row.partner_id).toBe(partnerId);
    expect(row.tag_ids).toEqual([tagA]);
    const lineIds = row.lines as number[];
    expect(lineIds).toHaveLength(2);
    const visible = (await alice.model('cov.project').browse(parent.ids).read(['lines']))[0]!.lines as number[];
    expect(visible).toHaveLength(1);

    await parent.write({ tag_ids: [{ op: 'link', id: tagB }] });
    expect((await parent.read(['tag_ids']))[0]!.tag_ids).toEqual(expect.arrayContaining([tagA, tagB]));
    await parent.write({ tag_ids: [{ op: 'unlink', id: tagA }] });
    expect((await parent.read(['tag_ids']))[0]!.tag_ids).toEqual([tagB]);
    await parent.write({ tag_ids: [{ op: 'clear' }] });
    expect((await parent.read(['tag_ids']))[0]!.tag_ids).toEqual([]);

    await parent.write({ lines: [
      { op: 'update', id: lineIds[0]!, values: { qty: 5 } },
      { op: 'create', values: { name: 'new child', qty: 1, owner_id: aliceId } },
      { op: 'delete', id: lineIds[1]! },
    ] });
    expect((await root.model('cov.line').browse(lineIds[0]!).read(['qty']))[0]!.qty).toBe(5);
    const foreignParent = await project.create({ name: 'Another parent', owner_id: aliceId });
    const [foreignLine] = (await root.model('cov.line').create({
      name: 'not owned', qty: 9, owner_id: aliceId, project_id: foreignParent.ids[0],
    })).ids;
    await expect(root.model('cov.line').browse(lineIds[1]!).read()).rejects.toThrow(MissingRecordError);
    await expect(parent.write({ lines: [{ op: 'update', id: foreignLine!, values: { qty: 0 } }] })).rejects.toThrow(/is not a line of/);
    await expect(parent.write({ tag_ids: 'not a list' as never })).rejects.toThrow(ValidationError);
    await expect(parent.write({ lines: [{ op: 'unknown' } as never] })).rejects.toThrow(ValidationError);

    const clone = await parent.copy({ name: 'Relations copy' });
    const cloneRow = (await clone.read(['tag_ids', 'lines', 'cloned']))[0]!;
    expect(cloneRow.tag_ids).toEqual([]);
    expect((cloneRow.lines as number[]).length).toBe(2);
    expect(cloneRow.cloned).toBeNull();
    await expect(project.browse([parent.ids[0]!, clone.ids[0]!]).copy()).rejects.toThrow(/exactly one source/);
  }, 60_000);

  it('groups by ordinary/date fields and validates grouping and aggregate inputs', async () => {
    const project = root.model('cov.project');
    await project.create([
      { name: 'Group 1', category: 'a', amount: 2, score: 1.25, happened_on: '2026-04-02', happened_at: '2026-04-02T12:00:00Z', owner_id: aliceId },
      { name: 'Group 2', category: 'a', amount: 3, score: 2.25, happened_on: '2026-04-16', happened_at: '2026-04-16T18:00:00Z', owner_id: aliceId },
      { name: 'Group 3', category: 'b', amount: 7, score: 4.5, happened_on: '2026-05-01', happened_at: '2026-05-01T00:00:00Z', owner_id: aliceId },
    ]);
    const groups = await project.readGroup([['name', 'in', ['Group 1', 'Group 2', 'Group 3']]], ['category', 'happened_on:month'], [
      { field: 'amount', op: 'sum' }, { field: 'score', op: 'avg' }, { field: 'name', op: 'count' }, { field: 'amount', op: 'count_distinct' },
    ]);
    expect(groups).toHaveLength(2);
    expect(groups.find((g) => g.category === 'a')).toMatchObject({ __count: 2, amount_sum: 5, score_avg: 1.75, name_count: 2, amount_count_distinct: 2 });
    expect(await project.readGroup([['name', 'in', ['Group 1', 'Group 2', 'Group 3']]], [], [{ field: 'amount', op: 'sum' }]))
      .toEqual([expect.objectContaining({ __count: 3, amount_sum: 12 })]);
    // the number of different linked records, not of lines
    expect(await project.readGroup([['name', 'in', ['Group 1', 'Group 2', 'Group 3']]], [], [{ field: 'owner_id', op: 'count_distinct' }]))
      .toEqual([expect.objectContaining({ __count: 3, owner_id_count_distinct: 1 })]);
    await expect(project.readGroup([], [], [{ field: 'owner_id', op: 'sum' }])).rejects.toThrow(/requires a numeric field/);
    await expect(project.readGroup([], ['lines'], [])).rejects.toThrow(ValidationError);
    await expect(project.readGroup([], ['happened_on:hour'], [])).rejects.toThrow(ValidationError);
    await expect(project.readGroup([], Array(9).fill('category'), [])).rejects.toThrow(/at most eight/);
    await expect(project.readGroup([], [], [{ field: 'name', op: 'sum' }])).rejects.toThrow(/requires a numeric field/);
    await expect(project.readGroup([], [], [{ field: 'lines', op: 'count' }])).rejects.toThrow(ValidationError);
  }, 60_000);

  it('locks only writable records inside transactions and honors searchLocked validation', async () => {
    const records = await root.model('cov.project').create([
      { name: 'Lock Alice', owner_id: aliceId }, { name: 'Lock Bob', owner_id: bobId },
    ]);
    const aliceProjects = alice.model('cov.project');
    await expect(aliceProjects.browse(records.ids[0]!).lock()).rejects.toThrow(/enclosing env.transaction/);
    await expect(alice.transaction(async (tx) => tx.model('cov.project').browse(records.ids[1]!).lock())).rejects.toThrow(AccessError);
    await expect(aliceProjects.searchLocked([], { limit: 0 })).rejects.toThrow(ValidationError);
    await expect(aliceProjects.searchLocked([], { limit: 1001 })).rejects.toThrow(ValidationError);
    await expect(aliceProjects.searchLocked([], { limit: 1, skipLocked: true, nowait: true })).rejects.toThrow(ValidationError);
    await expect(alice.transaction(async (tx) => tx.model('cov.project').browse([]).lock())).resolves.toEqual([]);
    await alice.transaction(async (tx) => {
      const claimed = await tx.model('cov.project').searchLocked([['name', 'in', ['Lock Alice', 'Lock Bob']]], { limit: 5, order: 'id asc' });
      expect(claimed.ids).toEqual([records.ids[0]]);
      expect(await claimed.lock({ nowait: true })).toEqual([records.ids[0]]);
    });
    await root.transaction(async (tx) => {
      await expect(tx.model('cov.project').browse([records.ids[0]!, 999_999]).lock()).rejects.toThrow(MissingRecordError);
    });
  }, 60_000);

  it('enforces model, row and field access across reads and mutations', async () => {
    const all = await root.model('cov.project').create([
      { name: 'Only Alice', owner_id: aliceId, secret: 'private' }, { name: 'Only Bob', owner_id: bobId, secret: 'bob private' },
    ]);
    const userProjects = alice.model('cov.project');
    const visible = await userProjects.search([]);
    expect(visible.ids).toContain(all.ids[0]);
    expect(visible.ids).not.toContain(all.ids[1]);
    await expect(userProjects.browse(all.ids[1]!).read(['name'])).rejects.toThrow(AccessError);
    await expect(userProjects.browse(all.ids[1]!).write({ name: 'intrusion' })).rejects.toThrow(AccessError);
    await expect(userProjects.browse(all.ids[1]!).unlink()).rejects.toThrow(AccessError);
    await expect(userProjects.browse(all.ids[0]!).read(['secret'])).rejects.toThrow(AccessError);
    expect(await userProjects.fieldsGet(['name', 'secret'])).toMatchObject({ name: expect.any(Object) });
    expect((await userProjects.fieldsGet(['name', 'secret'])).secret).toBeUndefined();
    await expect(userProjects.readGroup([], ['secret'], [])).rejects.toThrow(AccessError);
    await expect(alice.model('cov.unprotected').search([])).rejects.toThrow(AccessError);
  }, 60_000);
});
