import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AccessError, ButtonService, PgliteTenantManager, ServerActionService, ValidationError,
  ensureSecurityTables, securityModels, writeModuleSecurity,
  type Env, type ModelDef, type TenantHandle,
} from '../src/index.js';
import { configAccess, configModels, configRules } from '../src/base/config-models.js';
import { LifecycleError } from '../src/policy/index.js';
import { TransitionService, transitionAccess, transitionModels } from '../src/policy/transition.js';
import { RecordCache } from '../src/orm/env.js';
import { RecordsetImpl } from '../src/orm/recordset.js';

const all = { read: true, write: true, create: true, unlink: true };
const models: ModelDef[] = [
  ...securityModels,
  ...configModels,
  ...transitionModels.filter((m) => !configModels.some((c) => c.name === m.name)),
  { name: 'tr.move', origin: 'module', fields: {
    name: { type: 'char' },
    state: { type: 'selection', selection: [['draft', 'Draft'], ['posted', 'Posted']], default: 'draft' },
    number: { type: 'char' },
    ref: { type: 'char' },
    amount: { type: 'float' },
    line_ids: { type: 'one2many', comodel: 'tr.mline', inverseName: 'move_id' },
  } },
  { name: 'tr.cur', origin: 'module', fields: { name: { type: 'char' }, rounding: { type: 'float' } } },
  { name: 'tr.mline', origin: 'module', fields: {
    move_id: { type: 'many2one', comodel: 'tr.move', ondelete: 'cascade' },
    debit: { type: 'float' },
    credit: { type: 'float' },
    flag: { type: 'char' },
    cur_id: { type: 'many2one', comodel: 'tr.cur' },
    due: { type: 'monetary', currencyField: 'cur_id' },
  } },
];

let mgr: PgliteTenantManager;
let tenant: TenantHandle;
let root: Env; let admin: Env; let alice: Env; let carol: Env; let dave: Env;

const DEFS = [
  { model: 'tr.move', key: 'post', name: 'Post', from: ['draft'], to: 'posted', already: 'skip', guard: 'amount >= 0',
    checks: [{ expr: "line_ids.sum('debit') == line_ids.sum('credit')", message: 'Entry is not balanced' }],
    effects: [
      { type: 'sequence', field: 'number', code: "'tr.post'", date: "'2026-03-01'", when: "ref != 'nonum'" },
      { type: 'set', values: { name: "'Posted'" } },
      { type: 'child_set', field: 'line_ids', values: { flag: "'P'" } },
    ] },
  { model: 'tr.move', key: 'strict_post', from: ['draft'], to: 'posted', already: 'error' },
  { model: 'tr.move', key: 'grp_post', from: ['draft'], to: 'posted', groups: ['tr.poster'] },
  { model: 'tr.move', key: 'guarded', from: ['draft'], to: 'posted', guard: 'amount > 100' },
];

const newMove = async (e: Env, vals: Record<string, unknown> = {}, balanced = true): Promise<number> => (await e.model('tr.move').create({
  name: 'M', amount: 10,
  line_ids: [
    { op: 'create', values: { debit: 5, credit: 0 } },
    { op: 'create', values: { debit: 0, credit: balanced ? 5 : 4 } },
  ],
  ...vals,
})).ids[0]!;
const read = async (id: number) => (await tenant.env({ uid: 1 }).model('tr.move').browse(id).read())[0]!;
const post = (e: Env, ids: number[], key = 'post') => new TransitionService(e).run('tr.move', ids, key);

