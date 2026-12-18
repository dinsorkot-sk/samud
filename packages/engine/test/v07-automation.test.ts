import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AccessError, PgliteTenantManager, SchedulerService, SUPERUSER_ID, ensureSecurityTables, securityModels, writeModuleSecurity,
  type Env, type ModelDef, type TenantHandle,
} from '../src/index.js';
import { configAccess, configModels, configRules } from '../src/base/config-models.js';

const all = { read: true, write: true, create: true, unlink: true };

const models: ModelDef[] = [
  ...securityModels,
  ...configModels,
  {
    name: 'v07.task',
    origin: 'module',
    fields: {
      name: { type: 'char', required: true },
      status: { type: 'selection', selection: [['open', 'Open'], ['done', 'Done']], default: 'open' },
      due_at: { type: 'datetime' },
      note: { type: 'char' },
    },
  },
  {
    name: 'v07.secret',
    origin: 'module',
    fields: {
      label: { type: 'char', required: true },
    },
  },
];

let mgr: PgliteTenantManager;
let tenantA: TenantHandle;
let tenantB: TenantHandle;
let rootA: Env;
let adminA: Env;
let aliceA: Env;
let adminB: Env;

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
    { model: 'v07.task', group: 'base.group_user', perms: all },
    { model: 'v07.secret', group: 'base.group_system', perms: all },
  ], configRules);
  return {
    root,
    admin: handle.env({ uid: adminUid! }),
    alice: handle.env({ uid: aliceUid! }),
  };
}

beforeAll(async () => {
  mgr = new PgliteTenantManager({ models: async () => models });
  tenantA = await mgr.open('v07-auto-a');
  tenantB = await mgr.open('v07-auto-b');
  ({ root: rootA, admin: adminA, alice: aliceA } = await setupTenant(tenantA));
  ({ admin: adminB } = await setupTenant(tenantB));
}, 60_000);

afterAll(() => mgr.closeAll());

describe('ir.cron observability and run_now', () => {
  it('exposes next_run, last_run, and last_error as readonly computed fields and executes via run_now', async () => {
    await adminA.model('ir.actions.server').create({
      key: 'v07.create_task',
      name: 'Create scheduled task',
      model_name: 'v07.task',
      type: 'create_record',
      target_model: 'v07.task',
      values_json: JSON.stringify({ name: "'Cron Task'", status: "'open'" }),
    });

    const future = new Date(Date.now() + 3_600_000).toISOString();
    const [cronId] = (await adminA.model('ir.cron').create({
      name: 'Hourly Task Creator',
      key: 'v07.hourly_task',
      interval_number: 1,
      interval_type: 'hours',
      nextcall: future,
      action: 'v07.create_task',
      user_id: aliceA.uid,
      active: true,
    })).ids as number[];

    const [before] = await adminA.model('ir.cron').browse(cronId!).read(['next_run', 'last_run', 'last_error']);
    expect(before!.next_run).toBeInstanceOf(Date);
    expect(before!.last_run).toBeNull();
    expect(before!.last_error).toBeNull();

    // Readonly runtime fields reject direct writes
    await expect(adminA.model('ir.cron').browse(cronId!).write({ last_error: 'tampered' })).rejects.toThrow();

    // Run Now executes immediately as user_id (alice) without shifting next_run
    const result = await adminA.model('ir.cron').browse(cronId!).call('run_now') as Array<{ id: number; key: string; ok: boolean; error: string | null }>;
    expect(result).toEqual([{ id: cronId, key: 'v07.hourly_task', ok: true, error: null }]);

    const tasks = await aliceA.model('v07.task').searchRead([['name', '=', 'Cron Task']], ['name', 'status']);
    expect(tasks).toHaveLength(1);

    const [after] = await adminA.model('ir.cron').browse(cronId!).read(['next_run', 'last_run', 'last_error']);
    expect(after!.last_run).toBeInstanceOf(Date);
    expect(after!.last_error).toBeNull();
    expect((after!.next_run as Date).getTime()).toBe((before!.next_run as Date).getTime());

    // Tenant B remains completely isolated
    expect(await adminB.model('v07.task').searchCount([])).toBe(0);
  });

  it('respects user_id ACL (never bypasses sudo), records last_error on failure, and blocks non-admins & superuser escalation', async () => {
    await adminA.model('ir.actions.server').create({
      key: 'v07.create_secret',
      name: 'Create secret',
      model_name: 'v07.secret',
      type: 'create_record',
      target_model: 'v07.secret',
      values_json: JSON.stringify({ label: "'top-secret'" }),
    });

    // Cron configured to run as alice (who has NO ACL on v07.secret)
    const [restrictedCronId] = (await adminA.model('ir.cron').create({
      name: 'Restricted Secret Cron',
      key: 'v07.restricted_secret',
      interval_number: 1,
      interval_type: 'days',
      action: 'v07.create_secret',
      user_id: aliceA.uid,
      active: true,
    })).ids as number[];

    // Non-admin cannot call run_now on ir.cron or SchedulerService.runNow
    await expect(aliceA.model('ir.cron').browse(restrictedCronId!).call('run_now')).rejects.toBeInstanceOf(AccessError);
    await expect(new SchedulerService(aliceA).runNow('v07.restricted_secret')).rejects.toBeInstanceOf(AccessError);

    // Admin calls run_now -> runs as alice -> fails ACL -> records last_error, creates 0 secrets
    const res = await adminA.model('ir.cron').browse(restrictedCronId!).call('run_now') as Array<{ id: number; key: string; ok: boolean; error: string | null }>;
    expect(res).toHaveLength(1);
    expect(res[0]!.ok).toBe(false);
    expect(res[0]!.error).toBeTruthy();

    expect(await adminA.model('v07.secret').searchCount([])).toBe(0);

    const [row] = await adminA.model('ir.cron').browse(restrictedCronId!).read(['last_run', 'last_error']);
    expect(row!.last_run).toBeInstanceOf(Date);
    expect(row!.last_error).toBe(res[0]!.error);

    // Superuser-owned job cannot be triggered by a non-superuser admin
    const [suCronId] = (await rootA.model('ir.cron').create({
      name: 'Superuser Secret Cron',
      key: 'v07.su_secret',
      interval_number: 1,
      interval_type: 'days',
      action: 'v07.create_secret',
      user_id: SUPERUSER_ID,
      active: true,
    })).ids as number[];

    await expect(adminA.model('ir.cron').browse(suCronId!).call('run_now')).rejects.toBeInstanceOf(AccessError);
    const suRes = await rootA.model('ir.cron').browse(suCronId!).call('run_now') as Array<{ ok: boolean }>;
    expect(suRes[0]!.ok).toBe(true);
    expect(await rootA.model('v07.secret').searchCount([])).toBe(1);
  });
});

