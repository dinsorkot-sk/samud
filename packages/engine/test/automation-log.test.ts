import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AutomationRuleService, PgliteTenantManager, SchedulerService, allowSystemRuleChange, evaluateEnvExpression, fillText, flushAutomationHistory, purgeAutomationHistory, runPreview, SUPERUSER_ID, ensureSecurityTables, securityModels, writeModuleSecurity,
  type Env, type ModelDef, type TenantHandle,
} from '../src/index.js';
import { configAccess, configModels, configRules } from '../src/base/config-models.js';

const all = { read: true, write: true, create: true, unlink: true };

const models: ModelDef[] = [
  ...securityModels,
  ...configModels,
  {
    name: 'log.task',
    origin: 'module',
    fields: {
      name: { type: 'char', required: true },
      status: { type: 'selection', selection: [['open', 'Open'], ['done', 'Done']], default: 'open' },
      due_at: { type: 'datetime' },
      note: { type: 'char' },
      day: { type: 'date' },
      amount: { type: 'float' },
      owner_id: { type: 'many2one', comodel: 'res.users' },
      cost: { type: 'float', groups: ['base.group_system'] },
    },
  },
  {
    name: 'log.secret',
    origin: 'module',
    fields: {
      label: { type: 'char', required: true },
    },
  },
];

let mgr: PgliteTenantManager;
let tenantA: TenantHandle;
let rootA: Env;
let adminA: Env;
let aliceA: Env;

async function setupTenant(handle: TenantHandle): Promise<{ root: Env; admin: Env; alice: Env }> {
  await ensureSecurityTables(handle.driver);
  const root = handle.env({ uid: SUPERUSER_ID });
  const [company] = (await root.model('res.company').create({ name: 'Co' })).ids as number[];
  const [userGroup] = (await root.model('res.groups').create({ name: 'Users', code: 'base.group_user' })).ids as number[];
  const [systemGroup] = (await root.model('res.groups').create({ name: 'Settings', code: 'base.group_system', implied_ids: [userGroup] })).ids as number[];
  // Seed uid 1 (__system__) directly because res_users_id_seq starts at 2 (so created users start at 2)
  await handle.driver.query({
    text: `INSERT INTO res_users (id, name, login, active, company_id, create_uid, write_uid, create_date, write_date)
      VALUES ($1, 'System', '__system__', true, $2, $1, $1, now(), now()) ON CONFLICT (id) DO NOTHING`,
    params: [SUPERUSER_ID, company],
  });
  const [adminUid] = (await root.model('res.users').create({
    name: 'Admin', login: 'admin', company_id: company, company_ids: [company], group_ids: [systemGroup],
  })).ids as number[];
  const [aliceUid] = (await root.model('res.users').create({
    name: 'Alice', login: 'alice', company_id: company, company_ids: [company], group_ids: [userGroup],
  })).ids as number[];
  await writeModuleSecurity(handle.driver, 'base', [
    ...configAccess,
    { model: 'log.task', group: 'base.group_user', perms: all },
    { model: 'log.secret', group: 'base.group_system', perms: all },
  ], configRules);
  return {
    root,
    admin: handle.env({ uid: adminUid! }),
    alice: handle.env({ uid: aliceUid! }),
  };
}

beforeAll(async () => {
  mgr = new PgliteTenantManager({ models: async () => models });
  tenantA = await mgr.open('auto-log-a');
  ({ root: rootA, admin: adminA, alice: aliceA } = await setupTenant(tenantA));
}, 60_000);

afterAll(() => mgr.closeAll());

const query = <T = Record<string, unknown>>(text: string, params: unknown[] = []) => tenantA.driver.query<T>({ text, params });
interface Run { ok: boolean; error: string | null; times: number; record_ids: number[]; uid: number; system: boolean }
const history = async (rule: string) => {
  await flushAutomationHistory();
  return query<Run>('SELECT ok, error, times, record_ids, uid, system FROM nx_automation_run WHERE rule = $1 ORDER BY id', [rule]);
};