beforeAll(async () => {
  mgr = new PgliteTenantManager({ models: async () => models });
  tenant = await mgr.open('policy-transition');
  await ensureSecurityTables(tenant.driver);
  root = tenant.env({ uid: 1 });
  const [company] = (await root.model('res.company').create({ name: 'A' })).ids as number[];
  const [user] = (await root.model('res.groups').create({ name: 'Users', code: 'base.group_user' })).ids;
  const [system] = (await root.model('res.groups').create({ name: 'Settings', code: 'base.group_system', implied_ids: [user] })).ids;
  const [poster] = (await root.model('res.groups').create({ name: 'Poster', code: 'tr.poster', implied_ids: [user] })).ids;
  const [reader] = (await root.model('res.groups').create({ name: 'Reader', code: 'tr.reader' })).ids;
  const mk = async (login: string, groups: number[]) => (await root.model('res.users').create({
    name: login, login, company_id: company, company_ids: [company], group_ids: groups,
  })).ids[0]!;
  const adminUid = await mk('adm', [system!]);
  const aliceUid = await mk('alice', [user!]);
  const carolUid = await mk('carol', [poster!]);
  const daveUid = await mk('dave', [reader!]);
  const ro = { read: true, write: false, create: false, unlink: false };
  await writeModuleSecurity(tenant.driver, 'base', [
    ...configAccess, ...transitionAccess,
    ...['tr.move', 'tr.mline', 'tr.cur'].map((model) => ({ model, group: 'base.group_user', perms: all })),
    { model: 'tr.move', group: 'tr.reader', perms: ro },
    { model: 'tr.mline', group: 'tr.reader', perms: ro },
  ], configRules);
  admin = tenant.env({ uid: adminUid });
  alice = tenant.env({ uid: aliceUid });
  carol = tenant.env({ uid: carolUid });
  dave = tenant.env({ uid: daveUid });
  await admin.model('ir.lifecycle').create({
    model: 'tr.move', state_field: 'state', initial_state: 'draft',
    locks: [{ states: ['posted'], writable: [], frozen_children: ['line_ids'] }], engine_fields: ['number'],
  });
  await admin.model('ir.lifecycle').create({ model: 'tr.mline', engine_fields: ['flag', 'due'] });
  await admin.model('ir.sequence').create({ name: 'Post', code: 'tr.post', prefix: 'P/', padding: 3, implementation: 'no_gap' });
  for (const d of DEFS) await admin.model('ir.transition').create(d);
}, 60_000);

afterAll(() => mgr.closeAll());

describe('ir.transition records', () => {
  const mkT = (vals: Record<string, unknown>) => admin.model('ir.transition').create({ model: 'tr.move', key: 'x1', from: ['draft'], to: 'posted', ...vals });
  it('is system-only', async () => {
    await expect(alice.model('ir.transition').create({ model: 'tr.move', key: 'x', to: 'posted' })).rejects.toBeInstanceOf(AccessError);
  });
  it.each([
    ['unknown model', { model: 'tr.nope' }, /does not exist/],
    ['to outside selection', { to: 'gone' }, /not in the selection/],
    ['from outside selection', { from: ['gone'] }, /not in the selection/],
    ['bad expression', { guard: 'amount >' }, /./],
    ['unknown field in check', { checks: [{ expr: 'nope > 1', message: 'm' }] }, /unknown field 'nope'/],
    ['set of unknown field', { effects: [{ type: 'set', values: { nope: '1' } }] }, /unknown field 'nope'/],
    ['sequence on a plain field', { effects: [{ type: 'sequence', field: 'ref', code: "'tr.post'" }] }, /transition_only or an engine field/],
    ['duplicate key', { key: 'post' }, /already exists|Duplicate value/],
  ])('refuses %s', async (_l, vals, msg) => {
    await expect(mkT(vals)).rejects.toThrow(msg as RegExp);
    await expect(mkT(vals)).rejects.toBeInstanceOf(ValidationError);
  });
});

