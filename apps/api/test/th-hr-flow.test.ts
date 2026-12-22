import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ButtonService, ServerActionService, type Env, type TenantHandle } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/engine/auth.service';
import { EngineService } from '../src/engine/engine.service';

describe('th_hr V08-T1 starter pack lifecycle', { timeout: 120_000 }, () => {
  const TENANT = `hr_flow_${Date.now().toString(36)}`;
  const ADMIN_PASSWORD = 'hr-flow-admin-password';

  let app: INestApplication;
  let base: URL;
  let engine: EngineService;
  let handle: TenantHandle;
  let su: Env;
  let adminToken: string;

  let companyA: number;
  let companyB: number;
  let hrUserGroupId: number;
  let hrManagerGroupId: number;
  let baseGroupId: number;

  let hrUserA: Env;
  let hrManagerA: Env;
  let hrManagerB: Env;
  let nonHrUserA: Env;

  beforeAll(async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('SAMUD_DB', 'pglite');
    vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
    vi.stubEnv('SAMUD_TENANTS', TENANT);
    vi.stubEnv('SAMUD_MODULES', 'base');

    app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
    await app.listen(0, '127.0.0.1');
    base = new URL(await app.getUrl());
    engine = app.get(EngineService);
    handle = await engine.tenant(TENANT);
    su = handle.env({ uid: 1 });

    [companyA] = (await su.model('res.company').search([], { limit: 1, order: 'id' })).ids;
    const [thbId] = (await su.model('res.currency').search([['name', '=', 'THB']], { limit: 1 })).ids;
    if (thbId) await su.model('res.company').browse(companyA!).write({ currency_id: thbId });

    [companyB] = (await su.model('res.company').create({
      name: 'Subsidiary Co., Ltd.',
      ...(thbId ? { currency_id: thbId } : {}),
    })).ids;

    await app.get(AuthService).provisionPassword(TENANT, 'admin', ADMIN_PASSWORD);
    const loginRes = await fetch(new URL('/api/auth/login', base), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenant: TENANT, login: 'admin', password: ADMIN_PASSWORD }),
    });
    expect(loginRes.status).toBe(200);
    adminToken = ((await loginRes.json()) as { accessToken: string }).accessToken;

    // Apply th_hr via HTTP endpoint
    const applyRes = await fetch(new URL('/api/packs/th_hr/apply', base), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ params: { company: companyA } }),
    });
    const applyBody = (await applyRes.json()) as { created?: { models?: number }; message?: string };
    expect(applyRes.status, JSON.stringify(applyBody)).toBe(200);
    expect(applyBody.created?.models).toBe(6);

    [hrUserGroupId] = (await su.model('res.groups').search([['code', '=', 'th_hr.user']], { limit: 1 })).ids;
    [hrManagerGroupId] = (await su.model('res.groups').search([['code', '=', 'th_hr.manager']], { limit: 1 })).ids;
    [baseGroupId] = (await su.model('res.groups').search([['code', '=', 'base.group_user']], { limit: 1 })).ids;
    expect(hrUserGroupId).toBeGreaterThan(0);
    expect(hrManagerGroupId).toBeGreaterThan(0);
    expect(baseGroupId).toBeGreaterThan(0);

    const [uidHrUserA] = (await su.model('res.users').create({
      name: 'HR Staff A',
      login: 'hr.user.a@samud.test',
      company_id: companyA,
      company_ids: [companyA!],
      group_ids: [{ op: 'set', ids: [hrUserGroupId!] }],
    })).ids;
    const [uidHrManagerA] = (await su.model('res.users').create({
      name: 'HR Manager A',
      login: 'hr.mgr.a@samud.test',
      company_id: companyA,
      company_ids: [companyA!],
      group_ids: [{ op: 'set', ids: [hrManagerGroupId!] }],
    })).ids;
    const [uidHrManagerB] = (await su.model('res.users').create({
      name: 'HR Manager B',
      login: 'hr.mgr.b@samud.test',
      company_id: companyB,
      company_ids: [companyB!],
      group_ids: [{ op: 'set', ids: [hrManagerGroupId!] }],
    })).ids;
    const [uidNonHrA] = (await su.model('res.users').create({
      name: 'Regular Employee A',
      login: 'nonhr.a@samud.test',
      company_id: companyA,
      company_ids: [companyA!],
      group_ids: [{ op: 'set', ids: [baseGroupId!] }],
    })).ids;

    hrUserA = handle.env({ uid: uidHrUserA!, companyIds: [companyA!] });
    hrManagerA = handle.env({ uid: uidHrManagerA!, companyIds: [companyA!] });
    hrManagerB = handle.env({ uid: uidHrManagerB!, companyIds: [companyB!] });
    nonHrUserA = handle.env({ uid: uidNonHrA!, companyIds: [companyA!] });
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    vi.unstubAllEnvs();
  });

  it('re-applies idempotently via /api/packs/th_hr/apply and seeds Thai default leave types', async () => {
    const reapplyRes = await fetch(new URL('/api/packs/th_hr/apply', base), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ params: { company: companyA } }),
    });
    expect(reapplyRes.status).toBe(200);

    const leaveTypes = await hrUserA.model('x_hr_leave_type').searchRead(
      [],
      ['x_code', 'x_name', 'x_paid', 'x_max_days', 'x_active'],
      { order: 'x_code asc' },
    );
    const byCode = new Map(leaveTypes.map((lt) => [lt.x_code as string, lt]));

    expect(byCode.get('ANNUAL')).toMatchObject({ x_paid: true, x_max_days: 6, x_active: true });
    expect(String(byCode.get('ANNUAL')?.x_name)).toContain('ลาพักร้อน');

    expect(byCode.get('SICK')).toMatchObject({ x_paid: true, x_max_days: 30, x_active: true });
    expect(String(byCode.get('SICK')?.x_name)).toContain('ลาป่วย');

    expect(byCode.get('BUSINESS')).toMatchObject({ x_paid: true, x_max_days: 3, x_active: true });
    expect(String(byCode.get('BUSINESS')?.x_name)).toContain('ลากิจ');

    expect(byCode.get('UNPAID')).toMatchObject({ x_paid: false, x_max_days: 0, x_active: true });
    expect(String(byCode.get('UNPAID')?.x_name)).toContain('ลาไม่รับค่าจ้าง');
  });

  it('runs the full HR lifecycle: department -> employee -> contract -> leave -> attendance', async () => {
    // 1. Department (manager creates, user can read)
    const [deptId] = (await hrManagerA.model('x_hr_department').create({
      x_code: 'ENG',
      x_name: 'Engineering',
      x_manager_id: hrManagerA.uid,
      x_company_id: companyA,
    })).ids;
    expect(deptId).toBeGreaterThan(0);

    // Non-manager cannot create departments
    await expect(hrUserA.model('x_hr_department').create({
      x_code: 'OPS',
      x_name: 'Operations',
      x_company_id: companyA,
    })).rejects.toThrow(/not allowed/i);

    // 2. Employee with EMP/ sequence & default 60000 personal tax allowance
    const [empId] = (await hrUserA.model('x_hr_employee').create({
      x_name: 'Somchai Jaidee',
      x_tax_id: '1100700123456',
      x_sso_no: '1100700123456',
      x_email: 'somchai@samud.test',
      x_phone: '081-234-5678',
      x_department_id: deptId,
      x_job_title: 'Senior Software Engineer',
      x_hire_date: '2026-01-15',
      x_bank_name: 'KBANK',
      x_bank_account: '123-4-56789-0',
      x_state: 'active',
      x_company_id: companyA,
    })).ids;
    const [emp] = await hrUserA.model('x_hr_employee').browse(empId!).read([
      'x_code', 'x_name', 'x_tax_allowance', 'x_state', 'x_active',
    ]);
    expect(String(emp?.x_code)).toMatch(/^EMP\/\d{4}$/);
    expect(emp?.x_tax_allowance).toBe(60000);
    expect(emp?.x_state).toBe('active');
    expect(emp?.x_active).toBe(true);

    // 3. Contract with CTR/ sequence and lifecycle transitions (draft -> running -> expired, plus cancel)
    const [contractId] = (await hrUserA.model('x_hr_contract').create({
      x_employee_id: empId,
      x_date_start: '2026-01-15',
      x_wage: 50000,
      x_allowance: 5000,
      x_sso_enrolled: true,
      x_pvd_rate: 5,
      x_company_id: companyA,
    })).ids;
    const [draftContract] = await hrUserA.model('x_hr_contract').browse(contractId!).read(['x_name', 'x_state']);
    expect(String(draftContract?.x_name)).toMatch(/^CTR\/\d{4}$/);
    expect(draftContract?.x_state).toBe('draft');

    // Direct state write is blocked by ir.lifecycle
    await expect(hrUserA.model('x_hr_contract').browse(contractId!).write({ x_state: 'running' }))
      .rejects.toThrow(/transition/i);

    // Activate contract (draft -> running)
    await new ButtonService(hrUserA).execute('x_hr_contract', [contractId!], {
      action: 'th_hr.contract_activate',
    });
    const [runningContract] = await hrUserA.model('x_hr_contract').browse(contractId!).read(['x_state']);
    expect(runningContract?.x_state).toBe('running');

    // Expire contract (running -> expired) and verify lock
    const [tempContractId] = (await hrUserA.model('x_hr_contract').create({
      x_employee_id: empId,
      x_date_start: '2025-01-01',
      x_date_end: '2025-12-31',
      x_wage: 45000,
      x_company_id: companyA,
    })).ids;
    await new ButtonService(hrUserA).execute('x_hr_contract', [tempContractId!], {
      action: 'th_hr.contract_activate',
    });
    await new ButtonService(hrUserA).execute('x_hr_contract', [tempContractId!], {
      action: 'th_hr.contract_expire',
    });
    const [expiredContract] = await hrUserA.model('x_hr_contract').browse(tempContractId!).read(['x_state']);
    expect(expiredContract?.x_state).toBe('expired');
    await expect(hrUserA.model('x_hr_contract').browse(tempContractId!).write({ x_wage: 99999 }))
      .rejects.toThrow(/lock|frozen|read-only/i);

    // Cancel contract (draft -> cancelled)
    const [cancelContractId] = (await hrUserA.model('x_hr_contract').create({
      x_employee_id: empId,
      x_date_start: '2026-02-01',
      x_wage: 40000,
      x_company_id: companyA,
    })).ids;
    await new ButtonService(hrUserA).execute('x_hr_contract', [cancelContractId!], {
      action: 'th_hr.contract_cancel',
    });
    const [cancelledContract] = await hrUserA.model('x_hr_contract').browse(cancelContractId!).read(['x_state']);
    expect(cancelledContract?.x_state).toBe('cancelled');

    // 4. Leave Request (LV/ sequence, x_days > 0 validation, submit, manager-only approve/refuse)
    const [annualTypeId] = (await hrUserA.model('x_hr_leave_type').search([['x_code', '=', 'ANNUAL']], { limit: 1 })).ids;
    expect(annualTypeId).toBeGreaterThan(0);

    // Validation: x_days <= 0 must be rejected
    await expect(hrUserA.model('x_hr_leave').create({
      x_employee_id: empId,
      x_leave_type_id: annualTypeId,
      x_date_from: '2026-04-13',
      x_date_to: '2026-04-15',
      x_days: 0,
      x_company_id: companyA,
    })).rejects.toThrow(/greater than zero|days/i);

    const [leaveId] = (await hrUserA.model('x_hr_leave').create({
      x_employee_id: empId,
      x_leave_type_id: annualTypeId,
      x_date_from: '2026-04-13',
      x_date_to: '2026-04-15',
      x_days: 3,
      x_reason: 'Songkran family trip',
      x_company_id: companyA,
    })).ids;
    const [draftLeave] = await hrUserA.model('x_hr_leave').browse(leaveId!).read(['x_name', 'x_state']);
    expect(String(draftLeave?.x_name)).toMatch(/^LV\/\d{4}$/);
    expect(draftLeave?.x_state).toBe('draft');

    // Submit leave request (HR User allowed)
    await new ButtonService(hrUserA).execute('x_hr_leave', [leaveId!], {
      action: 'th_hr.leave_submit',
    });
    const [submittedLeave] = await hrUserA.model('x_hr_leave').browse(leaveId!).read(['x_state']);
    expect(submittedLeave?.x_state).toBe('submitted');

    // Non-manager (th_hr.user) CANNOT approve or refuse (neither via ButtonService nor ServerActionService)
    await expect(new ButtonService(hrUserA).execute('x_hr_leave', [leaveId!], {
      action: 'th_hr.leave_approve',
    })).rejects.toThrow(/not allowed|group|permission|forbidden/i);

    await expect(new ServerActionService(hrUserA).run('th_hr.leave_approve', {
      model: 'x_hr_leave',
      ids: [leaveId!],
    })).rejects.toThrow(/not allowed|group|permission|forbidden/i);

    await expect(new ButtonService(hrUserA).execute('x_hr_leave', [leaveId!], {
      action: 'th_hr.leave_refuse',
    })).rejects.toThrow(/not allowed|group|permission|forbidden/i);

    // HR Manager approves
    await new ButtonService(hrManagerA).execute('x_hr_leave', [leaveId!], {
      action: 'th_hr.leave_approve',
    });
    const [approvedLeave] = await hrManagerA.model('x_hr_leave').browse(leaveId!).read(['x_state']);
    expect(approvedLeave?.x_state).toBe('approved');

    // Approved leave is locked
    await expect(hrManagerA.model('x_hr_leave').browse(leaveId!).write({ x_days: 5 }))
      .rejects.toThrow(/lock|frozen|read-only/i);

    // 5. Attendance entry
    const [attId] = (await hrUserA.model('x_hr_attendance').create({
      x_employee_id: empId,
      x_work_date: '2026-03-02',
      x_check_in: '09:00',
      x_check_out: '19:30',
      x_worked_hours: 8,
      x_overtime_hours: 1.5,
      x_note: 'Release night support',
      x_company_id: companyA,
    })).ids;
    const [att] = await hrUserA.model('x_hr_attendance').browse(attId!).read([
      'x_worked_hours', 'x_overtime_hours', 'x_check_in', 'x_check_out',
    ]);
    expect(att).toMatchObject({
      x_worked_hours: 8,
      x_overtime_hours: 1.5,
      x_check_in: '09:00',
      x_check_out: '19:30',
    });

    await expect(hrUserA.model('x_hr_attendance').create({
      x_employee_id: empId,
      x_work_date: '2026-03-03',
      x_worked_hours: -1,
      x_company_id: companyA,
    })).rejects.toThrow(/positive/i);
  });

  it('enforces multi-company isolation and denies non-HR users', async () => {
    const [deptAId] = (await hrManagerA.model('x_hr_department').create({
      x_code: 'FIN',
      x_name: 'Finance A',
      x_company_id: companyA,
    })).ids;
    const [empAId] = (await hrManagerA.model('x_hr_employee').create({
      x_name: 'Confidential Employee A',
      x_department_id: deptAId,
      x_company_id: companyA,
    })).ids;
    const [contractAId] = (await hrManagerA.model('x_hr_contract').create({
      x_employee_id: empAId,
      x_date_start: '2026-01-01',
      x_wage: 80000,
      x_company_id: companyA,
    })).ids;
    const [attAId] = (await hrManagerA.model('x_hr_attendance').create({
      x_employee_id: empAId,
      x_work_date: '2026-03-05',
      x_worked_hours: 8,
      x_company_id: companyA,
    })).ids;

    // Company B HR Manager cannot see or edit Company A's employee, contract, department, or attendance
    expect((await hrManagerB.model('x_hr_department').search([['id', '=', deptAId!]])).ids).toEqual([]);
    expect((await hrManagerB.model('x_hr_employee').search([['id', '=', empAId!]])).ids).toEqual([]);
    expect((await hrManagerB.model('x_hr_contract').search([['id', '=', contractAId!]])).ids).toEqual([]);
    expect((await hrManagerB.model('x_hr_attendance').search([['id', '=', attAId!]])).ids).toEqual([]);

    await expect(hrManagerB.model('x_hr_employee').browse(empAId!).write({ x_name: 'Tampered' }))
      .rejects.toThrow(/Record rules forbid write/i);
    await expect(hrManagerB.model('x_hr_contract').browse(contractAId!).write({ x_wage: 1 }))
      .rejects.toThrow(/Record rules forbid write/i);

    // Non-HR user in Company A cannot read HR models
    await expect(nonHrUserA.model('x_hr_employee').search([])).rejects.toThrow(/not allowed/i);
    await expect(nonHrUserA.model('x_hr_contract').search([])).rejects.toThrow(/not allowed/i);
    await expect(nonHrUserA.model('x_hr_leave').search([])).rejects.toThrow(/not allowed/i);
  });
});