async function addRule(key: string, note: string, values: Record<string, unknown> = {}): Promise<number> {
  await adminA.model('ir.actions.server').create({ key: `${key}.act`, model_name: 'log.task', type: 'update_record', values_json: JSON.stringify({ note }) });
  return (await adminA.model('ir.automation').create({
    key, name: key, model_name: 'log.task', trigger: 'on_write', action: `${key}.act`, filter_domain: JSON.stringify([['name', '=', key]]), ...values,
  })).ids[0]!;
}

describe('automation history', () => {
  it('logs each run of a company rule, not of a preview, and purges old lines', async () => {
    await addRule('ok_rule', "'seen'");
    const task = await aliceA.model('log.task').create({ name: 'ok_rule' });
    await task.write({ status: 'done' });
    expect(await history('ok_rule')).toEqual([{ ok: true, error: null, times: 1, record_ids: [...task.ids], uid: aliceA.uid, system: false }]);

    const rollback = new Error('rollback');
    await expect(runPreview(() => aliceA.transaction(async () => { await task.write({ status: 'open' }); throw rollback; }))).rejects.toBe(rollback);
    expect(await history('ok_rule')).toHaveLength(1);

    await query(`UPDATE nx_automation_run SET created_at = now() - interval '91 days' WHERE rule = 'ok_rule'`);
    await purgeAutomationHistory(rootA);
    expect(await history('ok_rule')).toHaveLength(0);
  });

  it('keeps a failure although the save was rolled back, and counts the same failure once', async () => {
    await addRule('bad_rule', "record.name + fill_text('{nope}', 'log.task', record.id)");
    const task = await aliceA.model('log.task').create({ name: 'bad_rule' });
    for (let i = 0; i < 2; i++) await expect(task.write({ status: 'done' })).rejects.toThrow(/nope/);
    expect((await task.read(['status']))[0]!.status).toBe('open');
    expect(await history('bad_rule')).toMatchObject([{ ok: false, times: 2, uid: aliceA.uid }]);
    await expect(runPreview(() => task.write({ status: 'done' }))).rejects.toThrow(/nope/);
    expect((await history('bad_rule'))[0]!.times).toBe(2);
  });

  it('charges a nested failure to the rule that failed only', async () => {
    await addRule('inner_rule', "fill_text('{gone}', 'log.task', record.id)", { filter_domain: JSON.stringify([['note', '=', 'go']]) });
    await addRule('outer_rule', "'go'");
    const task = await aliceA.model('log.task').create({ name: 'outer_rule' });
    await expect(task.write({ status: 'done' })).rejects.toThrow(/gone/);
    expect(await history('inner_rule')).toMatchObject([{ ok: false }]);
    expect(await history('outer_rule')).toEqual([]);
  });
});

describe('system rules', () => {
  it('cannot be switched off, changed or deleted by accident, and log only what they stop', async () => {
    const id = await addRule('sys_rule', "'x'");
    await query(`UPDATE nx_automation SET system = true WHERE key = 'sys_rule'`);
    const rule = adminA.model('ir.automation').browse(id);
    await expect(rule.write({ active: false })).rejects.toThrow(/system rule/);
    await expect(rule.write({ filter_domain: '[]' })).rejects.toThrow(/system rule/);
    await expect(rule.unlink()).rejects.toThrow(/system rule/);
    await rule.write({ name: 'New name', active: true });
    const task = await aliceA.model('log.task').create({ name: 'sys_rule' });
    await task.write({ status: 'done' });
    expect(await history('sys_rule')).toEqual([]);

    await allowSystemRuleChange(() => rule.write({ active: false }));
    expect((await query(`SELECT enabled, system FROM nx_automation WHERE key = 'sys_rule'`))[0]).toEqual({ enabled: false, system: true });
    await allowSystemRuleChange(async () => { await rule.unlink(); });
    expect(await query(`SELECT 1 FROM nx_automation WHERE key = 'sys_rule'`)).toEqual([]);
  });

  it('still fires rules in a tenant whose service tables are one version behind', async () => {
    await addRule('old_rule', "'seen'");
    await query('ALTER TABLE nx_automation RENAME COLUMN system TO system_new');
    await query('ALTER TABLE nx_automation_run RENAME TO nx_automation_run_new');
    try {
      const task = await aliceA.model('log.task').create({ name: 'old_rule' });
      await task.write({ status: 'done' });
      expect((await task.read(['note']))[0]!.note).toBe('seen');
    } finally {
      await query('ALTER TABLE nx_automation RENAME COLUMN system_new TO system');
      await query('ALTER TABLE nx_automation_run_new RENAME TO nx_automation_run');
    }
  });
});