describe('TransitionService', () => {
  it('runs approval steps in order, checks the role and persists the actor history', async () => {
    const steps = admin.model('ir.transition');
    await steps.create({
      model: 'tr.move', key: 'review_order', from: ['draft'], to: 'draft',
      groups: ['tr.poster'], approval: { flow: 'order', step: 1 },
    });
    await steps.create({
      model: 'tr.move', key: 'approve_order', from: ['draft'], to: 'posted',
      groups: ['base.group_system'], approval: { flow: 'order', step: 2 },
    });
    const id = await newMove(alice);
    await expect(post(admin, [id], 'approve_order')).rejects.toThrow(/Complete approval step 1/);
    await expect(post(alice, [id], 'review_order')).rejects.toBeInstanceOf(AccessError);
    expect(await post(carol, [id], 'review_order')).toEqual({ done: [id], skipped: [] });
    await expect(post(carol, [id], 'review_order')).rejects.toThrow(/already completed/);
    expect(await post(admin, [id], 'approve_order')).toEqual({ done: [id], skipped: [] });
    const history = await admin.model('ir.approval.event').search([['record_id', '=', id]], { order: 'step' });
    expect(await history.read(['flow', 'step', 'actor_id'])).toMatchObject([
      { flow: 'order', step: 1, actor_id: carol.uid }, { flow: 'order', step: 2, actor_id: admin.uid },
    ]);
    await expect(alice.model('ir.approval.event').search([])).rejects.toBeInstanceOf(AccessError);
    await expect(history.unlink()).rejects.toBeInstanceOf(AccessError);
    await steps.create({
      model: 'tr.move', key: 'failing_approval', from: ['draft'], to: 'posted',
      groups: ['base.group_system'], approval: { flow: 'failing', step: 1 },
      effects: [{ type: 'sequence', field: 'number', code: "'unconfigured.approval'" }],
    });
    const failing = await newMove(alice);
    await expect(post(admin, [failing], 'failing_approval')).rejects.toThrow(/No sequence/);
    expect(await admin.model('ir.approval.event').searchCount([['record_id', '=', failing]])).toBe(0);
    expect(await read(failing)).toMatchObject({ state: 'draft' });
  });

  it('posts a balanced record: state, number, set and child_set in one go', async () => {
    const id = await newMove(alice);
    expect(await post(alice, [id])).toEqual({ done: [id], skipped: [] });
    const r = await read(id);
    expect(r).toMatchObject({ state: 'posted', name: 'Posted' });
    expect(r.number).toMatch(/^P\/\d{3}$/);
    const lines = await root.model('tr.mline').search([['move_id', '=', id]]);
    expect((await lines.read(['flag'])).map((l) => l.flag)).toEqual(['P', 'P']);
  });

  it('writes the same child values once per record and values read from the child one by one', async () => {
    await admin.model('ir.transition').create({
      model: 'tr.move', key: 'per_child', from: ['draft'], to: 'posted',
      effects: [{ type: 'child_set', field: 'line_ids', values: { flag: "debit > 0 ? 'D' : 'C'" } }],
    });
    const spy = vi.spyOn(RecordsetImpl.prototype, 'write');
    const childWrites = () => spy.mock.contexts.filter((rs) => (rs as RecordsetImpl).model === 'tr.mline').map((rs) => (rs as RecordsetImpl).ids.length);
    const flags = async (id: number) => (await (await root.model('tr.mline').search([['move_id', '=', id]], { order: 'id' })).read(['flag'])).map((l) => l.flag);
    try {
      const [a, b, c] = [await newMove(alice), await newMove(alice), await newMove(alice)];
      spy.mockClear();
      await post(alice, [a, b]);
      expect(childWrites()).toEqual([2, 2]);
      spy.mockClear();
      await post(alice, [c], 'per_child');
      expect(childWrites()).toEqual([1, 1]);
      expect([await flags(a), await flags(b), await flags(c)]).toEqual([['P', 'P'], ['P', 'P'], ['D', 'C']]);
    } finally { spy.mockRestore(); }
  });

  it('sets an engine-kept monetary field of several children to a constant', async () => {
    const [cur] = (await root.model('tr.cur').create({ name: 'THB', rounding: 0.01 })).ids;
    await admin.model('ir.transition').create({
      model: 'tr.move', key: 'money', from: ['draft'], to: 'posted',
      effects: [{ type: 'child_set', field: 'line_ids', values: { due: '7' } }],
    });
    const id = await newMove(alice, { line_ids: [1, 2].map((debit) => ({ op: 'create', values: { debit, cur_id: cur } })) });
    await post(alice, [id], 'money');
    expect((await (await root.model('tr.mline').search([['move_id', '=', id]])).read(['due'])).map((l) => l.due)).toEqual([7, 7]);
  });

  it('refuses an unbalanced record with the check message and changes nothing', async () => {
    const id = await newMove(alice, {}, false);
    await expect(post(alice, [id])).rejects.toThrow('Entry is not balanced');
    await expect(post(alice, [id])).rejects.toBeInstanceOf(ValidationError);
    expect(await read(id)).toMatchObject({ state: 'draft', number: null });
  });

  it('skips the sequence when `when` is false', async () => {
    const id = await newMove(alice, { ref: 'nonum' });
    await post(alice, [id]);
    expect(await read(id)).toMatchObject({ state: 'posted', number: null });
  });

  it('refuses from-state violations, skips when already=skip, errors otherwise', async () => {
    const id = await newMove(alice);
    await post(alice, [id]);
    const number = (await read(id)).number;
    expect(await post(alice, [id])).toEqual({ done: [], skipped: [id] });
    expect((await read(id)).number).toBe(number);
    await expect(post(alice, [id], 'strict_post')).rejects.toThrow(/expected draft/);
  });

  it('evaluates the guard', async () => {
    const id = await newMove(alice);
    await expect(post(alice, [id], 'guarded')).rejects.toThrow(/not allowed/);
    await root.model('tr.move').browse(id).write({ amount: 500 });
    await post(alice, [id], 'guarded');
    expect((await read(id)).state).toBe('posted');
  });

  it('narrows by group', async () => {
    const id = await newMove(alice);
    await expect(post(alice, [id], 'grp_post')).rejects.toBeInstanceOf(AccessError);
    await post(carol, [id], 'grp_post');
    expect((await read(id)).state).toBe('posted');
  });

  it('needs the caller own write access', async () => {
    const id = await newMove(alice);
    await expect(post(dave, [id])).rejects.toBeInstanceOf(AccessError);
    expect((await read(id)).state).toBe('draft');
  });

  it('numbers gaplessly, also after a rolled-back transition', async () => {
    const a = await newMove(alice);
    const bad = await newMove(alice, {}, false);
    await expect(post(alice, [a, bad])).rejects.toThrow('Entry is not balanced');
    expect((await read(a)).number).toBeNull();
    const b = await newMove(alice);
    await post(alice, [a]);
    await post(alice, [b]);
    const num = async (id: number) => Number(/\d+$/.exec((await read(id)).number as string)![0]);
    expect(await num(b)).toBe((await num(a)) + 1);
  });

  it('still refuses direct state, number and child writes', async () => {
    const id = await newMove(alice);
    await expect(root.model('tr.move').browse(id).write({ state: 'posted' })).rejects.toBeInstanceOf(LifecycleError);
    await expect(root.model('tr.move').browse(id).write({ number: 'X' })).rejects.toBeInstanceOf(LifecycleError);
    await post(alice, [id]);
    const [line] = (await root.model('tr.mline').search([['move_id', '=', id]])).ids;
    await expect(root.model('tr.mline').browse(line!).write({ debit: 9 })).rejects.toBeInstanceOf(LifecycleError);
  });

  it('runs through a transition server action and a button', async () => {
    await new ServerActionService(admin).define({ key: 'tr_post_action', model: 'tr.move', type: 'transition', transition: 'post' });
    await new ButtonService(admin).define({ model: 'tr.move', action: 'tr_post_action' });
    const id = await newMove(alice);
    await new ButtonService(alice).execute('tr.move', [id], { action: 'tr_post_action' });
    expect((await read(id)).state).toBe('posted');
    const bad = await newMove(alice, {}, false);
    await expect(new ButtonService(alice).execute('tr.move', [bad], { action: 'tr_post_action' })).rejects.toThrow('Entry is not balanced');
  });
  it('validates and caps ids', async () => {
    await expect(post(alice, [0])).rejects.toThrow('positive integers');
    await expect(post(alice, [1.5])).rejects.toThrow('positive integers');
    await expect(post(alice, ['1' as unknown as number])).rejects.toThrow('positive integers');
    await expect(post(alice, Array.from({ length: 1001 }, (_, i) => i + 1))).rejects.toThrow('at most 1000');
  });

  it('treats a NULL state as the initial state and keeps an existing number', async () => {
    const id = await newMove(alice);
    const db = (root as unknown as { db: { query: (q: { text: string; params: unknown[] }) => Promise<unknown> } }).db;
    await db.query({ text: `UPDATE tr_move SET state = NULL, number = 'KEEP/1' WHERE id = $1`, params: [id] });
    root.cache.invalidate();
    await post(alice, [id]);
    const r = await read(id);
    expect(r.state).toBe('posted');
    expect(r.number).toBe('KEEP/1');
  });
});

