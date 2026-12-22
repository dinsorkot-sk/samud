import 'reflect-metadata';
import { ButtonService, ServerActionService, type Env, type TenantHandle } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineService } from '../src/engine/engine.service';
import { PacksService } from '../src/engine/packs.service';

describe('th_project V08-T3 starter pack flow', { timeout: 120_000 }, () => {
  const TENANT = `project_flow_${Date.now().toString(36)}`;
  let engine: EngineService;
  let packs: PacksService;
  let handle: TenantHandle;
  let su: Env;
  let companyA: number;
  let companyB: number;
  let projectUserGroupId: number;
  let projectManagerGroupId: number;
  let userA: Env;
  let managerA: Env;
  let managerB: Env;
  let partnerId: number;
  let stageBacklogId: number;
  let stageInProgressId: number;
  let stageInReviewId: number;
  let stageDoneId: number;

  const idOf = (v: unknown): number | null => {
    if (Array.isArray(v)) return typeof v[0] === 'number' ? v[0] : null;
    return typeof v === 'number' ? v : null;
  };

  beforeAll(async () => {
    vi.stubEnv('SAMUD_DB', 'pglite');
    vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
    vi.stubEnv('SAMUD_TENANTS', TENANT);
    vi.stubEnv('SAMUD_MODULES', 'base');

    engine = new EngineService();
    packs = new PacksService();
    handle = await engine.tenant(TENANT);
    su = handle.env({ uid: 1 });

    [companyA] = (await su.model('res.company').search([], { limit: 1, order: 'id' })).ids;
    const [thbId] = (await su.withContext({ activeTest: false }).model('res.currency').search([['name', '=', 'THB']], { limit: 1 })).ids;
    expect(thbId).toBeGreaterThan(0);
    await su.withContext({ activeTest: false }).model('res.currency').browse(thbId!).write({ active: true });
    await su.model('res.company').browse(companyA!).write({ currency_id: thbId });

    [companyB] = (await su.model('res.company').create({
      name: 'Chiang Mai Consulting Co., Ltd.',
      currency_id: thbId,
    })).ids;

    const freshEnv = async () => handle.env({ uid: 1 });
    for (const packName of ['th_accounting', 'th_project'] as const) {
      const pack = await packs.load(packName);
      await packs.apply(handle, freshEnv, pack, { company: companyA! });
    }
    // Apply th_project to companyB as well so companyB has sequences
    const projectPack = await packs.load('th_project');
    await packs.apply(handle, freshEnv, projectPack, { company: companyB! });

    [projectUserGroupId] = (await su.model('res.groups').search([['code', '=', 'th_project.user']], { limit: 1 })).ids;
    [projectManagerGroupId] = (await su.model('res.groups').search([['code', '=', 'th_project.manager']], { limit: 1 })).ids;
    expect(projectUserGroupId).toBeGreaterThan(0);
    expect(projectManagerGroupId).toBeGreaterThan(0);

    const [uidUserA] = (await su.model('res.users').create({
      name: 'Project Member A',
      login: 'proj.user.a@samud.test',
      company_id: companyA,
      company_ids: [companyA!],
      group_ids: [{ op: 'set', ids: [projectUserGroupId!] }],
    })).ids;
    const [uidManagerA] = (await su.model('res.users').create({
      name: 'Project Manager A',
      login: 'proj.mgr.a@samud.test',
      company_id: companyA,
      company_ids: [companyA!],
      group_ids: [{ op: 'set', ids: [projectManagerGroupId!] }],
    })).ids;
    const [uidManagerB] = (await su.model('res.users').create({
      name: 'Project Manager B',
      login: 'proj.mgr.b@samud.test',
      company_id: companyB,
      company_ids: [companyB!],
      group_ids: [{ op: 'set', ids: [projectManagerGroupId!] }],
    })).ids;

    userA = handle.env({ uid: uidUserA!, companyIds: [companyA!] });
    managerA = handle.env({ uid: uidManagerA!, companyIds: [companyA!] });
    managerB = handle.env({ uid: uidManagerB!, companyIds: [companyB!] });

    [partnerId] = (await su.model('res.partner').create({
      name: 'Siam Digital Client Ltd.',
      email: 'billing@siamdigital.test',
    })).ids;

    const stages = await su.model('x_project_stage').searchRead([], ['x_name', 'x_sequence', 'x_is_closed'], { order: 'x_sequence asc' });
    expect(stages.map((s) => s.x_name)).toEqual(['Backlog', 'In Progress', 'In Review', 'Done']);
    expect(stages[3]?.x_is_closed).toBe(true);

    stageBacklogId = Number(stages[0]!.id);
    stageInProgressId = Number(stages[1]!.id);
    stageInReviewId = Number(stages[2]!.id);
    stageDoneId = Number(stages[3]!.id);
  }, 360_000);

  afterAll(async () => {
    await engine?.onApplicationShutdown();
    vi.unstubAllEnvs();
  });

  it('runs full project -> task kanban -> timesheet -> approve -> draft customer invoice lifecycle and blocks double-billing', async () => {
    // 1. Manager creates a billable project
    const [projectId] = (await managerA.model('x_project').create({
      x_name: 'ERP Rollout Phase 1',
      x_partner_id: partnerId,
      x_hourly_rate: 2500,
      x_budget: 250000,
      x_billable: true,
      x_company_id: companyA,
    })).ids;

    const [project] = await managerA.model('x_project').browse(projectId!).read(['x_code', 'x_state', 'x_billable']);
    expect(String(project?.x_code)).toMatch(/^PRJ\/\d{4}$/);
    expect(project?.x_state).toBe('active');
    expect(project?.x_billable).toBe(true);

    // 2. Project user creates a task and moves it across Kanban stages
    const [taskId] = (await userA.model('x_project_task').create({
      x_name: 'Configure Thai Chart of Accounts',
      x_project_id: projectId,
      x_stage_id: stageBacklogId,
      x_priority: 'high',
      x_planned_hours: 16,
      x_company_id: companyA,
    })).ids;

    const [taskCreated] = await userA.model('x_project_task').browse(taskId!).read(['x_code', 'x_stage_id']);
    expect(String(taskCreated?.x_code)).toMatch(/^TSK\/\d{4}$/);
    expect(idOf(taskCreated?.x_stage_id)).toBe(stageBacklogId);

    for (const nextStage of [stageInProgressId, stageInReviewId, stageDoneId]) {
      await userA.model('x_project_task').browse(taskId!).write({ x_stage_id: nextStage });
      const [moved] = await userA.model('x_project_task').browse(taskId!).read(['x_stage_id']);
      expect(idOf(moved?.x_stage_id)).toBe(nextStage);
    }

    // 3. Project user logs a timesheet and engine computes stored x_amount = x_hours * x_hourly_rate
    const [tsId] = (await userA.model('x_timesheet').create({
      x_date: '2026-06-15',
      x_project_id: projectId,
      x_task_id: taskId,
      x_description: 'Chart of Accounts setup & walkthrough',
      x_hours: 8,
      x_hourly_rate: 2500,
      x_billable: true,
      x_company_id: companyA,
    })).ids;

    const [tsDraft] = await userA.model('x_timesheet').browse(tsId!).read(['x_name', 'x_amount', 'x_state', 'x_move_id']);
    expect(String(tsDraft?.x_name)).toMatch(/^TS\/\d{4}$/);
    expect(tsDraft?.x_amount).toBeCloseTo(20000, 2);
    expect(tsDraft?.x_state).toBe('draft');
    expect(idOf(tsDraft?.x_move_id)).toBeNull();

    // 4. Non-manager cannot approve
    await expect(
      new ButtonService(userA).execute('x_timesheet', [tsId!], { action: 'th_project.timesheet_approve' }),
    ).rejects.toThrow();

    // 5. Manager approves timesheet
    await new ButtonService(managerA).execute('x_timesheet', [tsId!], { action: 'th_project.timesheet_approve' });
    const [tsApproved] = await managerA.model('x_timesheet').browse(tsId!).read(['x_state']);
    expect(tsApproved?.x_state).toBe('approved');

    // Non-manager cannot create invoice either
    await expect(
      new ButtonService(userA).execute('x_timesheet', [tsId!], { action: 'th_project.timesheet_invoice' }),
    ).rejects.toThrow();

    // 6. Manager clicks Create Invoice -> creates draft customer invoice x_move with balanced AR/Rev/VAT lines
    await new ButtonService(managerA).execute('x_timesheet', [tsId!], { action: 'th_project.timesheet_invoice' });
    const [tsInvoiced] = await su.model('x_timesheet').browse(tsId!).read(['x_state', 'x_move_id']);
    expect(tsInvoiced?.x_state).toBe('invoiced');
    const moveId = idOf(tsInvoiced?.x_move_id);
    expect(moveId).toBeGreaterThan(0);

    const [move] = await su.model('x_move').browse(moveId!).read([
      'x_move_type', 'x_state', 'x_partner_id', 'x_journal_id', 'x_company_id', 'x_vat_rate',
    ]);
    expect(move?.x_move_type).toBe('out_invoice');
    expect(move?.x_state).toBe('draft');
    expect(idOf(move?.x_partner_id)).toBe(partnerId);
    expect(idOf(move?.x_company_id)).toBe(companyA);
    expect(move?.x_vat_rate).toBe(7);

    const [salJournal] = await su.model('x_journal').searchRead(
      [['x_code', '=', 'SAL'], ['x_company_id', '=', companyA]],
      ['id'],
      { limit: 1 },
    );
    expect(idOf(move?.x_journal_id)).toBe(Number(salJournal!.id));

    const lines = await su.model('x_move_line').searchRead(
      [['x_move_id', '=', moveId]],
      ['x_account_id', 'x_role', 'x_debit', 'x_credit', 'x_partner_id'],
    );
    expect(lines).toHaveLength(3);

    const accountIds = lines.map((l) => idOf(l.x_account_id)!);
    const accounts = await su.model('x_account').searchRead([['id', 'in', accountIds]], ['x_code']);
    const codeById = new Map(accounts.map((a) => [Number(a.id), String(a.x_code)]));

    const byCode = new Map(lines.map((l) => [codeById.get(idOf(l.x_account_id)!), l]));
    // amount = 20,000; VAT 7% = 1,400; AR total = 21,400
    expect(byCode.get('1120')?.x_debit).toBeCloseTo(21400, 2);
    expect(byCode.get('1120')?.x_credit).toBeCloseTo(0, 2);
    expect(idOf(byCode.get('1120')?.x_partner_id)).toBe(partnerId);

    expect(byCode.get('4100')?.x_debit).toBeCloseTo(0, 2);
    expect(byCode.get('4100')?.x_credit).toBeCloseTo(20000, 2);

    expect(byCode.get('2150')?.x_debit).toBeCloseTo(0, 2);
    expect(byCode.get('2150')?.x_credit).toBeCloseTo(1400, 2);

    const sumDebit = lines.reduce((acc, l) => acc + Number(l.x_debit || 0), 0);
    const sumCredit = lines.reduce((acc, l) => acc + Number(l.x_credit || 0), 0);
    expect(sumDebit).toBeCloseTo(sumCredit, 2);

    // 7. Double-billing is rejected (both via ButtonService and direct ServerActionService)
    await expect(
      new ButtonService(managerA).execute('x_timesheet', [tsId!], { action: 'th_project.timesheet_invoice' }),
    ).rejects.toThrow();
    await expect(
      new ServerActionService(managerA).run('th_project.timesheet_invoice', { model: 'x_timesheet', ids: [tsId!] }),
    ).rejects.toThrow();

    const movesForTs = await su.model('x_move').search([['x_ref', 'ilike', `TS #${tsId} `]]);
    expect(movesForTs.ids).toHaveLength(1);
  });

  it('rejects 0-hour approval and rejects billing non-billable timesheets', async () => {
    const [projectId] = (await managerA.model('x_project').create({
      x_name: 'Internal R&D',
      x_partner_id: partnerId,
      x_hourly_rate: 1500,
      x_billable: false,
      x_company_id: companyA,
    })).ids;

    // 0-hour timesheet cannot be approved
    const [zeroTsId] = (await userA.model('x_timesheet').create({
      x_date: '2026-06-16',
      x_project_id: projectId,
      x_description: 'Empty log',
      x_hours: 0,
      x_hourly_rate: 1500,
      x_billable: true,
      x_company_id: companyA,
    })).ids;
    await expect(
      new ButtonService(managerA).execute('x_timesheet', [zeroTsId!], { action: 'th_project.timesheet_approve' }),
    ).rejects.toThrow(/hours|greater than zero/i);

    // Non-billable timesheet can be approved, but cannot be billed
    const [nonBillableTsId] = (await userA.model('x_timesheet').create({
      x_date: '2026-06-16',
      x_project_id: projectId,
      x_description: 'Internal architecture review',
      x_hours: 4,
      x_hourly_rate: 1500,
      x_billable: false,
      x_company_id: companyA,
    })).ids;

    await new ButtonService(managerA).execute('x_timesheet', [nonBillableTsId!], { action: 'th_project.timesheet_approve' });

    await expect(
      new ButtonService(managerA).execute('x_timesheet', [nonBillableTsId!], { action: 'th_project.timesheet_invoice' }),
    ).rejects.toThrow(/non-billable/i);

    const [stillApproved] = await su.model('x_timesheet').browse(nonBillableTsId!).read(['x_state', 'x_move_id']);
    expect(stillApproved?.x_state).toBe('approved');
    expect(idOf(stillApproved?.x_move_id)).toBeNull();
  });

  it('enforces multi-company isolation on projects, tasks, and timesheets', async () => {
    const [projA] = (await managerA.model('x_project').create({
      x_name: 'Company A Confidential Project',
      x_partner_id: partnerId,
      x_hourly_rate: 2000,
      x_company_id: companyA,
    })).ids;
    const [taskA] = (await managerA.model('x_project_task').create({
      x_name: 'Company A Task',
      x_project_id: projA,
      x_stage_id: stageBacklogId,
      x_company_id: companyA,
    })).ids;
    const [tsA] = (await managerA.model('x_timesheet').create({
      x_date: '2026-06-17',
      x_project_id: projA,
      x_task_id: taskA,
      x_hours: 2,
      x_hourly_rate: 2000,
      x_company_id: companyA,
    })).ids;

    const [projB] = (await managerB.model('x_project').create({
      x_name: 'Company B Project',
      x_partner_id: partnerId,
      x_hourly_rate: 1800,
      x_company_id: companyB,
    })).ids;
    const [taskB] = (await managerB.model('x_project_task').create({
      x_name: 'Company B Task',
      x_project_id: projB,
      x_stage_id: stageBacklogId,
      x_company_id: companyB,
    })).ids;
    const [tsB] = (await managerB.model('x_timesheet').create({
      x_date: '2026-06-17',
      x_project_id: projB,
      x_task_id: taskB,
      x_hours: 3,
      x_hourly_rate: 1800,
      x_company_id: companyB,
    })).ids;

    // Company B manager cannot see Company A records
    expect((await managerB.model('x_project').search([['id', '=', projA]])).ids).toEqual([]);
    expect((await managerB.model('x_project_task').search([['id', '=', taskA]])).ids).toEqual([]);
    expect((await managerB.model('x_timesheet').search([['id', '=', tsA]])).ids).toEqual([]);

    // Company A manager cannot see Company B records
    expect((await managerA.model('x_project').search([['id', '=', projB]])).ids).toEqual([]);
    expect((await managerA.model('x_project_task').search([['id', '=', taskB]])).ids).toEqual([]);
    expect((await managerA.model('x_timesheet').search([['id', '=', tsB]])).ids).toEqual([]);

    // Cross-company write is blocked
    await expect(managerB.model('x_project').browse(projA!).write({ x_name: 'Hijacked' })).rejects.toThrow();
    await expect(managerB.model('x_timesheet').browse(tsA!).write({ x_hours: 99 })).rejects.toThrow();
  });
});