describe('company date rules', () => {
  const run = (at: string) => new AutomationRuleService(adminA).runTimeTriggers(new Date(at));
  const dated = (key: string, note: string, field: 'due_at' | 'day') => addRule(key, note, { trigger: 'on_time', date_field: field, delay_minutes: 0 });
  const from = (key: string, at: string) => query('UPDATE nx_automation SET last_run = $2 WHERE key = $1', [key, new Date(at)]);
  const make = async (name: string, values: Record<string, unknown>) => (await aliceA.model('log.task').create({ name, ...values })).ids[0]!;
  const notes = async (ids: number[]) => (await adminA.model('log.task').browse(ids).read(['note'])).map((row) => row.note);

  it('do not catch up on what came due while they were off', async () => {
    const rule = adminA.model('ir.automation').browse(await dated('company_off', "'seen'", 'due_at'));
    await from('company_off', '2020-01-01T00:00:00Z');
    await rule.write({ name: 'Renamed' });
    expect(new Date((await query<{ last_run: Date }>(`SELECT last_run FROM nx_automation WHERE key = 'company_off'`))[0]!.last_run).getUTCFullYear()).toBe(2020);
    await rule.write({ active: false });
    const missed = await make('company_off', { due_at: '2021-01-01T00:00:00.000Z' });
    await rule.write({ active: true });
    const later = await make('company_off', { due_at: '2031-01-01T00:00:00.000Z' });
    await run('2031-01-02T00:00:00Z');
    expect(await notes([missed, later])).toEqual([null, 'seen']);
    await rule.write({ active: false });
  });

  it('start again when the job that looks at them is switched on', async () => {
    const rule = adminA.model('ir.automation').browse(await dated('company_job', "'seen'", 'due_at'));
    await dated('pack_job', "'seen'", 'due_at');
    const year = async (key: string) => new Date((await query<{ last_run: Date }>('SELECT last_run FROM nx_automation WHERE key = $1', [key]))[0]!.last_run).getUTCFullYear();
    const old = async () => { for (const key of ['company_job', 'pack_job']) await from(key, '2020-01-01T00:00:00Z'); };
    const job = (await adminA.model('ir.cron').create({ key: 'dates', name: 'Dates', interval_number: 15, interval_type: 'minutes', builtin: 'automation.on_time', user_id: adminA.uid, active: true }));
    await old();
    await job.write({ interval_number: 30 });
    expect(await year('company_job')).toBe(2020);
    await job.write({ active: false });
    expect(await year('company_job')).toBe(2020);
    await job.write({ active: true });
    expect(await year('company_job')).toBeGreaterThan(2020);
    expect(await year('pack_job')).toBe(2020); // rules of packs catch up
    await job.unlink();
    await rule.write({ active: false });
    await query(`UPDATE nx_automation SET enabled = false WHERE key = 'pack_job'`);
  });

  it('pass over a record that fails, once, and still do the others', async () => {
    const rule = adminA.model('ir.automation').browse(await dated('company_bad', "record.status == 'done' ? fill_text('{nope}', 'log.task', record.id) : 'seen'", 'due_at'));
    await from('company_bad', '2031-02-01T00:00:00Z');
    const due_at = '2031-02-02T00:00:00.000Z';
    const ids = [await make('company_bad', { due_at }), await make('company_bad', { due_at, status: 'done' }), await make('company_bad', { due_at })];
    await run('2031-02-03T00:00:00Z');
    expect(await notes(ids)).toEqual(['seen', null, 'seen']);
    await run('2031-02-04T00:00:00Z');
    expect(await history('company_bad')).toMatchObject([{ ok: true, record_ids: [ids[0], ids[2]] }, { ok: false, record_ids: [ids[1]], times: 1 }]);
    await rule.write({ active: false });
  });

  it('start a day at local midnight', async () => {
    const rule = adminA.model('ir.automation').browse(await dated('company_day', "'seen'", 'day'));
    await from('company_day', '2031-03-01T05:00:00Z');
    const id = await make('company_day', { day: '2031-03-02' });
    await run('2031-03-01T16:59:00Z'); // 23:59 in Bangkok
    expect(await notes([id])).toEqual([null]);
    await run('2031-03-01T17:01:00Z');
    expect(await notes([id])).toEqual(['seen']);
    await rule.write({ active: false });
  });
});