describe('env record cache (#157)', () => {
  it('a write through another env invalidates this env\'s cached record', async () => {
    const id = await newMove(alice, { ref: 'before' });
    expect((await carol.model('tr.move').browse(id).read(['ref']))[0]!.ref).toBe('before');
    await alice.model('tr.move').browse(id).write({ ref: 'after' });
    expect((await carol.model('tr.move').browse(id).read(['ref']))[0]!.ref).toBe('after');
  });

  it('the same holds inside one transaction on the shared driver handle', async () => {
    const id = await newMove(alice, { ref: 'tx-before' });
    await root.transaction(async (tx) => {
      expect((await tx.model('tr.move').browse(id).read(['ref']))[0]!.ref).toBe('tx-before');
      await alice.model('tr.move').browse(id).write({ ref: 'tx-after' });
      expect((await tx.model('tr.move').browse(id).read(['ref']))[0]!.ref).toBe('tx-after');
    });
  });

  it('a transition\'s effects are visible through the calling env and other envs', async () => {
    const id = await newMove(alice, { ref: 'cache' });
    const before = (await carol.model('tr.move').browse(id).read(['state', 'number', 'name']))[0]!;
    expect(before.number).toBeNull();
    // another env (e.g. a run-as owner env executing the button) has the record cached too
    expect((await admin.model('tr.move').browse(id).read(['number']))[0]!.number).toBeNull();
    expect(await post(carol, [id])).toEqual({ done: [id], skipped: [] });
    const viaCaller = (await carol.model('tr.move').browse(id).read(['state', 'number', 'name']))[0]!;
    expect(viaCaller.state).toBe('posted');
    expect(viaCaller.number).toMatch(/^P\//);
    expect(viaCaller.name).toBe('Posted');
    expect((await admin.model('tr.move').browse(id).read(['number']))[0]!.number).toBe(viaCaller.number);
  });

  it('a failed transaction clears every env of the driver, including rows cached inside it', async () => {
    const id = await newMove(alice, { ref: 'rb-before' });
    await expect(root.transaction(async (tx) => {
      await tx.model('tr.move').browse(id).write({ ref: 'rb-uncommitted' });
      expect((await carol.model('tr.move').browse(id).read(['ref']))[0]!.ref).toBe('rb-uncommitted');
      throw new Error('boom');
    })).rejects.toThrow('boom');
    expect((await carol.model('tr.move').browse(id).read(['ref']))[0]!.ref).toBe('rb-before');
  });

  it('scoped invalidations reach only caches of the same driver; full clears stay local', () => {
    const [driverA, driverB] = [{}, {}];
    const a1 = new RecordCache(); const a2 = new RecordCache(); const b = new RecordCache();
    a1.attach(driverA); a2.attach(driverA); b.attach(driverB);
    for (const c of [a1, a2, b]) { c.set('m', 1, { x: 1 }); c.set('m', 2, { x: 2 }); c.set('n', 1, { y: 1 }); }
    a1.invalidate('m', [1]);
    expect([a1.get('m', 1), a2.get('m', 1), a2.get('m', 2), b.get('m', 1)]).toEqual([undefined, undefined, { x: 2 }, { x: 1 }]);
    a1.invalidate();
    expect([a1.get('n', 1), a2.get('n', 1)]).toEqual([undefined, { y: 1 }]);
    a2.invalidate('n');
    expect([a2.get('n', 1), b.get('n', 1)]).toEqual([undefined, { y: 1 }]);
    a1.set('m', 2, { x: 2 }); a2.invalidateGroup();
    expect([a1.get('m', 2), a2.get('m', 2), b.get('m', 2)]).toEqual([undefined, undefined, { x: 2 }]);
  });
});
