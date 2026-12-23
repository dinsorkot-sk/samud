import 'reflect-metadata';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TenantHandle } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineService } from '../src/engine/engine.service';
import { PacksService } from '../src/engine/packs.service';

// Dependency order: th_purchasing requires th_inventory >= 2.1.0 and th_accounting >= 1.1.0
const OFFICIAL_TH_PACKS = [
  'th_accounting',
  'th_product',
  'th_inventory',
  'th_sales',
  'th_crm',
  'th_purchasing',
] as const;

describe('Official Thai starter packs', { timeout: 120_000 }, () => {
  const TENANT = `official_th_${Date.now().toString(36)}`;
  let engine: EngineService;
  let packs: PacksService;
  let handle: TenantHandle;
  let mainCompanyId: number;

  beforeAll(async () => {
    vi.stubEnv('SAMUD_DB', 'pglite');
    vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
    vi.stubEnv('SAMUD_TENANTS', TENANT);
    vi.stubEnv('SAMUD_MODULES', 'base');

    engine = new EngineService();
    packs = new PacksService();
    handle = await engine.tenant(TENANT);
    const env = handle.env({ uid: 1 });
    const companies = await env.model('res.company').search([], { limit: 1, order: 'id' });
    expect(companies.ids.length).toBeGreaterThan(0);
    mainCompanyId = companies.ids[0]!;
  // Applies th_accounting + th_product + th_inventory (~140s locally)
  }, 240_000);

  afterAll(async () => {
    await engine?.onApplicationShutdown();
    vi.unstubAllEnvs();
  });

  it('dates documents with the local day, never the UTC day (yesterday before 07:00 in Thailand)', async () => {
    const dir = join(__dirname, '..', 'packs');
    for (const file of (await readdir(dir)).filter((name) => name.endsWith('.json'))) {
      expect(await readFile(join(dir, file), 'utf8'), file).not.toMatch(/(new Date\(\)|\bnow)\.toISOString\(\)\.slice\(0, 10\)/);
    }
  });

  it('PacksService.list() finds all 6 official Thai packs', async () => {
    const listed = await packs.list();
    const names = listed.map((p) => p.name);
    for (const expected of OFFICIAL_TH_PACKS) {
      expect(names).toContain(expected);
    }
  });

  it('applies all 6 official Thai packs cleanly to a fresh tenant', async () => {
    const freshEnv = async () => handle.env({ uid: 1 });

    for (const name of OFFICIAL_TH_PACKS) {
      const pack = await packs.load(name);
      const result = await packs.apply(handle, freshEnv, pack, { company: mainCompanyId });
      expect(result.pack).toBe(name);
      expect(result.created.models).toBeGreaterThan(0);
      expect(result.created.fields).toBeGreaterThan(0);
      expect(result.created.records).toBeGreaterThan(0);
      if (name === 'th_product') expect(result.created.menus).toBe(0);
      else expect(result.created.menus).toBeGreaterThan(0);
      expect(result.created.views).toBeGreaterThan(0);
    }
  // Across the 6 official Thai packs (~190s+ locally, ~246s+ on loaded CI runners) because each schema step reloads the registry.
  }, 480_000);

  it('re-applies an official Thai pack idempotently', async () => {
    const freshEnv = async () => handle.env({ uid: 1 });
    const pack = await packs.load('th_accounting');
    const result = await packs.apply(handle, freshEnv, pack, { company: mainCompanyId });

    expect(result.pack).toBe('th_accounting');
    expect(result.created).toEqual({
      models: 0,
      fields: 0,
      records: 0,
      menus: 0,
      views: 0,
    });
    expect(result.unchanged).toBeGreaterThan(0);
  });

  it('applies th_inventory on a fresh tenant as a non-superuser Settings admin', async () => {
    const t2 = `inv_admin_${Date.now().toString(36)}`;
    vi.stubEnv('SAMUD_TENANTS', `${TENANT},${t2}`);
    const e2 = new EngineService();
    try {
      const h2 = await e2.tenant(t2);
      const su = h2.env({ uid: 1 });
      const [cid] = (await su.model('res.company').search([], { limit: 1 })).ids;
      const [thbId] = (await su.model('res.currency').search([['name', '=', 'THB']], { limit: 1 })).ids;
      if (thbId) await su.model('res.company').browse(cid!).write({ currency_id: thbId });
      const [gid] = (await su.model('res.groups').search([['code', '=', 'base.group_system']])).ids;
      const [uid] = (await su.model('res.users').create({
        name: 'Admin',
        login: 'admin2@test.co',
        company_id: cid,
        company_ids: [cid!],
        group_ids: gid !== undefined ? [gid] : [],
      })).ids;
      const adminEnv = async () => e2.env(t2, uid!, [cid!]);
      for (const dep of ['th_accounting', 'th_product'] as const) {
        await packs.apply(h2, adminEnv, await packs.load(dep), { company: cid! });
      }
      const pack = await packs.load('th_inventory');
      const res = await packs.apply(h2, adminEnv, pack, { company: cid! });
      expect(res.pack).toBe('th_inventory');
    } finally {
      await e2.onApplicationShutdown();
    }
  // Applies th_accounting + th_product + th_inventory (~140s locally)
  }, 240_000);

  it('supports accounting core: COA, journals, double-entry posting, lock dates, and fiscal years', async () => {
    const env = handle.env({ uid: 1 });
    const [company] = await env.model('res.company').browse([mainCompanyId]).read(['currency_id']);
    const currencyId = company!.currency_id as number;

    const accounts = await env.model('x_account').searchRead([['x_company_id', '=', mainCompanyId]], ['x_code', 'x_type']);
    expect(accounts.length).toBeGreaterThanOrEqual(14);
    expect(accounts.map((a) => a.x_code)).toEqual(expect.arrayContaining(['1100', '1110', '1120', '2100', '3100', '4100', '5100', '5200']));

    const journals = await env.model('x_journal').searchRead([['x_company_id', '=', mainCompanyId]], ['x_code', 'x_type']);
    expect(journals.map((j) => j.x_code)).toEqual(expect.arrayContaining(['SAL', 'PUR', 'BNK', 'CSH', 'MISC']));

    const miscJournal = journals.find((j) => j.x_code === 'MISC')!;
    const cashAcc = accounts.find((a) => a.x_code === '1100')!;
    const expAcc = accounts.find((a) => a.x_code === '5200')!;

    // Unbalanced journal entry must be rejected
    const badMove = await env.model('x_move').create({
      x_move_type: 'entry',
      x_company_id: mainCompanyId,
      x_currency_id: currencyId,
      x_company_currency_id: currencyId,
      x_journal_id: miscJournal.id,
      x_date: '2026-07-05',
      x_line_ids: [
        { op: 'create', values: { x_name: 'Office supplies', x_account_id: expAcc.id, x_debit: 500, x_credit: 0, x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: mainCompanyId, x_amount_currency: 500 } },
        { op: 'create', values: { x_name: 'Petty cash', x_account_id: cashAcc.id, x_debit: 0, x_credit: 400, x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: mainCompanyId, x_amount_currency: -400 } },
      ],
    });
    const { ButtonService } = await import('@samud/engine');
    await expect(new ButtonService(env).execute('x_move', badMove.ids, { action: 'th_accounting.move_post' }))
      .rejects.toThrow(/Unbalanced entry/);

    // Lock dates: hard lock 2026-06-30 blocks posting 2026-06-15, allows 2026-07-05
    await env.model('res.company').browse([mainCompanyId]).write({ x_fiscalyear_lock_date: '2026-06-30' });
    const lockedMove = await env.model('x_move').create({
      x_move_type: 'entry',
      x_company_id: mainCompanyId,
      x_currency_id: currencyId,
      x_company_currency_id: currencyId,
      x_journal_id: miscJournal.id,
      x_date: '2026-06-15',
      x_line_ids: [
        { op: 'create', values: { x_name: 'Old expense', x_account_id: expAcc.id, x_debit: 100, x_credit: 0, x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: mainCompanyId, x_amount_currency: 100 } },
        { op: 'create', values: { x_name: 'Old cash', x_account_id: cashAcc.id, x_debit: 0, x_credit: 100, x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: mainCompanyId, x_amount_currency: -100 } },
      ],
    });
    await expect(new ButtonService(env).execute('x_move', lockedMove.ids, { action: 'th_accounting.move_post' }))
      .rejects.toThrow(/lock/i);

    const okMove = await env.model('x_move').create({
      x_move_type: 'entry',
      x_company_id: mainCompanyId,
      x_currency_id: currencyId,
      x_company_currency_id: currencyId,
      x_journal_id: miscJournal.id,
      x_date: '2026-07-05',
      x_line_ids: [
        { op: 'create', values: { x_name: 'Office supplies', x_account_id: expAcc.id, x_debit: 500, x_credit: 0, x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: mainCompanyId, x_amount_currency: 500 } },
        { op: 'create', values: { x_name: 'Petty cash', x_account_id: cashAcc.id, x_debit: 0, x_credit: 500, x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: mainCompanyId, x_amount_currency: -500 } },
      ],
    });
    await new ButtonService(env).execute('x_move', okMove.ids, { action: 'th_accounting.move_post' });
    const [posted] = await okMove.read(['x_name', 'x_state']);
    expect(posted?.x_state).toBe('posted');
    expect(posted?.x_name).toMatch(/^JE\//);

    // Fiscal year lifecycle: open -> closed -> open. Closing a year blocks posting into it (move_closed_fiscal_year_check);
    // it does not change res.company.x_fiscalyear_lock_date, which stays a separate, manually set hard lock date.
    const badFy = await env.model('x_fiscal_year').create({
      x_name: 'FY Invalid', x_date_from: '2026-12-31', x_date_to: '2026-01-01', x_company_id: mainCompanyId,
    });
    await expect(new ButtonService(env).execute('x_fiscal_year', badFy.ids, { action: 'th_accounting.fiscal_year_close' }))
      .rejects.toThrow(/end date/i);

    const fy = await env.model('x_fiscal_year').create({
      x_name: 'FY 2026', x_date_from: '2026-01-01', x_date_to: '2026-12-31', x_company_id: mainCompanyId,
    });
    await new ButtonService(env).execute('x_fiscal_year', fy.ids, { action: 'th_accounting.fiscal_year_close' });
    expect((await fy.read(['x_state']))[0]?.x_state).toBe('closed');

    // Closing FY 2026 blocks posting within 2026
    const bankAcc = accounts.find((a) => a.x_code === '1110')!;
    const blockedByFy = await env.model('x_move').create({
      x_move_type: 'entry',
      x_company_id: mainCompanyId,
      x_currency_id: currencyId,
      x_company_currency_id: currencyId,
      x_journal_id: miscJournal.id,
      x_date: '2026-08-01',
      x_line_ids: [
        { op: 'create', values: { x_name: 'Closed FY bank', x_account_id: bankAcc.id, x_debit: 50, x_credit: 0, x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: mainCompanyId, x_amount_currency: 50 } },
        { op: 'create', values: { x_name: 'Closed FY cash', x_account_id: cashAcc.id, x_debit: 0, x_credit: 50, x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: mainCompanyId, x_amount_currency: -50 } },
      ],
    });
    await expect(new ButtonService(env).execute('x_move', blockedByFy.ids, { action: 'th_accounting.move_post' }))
      .rejects.toThrow(/closed.*locked/i);

    await new ButtonService(env).execute('x_fiscal_year', fy.ids, { action: 'th_accounting.fiscal_year_reopen' });
    expect((await fy.read(['x_state']))[0]?.x_state).toBe('open');
    await new ButtonService(env).execute('x_move', blockedByFy.ids, { action: 'th_accounting.move_post' });
    expect((await blockedByFy.read(['x_state']))[0]?.x_state).toBe('posted');
  });

  it('produces Trial Balance, P&L, Balance Sheet, VAT (PP.30), and WHT (PND.3/53) via readGroup', async () => {
    const env = handle.env({ uid: 1 });
    const [company] = await env.model('res.company').browse([mainCompanyId]).read(['currency_id']);
    const currencyId = company!.currency_id as number;
    const { ButtonService } = await import('@samud/engine');
    const bs = new ButtonService(env);

    const accounts = await env.model('x_account').searchRead([['x_company_id', '=', mainCompanyId]], ['x_code']);
    const acc = (code: string) => accounts.find((a) => a.x_code === code)!.id as number;

    const partnerIndiv = (await env.model('res.partner').create({ name: 'Freelancer A' })).ids[0]!;
    const partnerCorp = (await env.model('res.partner').create({ name: 'Customer Co.' })).ids[0]!;

    // 1. Posted Customer Invoice: 1,000 revenue + 70 output VAT = 1,070 AR
    const inv = await env.model('x_move').create({
      x_move_type: 'out_invoice', x_company_id: mainCompanyId, x_currency_id: currencyId, x_company_currency_id: currencyId,
      x_partner_id: partnerCorp, x_date: '2026-07-10', x_vat_rate: 7,
      x_line_ids: [
        { op: 'create', values: { x_name: 'AR', x_account_id: acc('1120'), x_partner_id: partnerCorp, x_role: 'receivable', x_debit: 1070, x_credit: 0, x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: mainCompanyId, x_amount_currency: 1070 } },
        { op: 'create', values: { x_name: 'Consulting', x_account_id: acc('4100'), x_role: 'base', x_debit: 0, x_credit: 1000, x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: mainCompanyId, x_amount_currency: -1000 } },
        { op: 'create', values: { x_name: 'Output VAT', x_account_id: acc('2150'), x_role: 'vat', x_debit: 0, x_credit: 70, x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: mainCompanyId, x_amount_currency: -70 } },
      ],
    });
    await bs.execute('x_move', inv.ids, { action: 'th_accounting.move_post' });

    // 2. Posted Vendor Bill: 400 expense + 28 input VAT = 428 AP
    const bill = await env.model('x_move').create({
      x_move_type: 'in_invoice', x_company_id: mainCompanyId, x_currency_id: currencyId, x_company_currency_id: currencyId,
      x_partner_id: partnerIndiv, x_date: '2026-07-12', x_vat_rate: 7,
      x_line_ids: [
        { op: 'create', values: { x_name: 'Design', x_account_id: acc('5200'), x_role: 'base', x_debit: 400, x_credit: 0, x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: mainCompanyId, x_amount_currency: 400 } },
        { op: 'create', values: { x_name: 'Input VAT', x_account_id: acc('1140'), x_role: 'vat', x_debit: 28, x_credit: 0, x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: mainCompanyId, x_amount_currency: 28 } },
        { op: 'create', values: { x_name: 'AP', x_account_id: acc('2100'), x_partner_id: partnerIndiv, x_role: 'payable', x_debit: 0, x_credit: 428, x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: mainCompanyId, x_amount_currency: -428 } },
      ],
    });
    await bs.execute('x_move', bill.ids, { action: 'th_accounting.move_post' });

    // 3. Posted WHT payments: PND 3 (12) and PND 53 (30)
    const pay3 = await env.model('x_payment').create({
      x_payment_type: 'outbound', x_company_id: mainCompanyId, x_currency_id: currencyId, x_company_currency_id: currencyId,
      x_partner_id: partnerIndiv, x_date: '2026-07-15', x_amount: 400, x_wht_form: 'pnd3', x_wht_rate: 3, x_wht_amount: 12,
      x_bank_account_id: acc('1110'), x_receivable_id: acc('2100'),
    });
    const pay53 = await env.model('x_payment').create({
      x_payment_type: 'inbound', x_company_id: mainCompanyId, x_currency_id: currencyId, x_company_currency_id: currencyId,
      x_partner_id: partnerCorp, x_date: '2026-07-16', x_amount: 1000, x_wht_form: 'pnd53', x_wht_rate: 3, x_wht_amount: 30,
      x_bank_account_id: acc('1110'), x_receivable_id: acc('1120'),
    });
    await bs.execute('x_payment', pay3.ids, { action: 'th_accounting.payment_post' });
    await bs.execute('x_payment', pay53.ids, { action: 'th_accounting.payment_post' });

    // Trial Balance: total debits == total credits across all posted lines (net balance == 0)
    const tb = await env.model('x_move_line').readGroup(
      [['x_state', '=', 'posted'], ['x_company_id', '=', mainCompanyId]],
      [],
      [{ field: 'x_debit', op: 'sum' }, { field: 'x_credit', op: 'sum' }, { field: 'x_balance', op: 'sum' }],
    );
    expect(tb[0]?.x_debit_sum).toBeCloseTo(tb[0]?.x_credit_sum as number, 2);
    expect(tb[0]?.x_balance_sum).toBeCloseTo(0, 2);

    // Profit & Loss: 1,000 income - (500 from V05-T2 + 400 from bill) = 100 net profit
    const pnl = await env.model('x_move_line').readGroup(
      [['x_state', '=', 'posted'], ['x_company_id', '=', mainCompanyId], ['x_account_type', 'in', ['income', 'expense']]],
      ['x_account_type'],
      [{ field: 'x_pnl_amount', op: 'sum' }],
    );
    const income = pnl.find((r) => r.x_account_type === 'income')?.x_pnl_amount_sum as number;
    const expense = pnl.find((r) => r.x_account_type === 'expense')?.x_pnl_amount_sum as number;
    expect(income).toBeCloseTo(1000, 2);
    expect(expense).toBeCloseTo(-900, 2);
    expect(income + expense).toBeCloseTo(100, 2);

    // Balance Sheet: assets + liabilities + equity == -(net profit) -> 100 (balanced accounting equation)
    const bsRows = await env.model('x_move_line').readGroup(
      [['x_state', '=', 'posted'], ['x_company_id', '=', mainCompanyId], ['x_account_type', 'in', ['asset', 'liability', 'equity']]],
      ['x_account_type'],
      [{ field: 'x_balance', op: 'sum' }],
    );
    const bsSum = bsRows.reduce((s, r) => s + (r.x_balance_sum as number), 0);
    expect(bsSum).toBeCloseTo(100, 2);

    // VAT Report (ภ.พ.30): Output VAT = 70, Input VAT = 28 (from base -400 -> untaxed -400, vat -28)
    const vat = await env.model('x_move').readGroup(
      [['x_state', '=', 'posted'], ['x_company_id', '=', mainCompanyId], ['x_move_type', 'in', ['out_invoice', 'in_invoice']]],
      ['x_move_type'],
      [{ field: 'x_amount_vat', op: 'sum' }],
    );
    expect(vat.find((r) => r.x_move_type === 'out_invoice')?.x_amount_vat_sum).toBeCloseTo(70, 2);
    expect(Math.abs(vat.find((r) => r.x_move_type === 'in_invoice')?.x_amount_vat_sum as number)).toBeCloseTo(28, 2);

    // WHT Report (ภ.ง.ด.3 / ภ.ง.ด.53)
    const wht = await env.model('x_payment').readGroup(
      [['x_state', '=', 'posted'], ['x_company_id', '=', mainCompanyId], ['x_wht_amount', '>', 0]],
      ['x_wht_form'],
      [{ field: 'x_wht_amount', op: 'sum' }],
    );
    expect(wht.find((r) => r.x_wht_form === 'pnd3')?.x_wht_amount_sum).toBeCloseTo(12, 2);
    expect(wht.find((r) => r.x_wht_form === 'pnd53')?.x_wht_amount_sum).toBeCloseTo(30, 2);
  });

  it('imports bank statement lines, computes ending balance, and matches a move line', async () => {
    const env = handle.env({ uid: 1 });
    const [bankJournal] = await env.model('x_journal').searchRead([['x_code', '=', 'BNK'], ['x_company_id', '=', mainCompanyId]], ['id']);
    const stmt = await env.model('x_bank_statement').create({
      x_name: 'KBANK-2026-07',
      x_journal_id: bankJournal!.id,
      x_date: '2026-07-31',
      x_balance_start: 10000,
      x_balance_end_real: 10670,
      x_company_id: mainCompanyId,
      x_line_ids: [
        { op: 'create', values: { x_date: '2026-07-10', x_name: 'Customer transfer', x_ref: 'INV/1', x_amount: 1070, x_company_id: mainCompanyId } },
        { op: 'create', values: { x_date: '2026-07-12', x_name: 'Vendor payment', x_ref: 'BILL/1', x_amount: -400, x_company_id: mainCompanyId } },
      ],
    });
    const [saved] = await stmt.read(['x_balance_end', 'x_line_ids']);
    expect(saved?.x_balance_end).toBeCloseTo(10670, 2);

    const lines = await env.model('x_bank_statement_line').searchRead([['x_statement_id', '=', stmt.ids[0]]], ['id', 'x_is_reconciled']);
    expect(lines).toHaveLength(2);
    const [postedMoveLine] = await env.model('x_move_line').searchRead(
      [['x_state', '=', 'posted'], ['x_company_id', '=', mainCompanyId]],
      ['id'],
      { limit: 1 },
    );
    await env.model('x_bank_statement_line').browse([lines[0]!.id as number]).write({
      x_is_reconciled: true,
      x_move_line_id: postedMoveLine!.id,
    });
    const [updated] = await env.model('x_bank_statement_line').browse([lines[0]!.id as number]).read(['x_is_reconciled', 'x_move_line_id']);
    expect(updated?.x_is_reconciled).toBe(true);
    expect(updated?.x_move_line_id).toBe(postedMoveLine!.id);

    // Company integrity: statement line must match statement's company
    const otherCompanyId = (await env.model('res.company').create({ name: 'Other Co.' })).ids[0]!;
    await expect(
      env.model('x_bank_statement_line').create({
        x_statement_id: stmt.ids[0],
        x_date: '2026-07-15',
        x_name: 'Cross-company line',
        x_amount: 50,
        x_company_id: otherCompanyId,
      }),
    ).rejects.toThrow(/company mismatch/i);

    // Lifecycle & posting: open -> posted locks statement and its lines
    const { ButtonService } = await import('@samud/engine');
    const bs = new ButtonService(env);
    await bs.execute('x_bank_statement', stmt.ids, { action: 'th_accounting.bank_statement_post' });
    const [postedStmt] = await stmt.read(['x_state']);
    expect(postedStmt?.x_state).toBe('posted');

    await expect(stmt.write({ x_name: 'TAMPERED' })).rejects.toThrow();
    await expect(env.model('x_bank_statement_line').browse([lines[1]!.id as number]).write({ x_is_reconciled: true })).rejects.toThrow();
  });

  it('exposes accounting form fields, enforces soft lock by role, computes PP.30 from VAT lines, posts in_refund with VCN/, and isolates bank statements (#121, #122)', async () => {
    const su = handle.env({ uid: 1 });
    const [company] = await su.model('res.company').browse([mainCompanyId]).read(['currency_id']);
    const currencyId = company!.currency_id as number;
    const { ButtonService } = await import('@samud/engine');

    // 1. Form views expose x_journal_id, x_wht_form, x_wht_rate, and lock dates (#121)
    const views = await handle.driver.query<{ xml_id: string; arch: unknown }>({
      text: 'SELECT xml_id, arch FROM nx_view WHERE xml_id = ANY($1)',
      params: [['pack_th_accounting.view_move_form', 'pack_th_accounting.view_payment_form', 'pack_th_accounting.view_company_lock_dates_form']],
    });
    const moveForm = JSON.stringify(views.find((v) => v.xml_id === 'pack_th_accounting.view_move_form')?.arch);
    const paymentForm = JSON.stringify(views.find((v) => v.xml_id === 'pack_th_accounting.view_payment_form')?.arch);
    const lockForm = JSON.stringify(views.find((v) => v.xml_id === 'pack_th_accounting.view_company_lock_dates_form')?.arch);
    expect(moveForm).toContain('x_journal_id');
    expect(paymentForm).toContain('x_journal_id');
    expect(paymentForm).toContain('x_wht_form');
    expect(paymentForm).toContain('x_wht_rate');
    expect(lockForm).toContain('x_lock_date');
    expect(lockForm).toContain('x_fiscalyear_lock_date');

    // 2. Soft lock (x_lock_date): blocks th_accounting.user, bypassed by th_accounting.manager (#122)
    const [accUserGroup] = (await su.model('res.groups').search([['code', '=', 'th_accounting.user']], { limit: 1 })).ids;
    const [accMgrGroup] = (await su.model('res.groups').search([['code', '=', 'th_accounting.manager']], { limit: 1 })).ids;
    const [accUserId] = (await su.model('res.users').create({
      name: 'Acc User', login: `accuser-${Date.now()}@test`, company_id: mainCompanyId, company_ids: [mainCompanyId], group_ids: [accUserGroup!],
    })).ids as [number];
    const [accMgrId] = (await su.model('res.users').create({
      name: 'Acc Manager', login: `accmgr-${Date.now()}@test`, company_id: mainCompanyId, company_ids: [mainCompanyId], group_ids: [accMgrGroup!],
    })).ids as [number];

    const accounts = await su.model('x_account').searchRead([['x_company_id', '=', mainCompanyId]], ['x_code']);
    const acc = (code: string) => accounts.find((a) => a.x_code === code)!.id as number;
    const [miscJournal] = await su.model('x_journal').searchRead([['x_code', '=', 'MISC'], ['x_company_id', '=', mainCompanyId]], ['id']);

    await su.model('res.company').browse([mainCompanyId]).write({ x_lock_date: '2026-07-20' });
    try {
      const userEnv = handle.env({ uid: accUserId, companyIds: [mainCompanyId] });
      const mgrEnv = handle.env({ uid: accMgrId, companyIds: [mainCompanyId] });
      const softMove = await userEnv.model('x_move').create({
        x_move_type: 'entry', x_company_id: mainCompanyId, x_currency_id: currencyId, x_company_currency_id: currencyId,
        x_journal_id: miscJournal!.id, x_date: '2026-07-18',
        x_line_ids: [
          { op: 'create', values: { x_name: 'Soft exp', x_account_id: acc('5200'), x_debit: 100, x_credit: 0, x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: mainCompanyId, x_amount_currency: 100 } },
          { op: 'create', values: { x_name: 'Soft cash', x_account_id: acc('1100'), x_debit: 0, x_credit: 100, x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: mainCompanyId, x_amount_currency: -100 } },
        ],
      });
      await expect(new ButtonService(userEnv).execute('x_move', softMove.ids, { action: 'th_accounting.move_post' }))
        .rejects.toThrow(/lock/i);

      await new ButtonService(mgrEnv).execute('x_move', softMove.ids, { action: 'th_accounting.move_post' });
      expect((await softMove.read(['x_state']))[0]?.x_state).toBe('posted');
    } finally {
      await su.model('res.company').browse([mainCompanyId]).write({ x_lock_date: null });
    }

    // 3. PP.30 x_vat_posted uses actual posted VAT lines (not the x_vat_rate guess in x_amount_vat, kept as is for upgrades) (#122)
    const partnerCorp = (await su.model('res.partner').create({ name: 'Mixed VAT Customer' })).ids[0]!;
    const partnerVendor = (await su.model('res.partner').create({ name: 'Mixed VAT Vendor' })).ids[0]!;
    const mixedInv = await su.model('x_move').create({
      x_move_type: 'out_invoice', x_company_id: mainCompanyId, x_currency_id: currencyId, x_company_currency_id: currencyId,
      x_partner_id: partnerCorp, x_date: '2026-07-22', x_vat_rate: 7,
      x_line_ids: [
        { op: 'create', values: { x_name: 'AR', x_account_id: acc('1120'), x_partner_id: partnerCorp, x_role: 'receivable', x_debit: 1570, x_credit: 0, x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: mainCompanyId, x_amount_currency: 1570 } },
        { op: 'create', values: { x_name: 'Taxable Service', x_account_id: acc('4100'), x_role: 'base', x_debit: 0, x_credit: 1000, x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: mainCompanyId, x_amount_currency: -1000 } },
        { op: 'create', values: { x_name: 'Exempt Service', x_account_id: acc('4100'), x_role: 'base', x_debit: 0, x_credit: 500, x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: mainCompanyId, x_amount_currency: -500 } },
        { op: 'create', values: { x_name: 'Output VAT 7%', x_account_id: acc('2150'), x_role: 'vat', x_debit: 0, x_credit: 70, x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: mainCompanyId, x_amount_currency: -70 } },
      ],
    });
    await new ButtonService(su).execute('x_move', mixedInv.ids, { action: 'th_accounting.move_post' });
    const [mixedSaved] = await mixedInv.read(['x_amount_untaxed', 'x_vat_posted', 'x_amount_total_posted', 'x_residual', 'x_payment_status']);
    expect(mixedSaved?.x_amount_untaxed).toBeCloseTo(1500, 2);
    expect(mixedSaved?.x_vat_posted).toBeCloseTo(70, 2);
    // the total follows the receivable line, not untaxed * x_vat_rate (1605), so an unpaid invoice is not 'partial' (#143)
    expect(mixedSaved?.x_amount_total_posted).toBe(1570);
    expect(mixedSaved?.x_residual).toBeCloseTo(1570, 2);
    expect(mixedSaved?.x_payment_status).toBe('not_paid');

    // 4. Vendor Credit Note (in_refund) posts with its own VCN/ sequence (#122)
    const vcn = await su.model('x_move').create({
      x_move_type: 'in_refund', x_company_id: mainCompanyId, x_currency_id: currencyId, x_company_currency_id: currencyId,
      x_partner_id: partnerVendor, x_date: '2026-07-23', x_vat_rate: 7,
      x_line_ids: [
        { op: 'create', values: { x_name: 'AP Refund', x_account_id: acc('2100'), x_partner_id: partnerVendor, x_role: 'payable', x_debit: 214, x_credit: 0, x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: mainCompanyId, x_amount_currency: 214 } },
        { op: 'create', values: { x_name: 'Expense Return', x_account_id: acc('5200'), x_role: 'base', x_debit: 0, x_credit: 200, x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: mainCompanyId, x_amount_currency: -200 } },
        { op: 'create', values: { x_name: 'Input VAT Reversal', x_account_id: acc('1140'), x_role: 'vat', x_debit: 0, x_credit: 14, x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: mainCompanyId, x_amount_currency: -14 } },
      ],
    });
    await new ButtonService(su).execute('x_move', vcn.ids, { action: 'th_accounting.move_post' });
    const [vcnSaved] = await vcn.read(['x_name', 'x_state', 'x_vat_posted', 'x_amount_total_posted']);
    expect(vcnSaved?.x_state).toBe('posted');
    expect(vcnSaved?.x_name).toMatch(/^VCN\//);
    expect(vcnSaved?.x_vat_posted).toBeCloseTo(14, 2);
    expect(vcnSaved?.x_amount_total_posted).toBeCloseTo(214, 2);

    // 5. Bank statement & line company isolation (#122)
    const [otherCoId] = (await su.model('res.company').create({ name: 'Other Co', currency_id: currencyId })).ids as [number];
    const [otherUid] = (await su.model('res.users').create({
      name: 'Other Co User', login: `otherco-${Date.now()}@test`, company_id: otherCoId, company_ids: [otherCoId], group_ids: [accUserGroup!],
    })).ids as [number];
    const otherEnv = handle.env({ uid: otherUid, companyIds: [otherCoId] });
    expect((await otherEnv.model('x_bank_statement').search([['x_company_id', '=', mainCompanyId]])).ids).toHaveLength(0);
    expect((await otherEnv.model('x_bank_statement_line').search([['x_company_id', '=', mainCompanyId]])).ids).toHaveLength(0);
  });

  it('supports products, variants, pricelists, UoM, and per-line taxes in th_sales (V06-T1)', async () => {
    const env = handle.env({ uid: 1 });
    const uoms = await env.model('x_uom').searchRead([['x_company_id', '=', mainCompanyId]], ['x_name', 'x_factor']);
    expect(uoms.map((u) => u.x_name)).toEqual(expect.arrayContaining(['Units', 'Dozen', 'Box (10)', 'kg', 'Hour']));

    const taxes = await env.model('x_tax').searchRead([['x_company_id', '=', mainCompanyId]], ['x_name', 'x_amount']);
    const vat7 = taxes.find((t) => t.x_amount === 7)!;
    const vat0 = taxes.find((t) => t.x_name === 'VAT 0% (Export)')!;

    const pricelists = await env.model('x_pricelist').searchRead([['x_company_id', '=', mainCompanyId]], ['x_name', 'x_discount_percent']);
    const vip = pricelists.find((p) => p.x_discount_percent === 10)!;

    const unitUom = uoms.find((u) => u.x_name === 'Units')!;
    const tmpl = await env.model('x_product_template').create({
      x_name: 'SAMUD Hoodie', x_type: 'product', x_list_price: 500, x_uom_id: unitUom.id, x_tax_id: vat7.id,
      x_variant_ids: [
        { op: 'create', values: { x_name: 'SAMUD Hoodie (L / Navy)', x_sku: 'HD-L-NV', x_variant_attrs: 'Size: L, Color: Navy', x_uom_id: unitUom.id, x_tax_id: vat7.id, x_list_price: 500, x_price_extra: 50 } },
      ],
    });
    const [variant] = await env.model('x_product').searchRead([['x_template_id', '=', tmpl.ids[0]]], ['x_effective_price']);
    expect(variant?.x_effective_price).toBeCloseTo(550, 2);

    await env.model('x_pricelist_item').create({
      x_pricelist_id: vip.id, x_product_id: variant!.id, x_min_qty: 1, x_compute_price: 'fixed', x_fixed_price: 495,
    });

    const partner = (await env.model('res.partner').create({ name: 'Retail Buyer' })).ids[0]!;
    const users = await env.model('res.users').search([], { limit: 1 });
    const order = await env.model('x_sale_order').create({
      x_partner_id: partner,
      x_user_id: users.ids[0] ?? null,
      x_company_id: mainCompanyId,
      x_pricelist_id: vip.id,
      x_line_ids: [
        { op: 'create', values: { x_product_id: variant!.id, x_name: 'Hoodie L', x_qty: 2, x_uom_id: unitUom.id, x_tax_id: vat7.id, x_company_id: mainCompanyId } },
        { op: 'create', values: { x_name: 'Export Service', x_qty: 1, x_uom_id: unitUom.id, x_price_unit: 1000, x_tax_id: vat0.id, x_company_id: mainCompanyId } },
      ],
    });
    const [savedOrder] = await order.read(['x_amount_untaxed', 'x_amount_tax', 'x_amount_total']);
    // VIP fixed price: 2 * 495 = 990, tax 7% = 69.30; Line 2: 1 * 1000, tax 0%.
    expect(savedOrder?.x_amount_untaxed).toBeCloseTo(1990, 2);
    expect(savedOrder?.x_amount_tax).toBeCloseTo(69.3, 2);
    expect(savedOrder?.x_amount_total).toBeCloseTo(2059.3, 2);
  });

  it('restricts x_standard_price to th_inventory role groups and keeps re-apply idempotent (#64)', async () => {
    const su = handle.env({ uid: 1 });
    expect(handle.registry.get('x_product_template').fields.get('x_standard_price')?.groups).toEqual([
      'th_inventory.user',
      'th_inventory.manager',
      'base.group_system',
    ]);
    const [tmplId] = (await su.model('x_product_template').create({
      x_name: 'Cost Restricted Product',
      x_type: 'product',
      x_list_price: 200,
      x_standard_price: 120,
      x_company_id: mainCompanyId,
    })).ids as [number];

    const [baseUserGroup] = (await su.model('res.groups').search([['code', '=', 'base.group_user']], { limit: 1 })).ids;
    const [invUserGroup] = (await su.model('res.groups').search([['code', '=', 'th_inventory.user']], { limit: 1 })).ids;
    const [plainUid] = (await su.model('res.users').create({
      name: 'Plain User',
      login: `plain64-${Date.now()}@test`,
      company_id: mainCompanyId,
      company_ids: [mainCompanyId],
      group_ids: [baseUserGroup!],
    })).ids as [number];
    const [invUid] = (await su.model('res.users').create({
      name: 'Inventory User',
      login: `inv64-${Date.now()}@test`,
      company_id: mainCompanyId,
      company_ids: [mainCompanyId],
      group_ids: [invUserGroup!],
    })).ids as [number];

    const plainEnv = handle.env({ uid: plainUid, companyIds: [mainCompanyId] });
    const invEnv = handle.env({ uid: invUid, companyIds: [mainCompanyId] });
    const [plainRow] = await plainEnv.model('x_product_template').browse([tmplId]).read(['x_name', 'x_list_price']);
    expect(plainRow?.x_name).toBe('Cost Restricted Product');
    await expect(plainEnv.model('x_product_template').browse([tmplId]).read(['x_standard_price'])).rejects.toThrow(/x_standard_price/);
    const [invRow] = await invEnv.model('x_product_template').browse([tmplId]).read(['x_standard_price']);
    expect(invRow?.x_standard_price).toBe(120);

    const freshEnv = async () => handle.env({ uid: 1 });
    for (const name of ['th_product', 'th_inventory'] as const) {
      const res = await packs.apply(handle, freshEnv, await packs.load(name), { company: mainCompanyId });
      expect(res.created).toEqual({ models: 0, fields: 0, records: 0, menus: 0, views: 0 });
    }
  });
});