describe('scheduled company rules', () => {
  it('keep their time of day, and log each run', async () => {
    await adminA.model('ir.actions.server').create({
      key: 'company_daily.1', type: 'create_record', target_model: 'log.task', values_json: JSON.stringify({ name: "'daily'" }),
    });
    const due = new Date('2030-01-07T02:00:00.000Z');
    await adminA.model('ir.cron').create({
      key: 'company_daily', interval_number: 1, interval_type: 'days', nextcall: due.toISOString(), action: 'company_daily.1', user_id: adminA.uid,
    });
    const late = new Date('2030-01-09T02:07:30.000Z');
    expect((await new SchedulerService(rootA).runDue(new Map(), 10, late)).completed).toEqual(['company_daily']);
    const [job] = await query<{ next_run: Date }>(`SELECT next_run FROM nx_scheduled_job WHERE key = 'company_daily'`);
    expect(new Date(job!.next_run).toISOString()).toBe('2030-01-10T02:00:00.000Z');
    expect(await history('company_daily')).toMatchObject([{ ok: true, uid: adminA.uid }]);
  });
});

describe('fill_text', () => {
  it('writes values the way people do, with the reader\'s own rights', async () => {
    const task = await aliceA.model('log.task').create({
      name: 'A', status: 'done', day: '2026-12-31', amount: 1234.5, due_at: '2026-12-31T18:30:00.000Z', owner_id: aliceA.uid,
    });
    const id = task.ids[0]!;
    const env = aliceA.withContext({ tz: 'Asia/Bangkok' });
    expect(await fillText(env, '{name}|{status}|{day}|{amount}|{due_at}|{owner_id}|{note}|{Not}', 'log.task', id))
      .toBe('A|Done|31/12/2026|1,234.5|01/01/2027 01:30|||{Not}');
    expect(await fillText(rootA, '{owner_id}', 'log.task', id)).toBe('Alice');
    expect(await evaluateEnvExpression(env, "fill_text('งาน {name}', 'log.task', 1 * n)", { n: id })).toBe('งาน A');
    await rootA.model('log.task').browse(id).write({ cost: 5 });
    expect(await fillText(env, '{name}:{cost}', 'log.task', id)).toBe('A:');
    expect(await fillText(env, '{cost}', 'log.task', id)).toBe('');
    expect(await fillText(rootA, '{cost}', 'log.task', id)).toBe('5');
    await expect(fillText(env, '{secret}', 'log.task', id)).rejects.toThrow(/secret/);
    const [secret] = (await rootA.model('log.secret').create({ label: 'top' })).ids;
    await expect(fillText(env, '{label}', 'log.secret', secret!)).rejects.toThrow();
  });
});