describe('ir.automation observability', () => {
  it('exposes last_run and last_error via ORM for time-based rules', async () => {
    await adminA.model('ir.actions.server').create({
      key: 'v07.mark_overdue',
      name: 'Mark overdue',
      model_name: 'v07.task',
      type: 'update_record',
      values_json: JSON.stringify({ status: "'done'", note: "'auto-closed'" }),
    });

    const [ruleId] = (await adminA.model('ir.automation').create({
      name: 'Auto-close due tasks',
      key: 'v07.auto_close_due',
      model_name: 'v07.task',
      trigger: 'on_time',
      date_field: 'due_at',
      delay_minutes: 0,
      filter_domain: JSON.stringify([['status', '=', 'open']]),
      action: 'v07.mark_overdue',
      active: true,
    })).ids as number[];

    const [initial] = await adminA.model('ir.automation').browse(ruleId!).read(['last_run', 'last_error']);
    expect(initial!.last_run).toBeInstanceOf(Date);
    expect(initial!.last_error).toBeNull();

    // Create a task whose due_at is just after the watermark and in the past relative to run time
    const watermark = (initial!.last_run as Date).getTime();
    const dueAt = new Date(watermark + 1_000).toISOString();
    const [taskId] = (await aliceA.model('v07.task').create({
      name: 'Due soon',
      status: 'open',
      due_at: dueAt,
    })).ids as number[];

    // Trigger via builtin automation.on_time cron using run_now with future timestamp
    const [timeCronId] = (await adminA.model('ir.cron').create({
      name: 'Time Automations',
      key: 'v07.time_runner',
      interval_number: 5,
      interval_type: 'minutes',
      builtin: 'automation.on_time',
      user_id: aliceA.uid,
      active: true,
    })).ids as number[];

    const runAt = new Date(watermark + 60_000);
    const runRes = await new SchedulerService(adminA).runNow('v07.time_runner', runAt);
    expect(runRes.ok).toBe(true);

    const [task] = await aliceA.model('v07.task').browse(taskId!).read(['status', 'note']);
    expect(task).toMatchObject({ status: 'done', note: 'auto-closed' });

    const [afterRule] = await adminA.model('ir.automation').browse(ruleId!).read(['last_run', 'last_error']);
    expect((afterRule!.last_run as Date).getTime()).toBeGreaterThanOrEqual(runAt.getTime());
    expect(afterRule!.last_error).toBeNull();

    // Readonly check on ir.automation.last_error
    await expect(adminA.model('ir.automation').browse(ruleId!).write({ last_error: 'nope' })).rejects.toThrow();

    // Also verify run_now ORM call works on builtin cron
    const ormRes = await adminA.model('ir.cron').browse(timeCronId!).call('run_now') as Array<{ ok: boolean }>;
    expect(ormRes[0]!.ok).toBe(true);
  });
});
