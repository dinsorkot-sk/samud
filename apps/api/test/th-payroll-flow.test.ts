import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ButtonService, ServerActionService, type Env, type TenantHandle } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/engine/auth.service';
import { EngineService } from '../src/engine/engine.service';
import { printHtml } from './report-print';

interface GoldenFixture {
  label: string;
  name: string;
  wage: number;
  ssoEnrolled: boolean;
  pvdRate: number;
  bankName: string;
  bankAccount: string;
  expected: {
    gross: number;
    ssoEmp: number;
    ssoEr: number;
    pvdEmp: number;
    taxableAnnual: number;
    whtPnd1: number;
    netPay: number;
  };
}

const GOLDEN_FIXTURES: GoldenFixture[] = [
  {
    label: 'Case 1: Low salary (15,000 THB, SSO enrolled)',
    name: 'Nida Low',
    wage: 15000,
    ssoEnrolled: true,
    pvdRate: 0,
    bankName: 'SCB',
    bankAccount: '111-2-33333-1',
    expected: {
      gross: 15000,
      ssoEmp: 750,
      ssoEr: 750,
      pvdEmp: 0,
      taxableAnnual: 21000,
      whtPnd1: 0,
      netPay: 14250,
    },
  },
  {
    label: 'Case 2: Mid salary (35,000 THB, SSO enrolled)',
    name: 'Somchai Mid',
    wage: 35000,
    ssoEnrolled: true,
    pvdRate: 0,
    bankName: 'KBANK',
    bankAccount: '222-3-44444-2',
    expected: {
      gross: 35000,
      ssoEmp: 750,
      ssoEr: 750,
      pvdEmp: 0,
      taxableAnnual: 251000,
      whtPnd1: 420.83,
      netPay: 33829.17,
    },
  },
  {
    label: 'Case 3: High salary (80,000 THB, SSO enrolled + 5% PVD)',
    name: 'Suda High',
    wage: 80000,
    ssoEnrolled: true,
    pvdRate: 5,
    bankName: 'BBL',
    bankAccount: '333-4-55555-3',
    expected: {
      gross: 80000,
      ssoEmp: 750,
      ssoEr: 750,
      pvdEmp: 4000,
      taxableAnnual: 743000,
      whtPnd1: 5329.17,
      netPay: 69920.83,
    },
  },
  {
    label: 'Case 4: Executive salary (200,000 THB, SSO enrolled)',
    name: 'Arthit Exec',
    wage: 200000,
    ssoEnrolled: true,
    pvdRate: 0,
    bankName: 'KTB',
    bankAccount: '444-5-66666-4',
    expected: {
      gross: 200000,
      ssoEmp: 750,
      ssoEr: 750,
      pvdEmp: 0,
      taxableAnnual: 2231000,
      whtPnd1: 36191.67,
      netPay: 163058.33,
    },
  },
  {
    label: 'Case 5: Non-SSO contractor/employee (30,000 THB, x_sso_enrolled=false)',
    name: 'Krit Contractor',
    wage: 30000,
    ssoEnrolled: false,
    pvdRate: 0,
    bankName: 'BAY',
    bankAccount: '555-6-77777-5',
    expected: {
      gross: 30000,
      ssoEmp: 0,
      ssoEr: 0,
      pvdEmp: 0,
      taxableAnnual: 200000,
      whtPnd1: 208.33,
      netPay: 29791.67,
    },
  },
];

describe('th_payroll V08-T2 starter pack — Thai SSO, PND1/PND1Kor, GL posting, golden fixtures', { timeout: 120_000 }, () => {
  const TENANT = `payroll_flow_${Date.now().toString(36)}`;
  const ADMIN_PASSWORD = 'payroll-flow-admin-password';

  let app: INestApplication;
  let base: URL;
  let engine: EngineService;
  let handle: TenantHandle;
  let su: Env;
  let adminToken: string;

  let companyA: number;
  let companyB: number;

  let payrollUserA: Env;
  let payrollManagerA: Env;
  let payrollManagerB: Env;
  let nonPayrollUserA: Env;

  async function applyPack(packName: string, companyId: number) {
    const res = await fetch(new URL(`/api/packs/${packName}/apply`, base), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ params: { company: companyId } }),
    });
    const body = (await res.json()) as Record<string, unknown>;
    expect(res.status, `apply ${packName}: ${JSON.stringify(body)}`).toBe(200);
    return body;
  }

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
    const [thbId] = (await su.model('res.currency').search([['name', '=', 'THB'], ['active', 'in', [true, false]]], { limit: 1 })).ids;
    expect(thbId).toBeGreaterThan(0);
    await su.model('res.currency').browse(thbId!).write({ active: true });
    await su.model('res.company').browse(companyA!).write({ currency_id: thbId });

    [companyB] = (await su.model('res.company').create({
      name: 'Branch Payroll Co., Ltd.',
      currency_id: thbId,
    })).ids;

    // Grant admin access to both Company A and Company B for pack application
    const [adminUid] = (await su.model('res.users').search([['login', '=', 'admin']], { limit: 1 })).ids;
    if (adminUid) {
      await su.model('res.users').browse(adminUid).write({
        company_ids: [{ op: 'set', ids: [companyA!, companyB!] }],
      });
    }

    await app.get(AuthService).provisionPassword(TENANT, 'admin', ADMIN_PASSWORD);
    const loginRes = await fetch(new URL('/api/auth/login', base), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenant: TENANT, login: 'admin', password: ADMIN_PASSWORD }),
    });
    expect(loginRes.status).toBe(200);
    adminToken = ((await loginRes.json()) as { accessToken: string }).accessToken;

    // Apply prerequisite packs + th_payroll for Company A
    await applyPack('th_accounting', companyA!);
    await applyPack('th_hr', companyA!);
    const payrollApply = await applyPack('th_payroll', companyA!);
    expect((payrollApply.created as { models?: number })?.models).toBe(4);

    // Also seed Company B so multi-company tests have statutory rows in Company B
    await applyPack('th_accounting', companyB!);
    await applyPack('th_hr', companyB!);
    await applyPack('th_payroll', companyB!);

    const [payrollUserGroupId] = (await su.model('res.groups').search([['code', '=', 'th_payroll.user']], { limit: 1 })).ids;
    const [payrollManagerGroupId] = (await su.model('res.groups').search([['code', '=', 'th_payroll.manager']], { limit: 1 })).ids;
    const [baseGroupId] = (await su.model('res.groups').search([['code', '=', 'base.group_user']], { limit: 1 })).ids;
    expect(payrollUserGroupId).toBeGreaterThan(0);
    expect(payrollManagerGroupId).toBeGreaterThan(0);
    expect(baseGroupId).toBeGreaterThan(0);

    const [uidUserA] = (await su.model('res.users').create({
      name: 'Payroll Staff A',
      login: 'payroll.user.a@samud.test',
      company_id: companyA,
      company_ids: [companyA!],
      group_ids: [{ op: 'set', ids: [payrollUserGroupId!] }],
    })).ids;
    const [uidManagerA] = (await su.model('res.users').create({
      name: 'Payroll Manager A',
      login: 'payroll.mgr.a@samud.test',
      company_id: companyA,
      company_ids: [companyA!],
      group_ids: [{ op: 'set', ids: [payrollManagerGroupId!] }],
    })).ids;
    const [uidManagerB] = (await su.model('res.users').create({
      name: 'Payroll Manager B',
      login: 'payroll.mgr.b@samud.test',
      company_id: companyB,
      company_ids: [companyB!],
      group_ids: [{ op: 'set', ids: [payrollManagerGroupId!] }],
    })).ids;
    const [uidNonPayrollA] = (await su.model('res.users').create({
      name: 'Regular User A',
      login: 'regular.a@samud.test',
      company_id: companyA,
      company_ids: [companyA!],
      group_ids: [{ op: 'set', ids: [baseGroupId!] }],
    })).ids;

    payrollUserA = handle.env({ uid: uidUserA!, companyIds: [companyA!] });
    payrollManagerA = handle.env({ uid: uidManagerA!, companyIds: [companyA!] });
    payrollManagerB = handle.env({ uid: uidManagerB!, companyIds: [companyB!] });
    nonPayrollUserA = handle.env({ uid: uidNonPayrollA!, companyIds: [companyA!] });
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    vi.unstubAllEnvs();
  });

  it('re-applies idempotently and seeds statutory SSO config, 8 Thai PIT brackets, payroll COA, and payslip PDF report', async () => {
    await applyPack('th_payroll', companyA!);

    const ssoRows = await payrollUserA.model('x_payroll_sso_config').searchRead(
      [],
      ['x_name', 'x_effective_year', 'x_rate_employee', 'x_rate_employer', 'x_min_wage', 'x_max_wage', 'x_max_contribution'],
    );
    expect(ssoRows).toHaveLength(1);
    expect(ssoRows[0]).toMatchObject({
      x_name: 'SSO 2026',
      x_effective_year: 2026,
      x_rate_employee: 0.05,
      x_rate_employer: 0.05,
      x_min_wage: 1650,
      x_max_wage: 15000,
      x_max_contribution: 750,
    });

    const brackets = await payrollUserA.model('x_payroll_tax_bracket').searchRead(
      [],
      ['x_sequence', 'x_min_income', 'x_max_income', 'x_rate', 'x_base_tax'],
      { order: 'x_sequence asc' },
    );
    expect(brackets).toHaveLength(8);
    expect(brackets.map((b) => b.x_rate)).toEqual([0, 0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35]);
    expect(brackets.map((b) => b.x_base_tax)).toEqual([0, 0, 7500, 27500, 65000, 115000, 365000, 1265000]);

    // Verify all 6 payroll COA accounts exist for Company A without colliding with th_accounting
    const payrollAccounts = await su.model('x_account').searchRead(
      [['x_company_id', '=', companyA], ['x_code', 'in', ['5210', '5220', '2170', '2171', '2172', '2173']]],
      ['x_code', 'x_name', 'x_type'],
      { order: 'x_code asc' },
    );
    expect(payrollAccounts.map((a) => a.x_code)).toEqual(['2170', '2171', '2172', '2173', '5210', '5220']);

    // Verify Payslip PDF report record exists
    const reports = await su.model('ir.actions.report').searchRead(
      [['model_name', '=', 'x_payslip']],
      ['name', 'body_html'],
    );
    expect(reports.length).toBeGreaterThanOrEqual(1);
    expect(String(reports[0]?.body_html)).toContain('x_net_pay');
  });

  it('computes all 5 golden fixtures accurately, posts balanced GL entries, prevents double-posting, and supports PND1 / PND1Kor / bank export', async () => {
    // Create Payroll Run for March 2026
    const [runId] = (await payrollUserA.model('x_payroll_run').create({
      x_year: 2026,
      x_month: 3,
      x_date_from: '2026-03-01',
      x_date_to: '2026-03-31',
      x_pay_date: '2026-03-31',
      x_company_id: companyA,
    })).ids;
    const [runRec] = await payrollUserA.model('x_payroll_run').browse(runId!).read(['x_name', 'x_state']);
    expect(String(runRec?.x_name)).toMatch(/^PAY\/\d{4}$/);
    expect(runRec?.x_state).toBe('draft');

    const slipIds: number[] = [];
    const empIds: number[] = [];
    const contractIds: number[] = [];

    for (const fx of GOLDEN_FIXTURES) {
      const [empId] = (await payrollUserA.model('x_hr_employee').create({
        x_name: fx.name,
        x_bank_name: fx.bankName,
        x_bank_account: fx.bankAccount,
        x_tax_allowance: 60000,
        x_state: 'active',
        x_company_id: companyA,
      })).ids;
      empIds.push(empId!);

      const [contractId] = (await payrollUserA.model('x_hr_contract').create({
        x_employee_id: empId,
        x_date_start: '2026-01-01',
        x_wage: fx.wage,
        x_allowance: 0,
        x_sso_enrolled: fx.ssoEnrolled,
        x_pvd_rate: fx.pvdRate,
        x_company_id: companyA,
      })).ids;
      contractIds.push(contractId!);

      await new ButtonService(payrollUserA).execute('x_hr_contract', [contractId!], {
        action: 'th_hr.contract_activate',
      });

      const [slipId] = (await payrollUserA.model('x_payslip').create({
        x_run_id: runId,
        x_employee_id: empId,
        x_contract_id: contractId,
        x_year: 2026,
        x_month: 3,
        x_date: '2026-03-31',
        x_company_id: companyA,
      })).ids;
      slipIds.push(slipId!);

      // Payroll User computes payslip
      await new ButtonService(payrollUserA).execute('x_payslip', [slipId!], {
        action: 'th_payroll.payslip_compute',
      });

      const [slip] = await payrollUserA.model('x_payslip').browse(slipId!).read([
        'x_name',
        'x_state',
        'x_gross_pay',
        'x_sso_employee',
        'x_sso_employer',
        'x_pvd_employee',
        'x_taxable_annual',
        'x_wht_pnd1',
        'x_net_pay',
        'x_bank_name',
        'x_bank_account',
      ]);

      expect(String(slip?.x_name), fx.label).toMatch(/^SLIP\/\d{4}$/);
      expect(slip?.x_state, fx.label).toBe('computed');
      expect(slip?.x_gross_pay, fx.label).toBe(fx.expected.gross);
      expect(slip?.x_sso_employee, fx.label).toBe(fx.expected.ssoEmp);
      expect(slip?.x_sso_employer, fx.label).toBe(fx.expected.ssoEr);
      expect(slip?.x_pvd_employee, fx.label).toBe(fx.expected.pvdEmp);
      expect(slip?.x_taxable_annual, fx.label).toBe(fx.expected.taxableAnnual);
      expect(slip?.x_wht_pnd1, fx.label).toBe(fx.expected.whtPnd1);
      expect(slip?.x_net_pay, fx.label).toBe(fx.expected.netPay);
      expect(slip?.x_bank_name, fx.label).toBe(fx.bankName);
      expect(slip?.x_bank_account, fx.label).toBe(fx.bankAccount);
    }

    // The payslip has no item table and shows every amount
    const paper = await printHtml(payrollUserA, [['model_name', '=', 'x_payslip']], slipIds[2]!, 'payslip');
    const { gross, ssoEmp, whtPnd1, netPay } = GOLDEN_FIXTURES[2]!.expected;
    for (const amount of [gross, ssoEmp, whtPnd1, netPay]) expect(paper).toContain(amount.toLocaleString('en-US', { minimumFractionDigits: 2 }));
    for (const text of [GOLDEN_FIXTURES[2]!.name, 'งวดเดือน 3/2569', '31 มี.ค. 2569', 'ร่าง ยังไม่อนุมัติ']) expect(paper).toContain(text);
    expect(paper).not.toContain('<table class="rd-items');

    // RBAC: Non-manager (payrollUserA) CANNOT post payslips (neither via ButtonService nor ServerActionService)
    await expect(new ButtonService(payrollUserA).execute('x_payslip', [slipIds[2]!], {
      action: 'th_payroll.payslip_post',
    })).rejects.toThrow(/not allowed|group|permission|forbidden/i);

    await expect(new ServerActionService(payrollUserA).run('th_payroll.payslip_post', {
      model: 'x_payslip',
      ids: [slipIds[2]!],
    })).rejects.toThrow(/not allowed|group|permission|forbidden/i);

    // Payroll Manager posts all 5 payslips and verifies balanced GL journal entries
    for (let i = 0; i < slipIds.length; i++) {
      const slipId = slipIds[i]!;
      const fx = GOLDEN_FIXTURES[i]!;
      await new ButtonService(payrollManagerA).execute('x_payslip', [slipId], {
        action: 'th_payroll.payslip_post',
      });

      const [posted] = await payrollManagerA.model('x_payslip').browse(slipId).read(['x_state', 'x_move_id']);
      expect(posted?.x_state).toBe('posted');
      const moveId = Array.isArray(posted?.x_move_id) ? (posted.x_move_id[0] as number) : (posted?.x_move_id as number);
      expect(moveId).toBeGreaterThan(0);

      // Inspect GL entry via superuser
      const [move] = await su.model('x_move').browse(moveId).read(['x_state', 'x_move_type', 'x_name']);
      expect(move?.x_state).toBe('posted');
      expect(move?.x_move_type).toBe('entry');
      expect(String(move?.x_name)).toMatch(/^JE\/\d{4}$/);

      const lines = await su.model('x_move_line').searchRead(
        [['x_move_id', '=', moveId]],
        ['x_account_id', 'x_debit', 'x_credit'],
      );
      const totalDebit = Math.round(lines.reduce((s, l) => s + Number(l.x_debit || 0), 0) * 100) / 100;
      const totalCredit = Math.round(lines.reduce((s, l) => s + Number(l.x_credit || 0), 0) * 100) / 100;
      const expectedTotal = Math.round((fx.expected.gross + fx.expected.ssoEr) * 100) / 100;
      expect(totalDebit, fx.label).toBe(expectedTotal);
      expect(totalCredit, fx.label).toBe(expectedTotal);
      expect(totalDebit, fx.label).toBe(totalCredit);
    }

    // Double-posting prevention: posting an already-posted payslip must fail and NOT create a second move
    const movesBefore = (await su.model('x_move').search([['x_company_id', '=', companyA], ['x_move_type', '=', 'entry']])).ids.length;
    await expect(new ButtonService(payrollManagerA).execute('x_payslip', [slipIds[2]!], {
      action: 'th_payroll.payslip_post',
    })).rejects.toThrow();
    const movesAfter = (await su.model('x_move').search([['x_company_id', '=', companyA], ['x_move_type', '=', 'entry']])).ids.length;
    expect(movesAfter).toBe(movesBefore);

    // Mark Paid (posted -> paid) and verify lock
    await new ButtonService(payrollManagerA).execute('x_payslip', [slipIds[0]!], {
      action: 'th_payroll.payslip_pay',
    });
    const [paidSlip] = await payrollManagerA.model('x_payslip').browse(slipIds[0]!).read(['x_state']);
    expect(paidSlip?.x_state).toBe('paid');
    await expect(payrollManagerA.model('x_payslip').browse(slipIds[0]!).write({ x_bonus: 9999 }))
      .rejects.toThrow(/lock|frozen|read-only/i);

    // PND1 Monthly (2026-03) totals across all 5 employees
    const marchSlips = await payrollUserA.model('x_payslip').searchRead(
      [['x_year', '=', 2026], ['x_month', '=', 3], ['x_state', 'in', ['posted', 'paid']]],
      ['x_gross_pay', 'x_wht_pnd1', 'x_net_pay', 'x_bank_name', 'x_bank_account'],
    );
    expect(marchSlips).toHaveLength(5);
    const marchGross = Math.round(marchSlips.reduce((s, r) => s + Number(r.x_gross_pay || 0), 0) * 100) / 100;
    const marchWht = Math.round(marchSlips.reduce((s, r) => s + Number(r.x_wht_pnd1 || 0), 0) * 100) / 100;
    expect(marchGross).toBe(360000);
    expect(marchWht).toBe(42150);

    // Verify Bank Payment File fields are populated on all 5 slips
    for (const r of marchSlips) {
      expect(String(r.x_bank_name || '').length).toBeGreaterThan(0);
      expect(String(r.x_bank_account || '').length).toBeGreaterThan(0);
      expect(Number(r.x_net_pay || 0)).toBeGreaterThan(0);
    }

    // Add April 2026 payslip for Case 3 (High salary) to verify PND1Kor Annual totals across months
    const [aprSlipId] = (await payrollUserA.model('x_payslip').create({
      x_employee_id: empIds[2],
      x_contract_id: contractIds[2],
      x_year: 2026,
      x_month: 4,
      x_date: '2026-04-30',
      x_company_id: companyA,
    })).ids;
    await new ButtonService(payrollUserA).execute('x_payslip', [aprSlipId!], {
      action: 'th_payroll.payslip_compute',
    });
    await new ButtonService(payrollManagerA).execute('x_payslip', [aprSlipId!], {
      action: 'th_payroll.payslip_post',
    });

    const annualCase3 = await payrollUserA.model('x_payslip').searchRead(
      [['x_year', '=', 2026], ['x_employee_id', '=', empIds[2]], ['x_state', 'in', ['posted', 'paid']]],
      ['x_gross_pay', 'x_wht_pnd1'],
    );
    expect(annualCase3).toHaveLength(2);
    const annualGrossCase3 = Math.round(annualCase3.reduce((s, r) => s + Number(r.x_gross_pay || 0), 0) * 100) / 100;
    const annualWhtCase3 = Math.round(annualCase3.reduce((s, r) => s + Number(r.x_wht_pnd1 || 0), 0) * 100) / 100;
    expect(annualGrossCase3).toBe(160000);
    expect(annualWhtCase3).toBe(10658.34);
  });

  it('enforces multi-company isolation and RBAC on statutory tables and payroll records', async () => {
    // Non-manager cannot modify SSO config or PIT tax brackets
    const [ssoA] = (await payrollUserA.model('x_payroll_sso_config').search([], { limit: 1 })).ids;
    const [bracketA] = (await payrollUserA.model('x_payroll_tax_bracket').search([], { limit: 1 })).ids;
    await expect(payrollUserA.model('x_payroll_sso_config').browse(ssoA!).write({ x_max_contribution: 999 }))
      .rejects.toThrow(/not allowed/i);
    await expect(payrollUserA.model('x_payroll_tax_bracket').browse(bracketA!).write({ x_rate: 0.99 }))
      .rejects.toThrow(/not allowed/i);

    // Company A payslips and statutory configs are invisible & unwritable to Company B Payroll Manager
    const slipsA = (await payrollManagerA.model('x_payslip').search([], { limit: 5 })).ids;
    expect(slipsA.length).toBeGreaterThan(0);
    expect((await payrollManagerB.model('x_payslip').search([['id', 'in', slipsA]])).ids).toEqual([]);
    expect((await payrollManagerB.model('x_payroll_sso_config').search([['id', '=', ssoA!]])).ids).toEqual([]);
    expect((await payrollManagerB.model('x_payroll_tax_bracket').search([['id', '=', bracketA!]])).ids).toEqual([]);

    await expect(payrollManagerB.model('x_payslip').browse(slipsA[0]!).write({ x_bonus: 1 }))
      .rejects.toThrow(/Record rules forbid write/i);
    await expect(payrollManagerB.model('x_payroll_sso_config').browse(ssoA!).write({ x_max_contribution: 1 }))
      .rejects.toThrow(/Record rules forbid write/i);

    // Non-payroll user in Company A cannot read payroll models
    await expect(nonPayrollUserA.model('x_payslip').search([])).rejects.toThrow(/not allowed/i);
    await expect(nonPayrollUserA.model('x_payroll_run').search([])).rejects.toThrow(/not allowed/i);
    await expect(nonPayrollUserA.model('x_payroll_sso_config').search([])).rejects.toThrow(/not allowed/i);
    await expect(nonPayrollUserA.model('x_payroll_tax_bracket').search([])).rejects.toThrow(/not allowed/i);
  });
});
