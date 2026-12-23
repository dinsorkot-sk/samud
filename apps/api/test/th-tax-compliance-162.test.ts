import 'reflect-metadata';
import { ButtonService, ReportService, type Env, type TenantHandle } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineService } from '../src/engine/engine.service';
import { PacksService } from '../src/engine/packs.service';
import { ReportPdfService } from '../src/engine/report-pdf.service';
import { printHtml } from './report-print';

// Issue #162: Thai tax compliance gaps (Revenue Code s.86 para 3, s.86/4, s.86/9, s.86/10, s.82/9).
const TENANT = `tax162_${Date.now().toString(36)}`;
const VALID_SELLER_TAX_ID = '0105551234567';
const VALID_BUYER_TAX_ID = '3109900123453';

describe('Issue #162 Thai tax compliance', { timeout: 300_000 }, () => {
  let engine: EngineService;
  let packs: PacksService;
  let handle: TenantHandle;
  let su: Env;
  let acct: Env;
  let companyId: number;
  let thb: number;
  let usd: number;
  let journalId: number;
  let arAcc: number;
  let revAcc: number;
  let vatAcc: number;
  let partnerId: number;
  const quiet = async <T>(p: Promise<T>) => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try { return await p; } finally { spy.mockRestore(); }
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
    [companyId] = (await su.model('res.company').search([], { limit: 1 })).ids as [number];
    thb = (await su.model('res.currency').search([['name', '=', 'THB']], { limit: 1 })).ids[0] ?? (await su.model('res.currency').search([], { limit: 1, order: 'id' })).ids[0]!;
    usd = (await su.model('res.currency').search([['id', '!=', thb]], { limit: 1, order: 'id' })).ids[0]!;
    await su.model('res.company').browse(companyId).write({ currency_id: thb });
    await su.model('res.currency.rate').create({ currency_id: thb, name: '2026-01-01', rate: 1, company_id: companyId });
    await su.model('res.currency.rate').create({ currency_id: usd, name: '2026-01-01', rate: 1 / 35, company_id: companyId });
    await packs.apply(handle, async () => handle.env({ uid: 1 }), await packs.load('th_accounting'), { company: companyId });

    const [company] = await su.model('res.company').browse(companyId).read(['partner_id']);
    const companyPartner = Array.isArray(company!.partner_id) ? company!.partner_id[0] : company!.partner_id;
    await su.model('res.partner').browse(companyPartner as number).write({ vat: VALID_SELLER_TAX_ID, street: '1 Silom Rd', city: 'Bangkok' });

    const group = async (code: string) => (await su.model('res.groups').search([['code', '=', code]], { limit: 1 })).ids[0]!;
    const uid = (await su.model('res.users').create({
      name: 'Acct 162', login: `acct162-${Date.now()}@test`, company_id: companyId, company_ids: [companyId], group_ids: [await group('th_accounting.user')],
    })).ids[0]!;
    acct = handle.env({ uid, companyIds: [companyId] });

    const journals = await su.model('x_journal').searchRead([['x_company_id', '=', companyId]], ['x_code']);
    journalId = journals.find((j) => j.x_code === 'SAL')!.id as number;
    const accounts = await su.model('x_account').searchRead([['x_company_id', '=', companyId]], ['x_code']);
    const acc = (code: string) => accounts.find((a) => a.x_code === code)!.id as number;
    arAcc = acc('1120'); revAcc = acc('4100'); vatAcc = acc('2150');
    partnerId = (await acct.model('res.partner').create({
      name: 'Buyer 162', vat: VALID_BUYER_TAX_ID, x_branch_code: '00003', street: '9 Rama IV', city: 'Bangkok', company_id: companyId,
    })).ids[0]!;
  }, 300_000);

  afterAll(async () => {
    await engine?.onApplicationShutdown();
    vi.unstubAllEnvs();
  });

  const move = async (type: string, date: string, extra: Record<string, unknown> = {}, opts: { cur?: number; fx?: number; base?: number } = {}) => {
    const cur = opts.cur ?? thb;
    const fx = opts.fx ?? 1;
    const base = opts.base ?? 1000;
    const vat = Math.round(base * 7) / 100;
    const sign = type === 'out_refund' ? -1 : 1;
    const line = (name: string, account: number, role: string, thbAmt: number, fcAmt: number) => ({ op: 'create', values: {
      x_name: name, x_account_id: account, x_role: role, ...(role === 'receivable' ? { x_partner_id: partnerId } : {}),
      x_debit: thbAmt > 0 ? thbAmt : 0, x_credit: thbAmt < 0 ? -thbAmt : 0, x_amount_currency: fcAmt,
      x_currency_id: cur, x_company_currency_id: thb, x_company_id: companyId,
    } });
    return (await acct.model('x_move').create({
      x_move_type: type, x_state: 'draft', x_company_id: companyId, x_journal_id: journalId, x_currency_id: cur, x_company_currency_id: thb,
      x_partner_id: partnerId, x_date: date, x_vat_rate: 7,
      x_line_ids: [
        line('AR', arAcc, 'receivable', sign * (base + vat) * fx, sign * (base + vat)),
        line('Consulting service', revAcc, 'base', -sign * base * fx, -sign * base),
        line('Output VAT', vatAcc, 'vat', -sign * vat * fx, -sign * vat),
      ],
      ...extra,
    })).ids[0]!;
  };
  const post = (id: number) => new ButtonService(acct).execute('x_move', [id], { action: 'th_accounting.move_post' });
  const read = async (id: number, fields: string[]) => (await su.model('x_move').browse(id).read(fields))[0]!;
  const html = (name: string, id: number, file?: string) => printHtml(acct, [['model_name', '=', 'x_move'], ['name', '=', name]], id, file);

  it('item 2: validates 13-digit Thai tax IDs with the check digit, and 5-digit branch codes', async () => {
    await expect(quiet(acct.model('res.partner').create({ name: 'Bad', vat: '0105551234568' }))).rejects.toThrow(/TAXID-INVALID/);
    await expect(quiet(acct.model('res.partner').create({ name: 'Short', vat: '010555123456' }))).rejects.toThrow(/TAXID-INVALID/);
    await expect(quiet(acct.model('res.partner').browse(partnerId).write({ vat: '0105550001111' }))).rejects.toThrow(/TAXID-INVALID/);
    const th = (await su.model('res.country').search([['code', '=', 'TH']], { limit: 1 })).ids[0];
    const us = (await su.model('res.country').search([['code', '=', 'US']], { limit: 1 })).ids[0];
    if (th) await expect(quiet(acct.model('res.partner').create({ name: 'TH alpha', vat: 'TH123', country_id: th }))).rejects.toThrow(/TAXID-INVALID/);
    if (us) expect((await acct.model('res.partner').create({ name: 'US Inc', vat: '12-3456789', country_id: us })).ids[0]).toBeGreaterThan(0);
    expect((await acct.model('res.partner').create({ name: 'EU', vat: 'DE123456789' })).ids[0]).toBeGreaterThan(0);
    expect((await acct.model('res.partner').create({ name: 'Dashed', vat: '0-1055-51234-56-7' })).ids[0]).toBeGreaterThan(0);
    await expect(quiet(acct.model('res.partner').create({ name: 'Branch', x_branch_code: '12' }))).rejects.toThrow(/BRANCH-CODE/);
  });

  it('item 1: numbers tax invoices, credit and debit notes per place of business', async () => {
    await expect(quiet(su.model('x_branch').create({ x_name: 'Bad', x_code: '00000', x_company_id: companyId }))).rejects.toThrow(/BRANCH-CODE/);
    await expect(quiet(su.model('x_branch').create({ x_name: 'Bad', x_code: '1A', x_company_id: companyId }))).rejects.toThrow(/BRANCH-CODE/);
    await expect(quiet(acct.model('x_branch').create({ x_name: 'No right', x_code: '00009', x_company_id: companyId }))).rejects.toThrow();
    const branch = (await su.model('x_branch').create({ x_name: 'Chiang Mai', x_code: '00001', x_address: '5 Nimman Rd, Chiang Mai', x_company_id: companyId })).ids[0]!;
    const seqs = await su.model('ir.sequence').searchRead([['code', 'in', ['th_accounting.inv.00001', 'th_accounting.cn.00001', 'th_accounting.dn.00001']]], ['code', 'prefix', 'implementation']);
    expect(seqs.map((s) => s.code).sort()).toEqual(['th_accounting.cn.00001', 'th_accounting.dn.00001', 'th_accounting.inv.00001']);
    expect(seqs.every((s) => s.implementation === 'no_gap')).toBe(true);
    await expect(quiet(su.model('x_branch').browse(branch).write({ x_code: '00002' }))).rejects.toThrow(/BRANCH-LOCKED/);

    const head = await move('out_invoice', '2026-07-10');
    const br1 = await move('out_invoice', '2026-07-10', { x_branch_id: branch });
    const br2 = await move('out_invoice', '2026-07-11', { x_branch_id: branch });
    for (const id of [head, br1, br2]) await post(id);
    expect((await read(head, ['x_name'])).x_name).toMatch(/^INV\//);
    expect((await read(head, ['x_name'])).x_name).not.toMatch(/00001/);
    expect((await read(br1, ['x_name'])).x_name).toMatch(/^INV\/00001\/0*1$/);
    expect((await read(br2, ['x_name'])).x_name).toMatch(/^INV\/00001\/0*2$/);

    const out = await html('ใบกำกับภาษี / Tax Invoice', br1);
    expect(out).toContain('สาขาที่ / Branch 00001 Chiang Mai');
    expect(out).toContain('5 Nimman Rd');
    expect(await html('ใบกำกับภาษี / Tax Invoice', head)).toContain('สำนักงานใหญ่ / Head office (00000)');
  });

  it('item 3: the tax invoice print layout carries the s.86/4 content', async () => {
    const id = await move('out_invoice', '2026-07-12');
    expect(await html('ใบกำกับภาษี / Tax Invoice', id)).toContain('DRAFT');
    await post(id);
    const [inv] = await su.model('x_move').browse(id).read(['x_name']);
    const out = await html('ใบกำกับภาษี / Tax Invoice', id, 'tax-invoice');
    expect(out).toContain('12 ก.ค. 2569');
    // only the goods and services are items; the receivable and VAT entries are not
    expect(out.split('Consulting service')).toHaveLength(2);
    expect(out).not.toContain('Output VAT');
    for (const s of ['ใบกำกับภาษี', String(inv!.x_name), VALID_SELLER_TAX_ID, '1 Silom Rd', 'Buyer 162', '9 Rama IV', VALID_BUYER_TAX_ID,
      'สาขาที่ / Branch 00003', 'Consulting service', 'ภาษีมูลค่าเพิ่ม', '1,000.00', '70.00', '1,070.00', 'บาท']) expect(out).toContain(s);
    expect(out).not.toContain('DRAFT');

    // PDF through the existing renderer (skipped only when Chromium is not installed on the runner)
    try {
      const [reportId] = (await su.model('ir.actions.report').search([['name', '=', 'ใบกำกับภาษี / Tax Invoice']], { limit: 1 })).ids;
      const [pdf] = await new ReportService(acct, new ReportPdfService()).render(reportId!, [id], 'pdf');
      expect(Buffer.from(pdf!.content, 'base64').subarray(0, 4).toString()).toBe('%PDF');
    } catch (error) {
      expect(String((error as Error).message)).toMatch(/PDF renderer is unavailable/);
    }
  });

  it('item 4: a debit note needs a posted original invoice and an s.82/9 reason, and prints s.86/9 content', async () => {
    const inv = await move('out_invoice', '2026-07-01');
    await post(inv);
    const bare = await move('out_debit', '2026-07-20', {}, { base: 200 });
    await expect(quiet(post(bare))).rejects.toThrow(/DN-NO-ORIGIN/);
    const early = await html('ใบเพิ่มหนี้ / Debit Note', bare); // still prints, as a draft without its original invoice
    for (const s of ['DRAFT', '200.00']) expect(early).toContain(s);
    expect(early).not.toMatch(/undefined|NaN|\[object/);
    await acct.model('x_move').browse(bare).write({ x_dn_origin_id: inv });
    await expect(quiet(post(bare))).rejects.toThrow(/DN-NO-REASON/);
    await acct.model('x_move').browse(bare).write({ x_dn_reason: 'other_dg' });
    await expect(quiet(post(bare))).rejects.toThrow(/DN-NO-REASON/);
    await acct.model('x_move').browse(bare).write({ x_dn_reason: 'price_service', x_dn_reason_text: 'Extra 2 hours of service' });
    await post(bare);
    expect((await read(bare, ['x_name', 'x_state']))).toMatchObject({ x_state: 'posted', x_name: expect.stringMatching(/^DN\//) });

    await expect(quiet(move('out_debit', '2026-06-30', { x_dn_origin_id: inv, x_dn_reason: 'price_goods' }))).rejects.toThrow(/DN-DATE/);
    const draftInv = await move('out_invoice', '2026-07-01');
    const onDraft = await move('out_debit', '2026-07-20', { x_dn_origin_id: draftInv, x_dn_reason: 'price_goods' });
    await expect(quiet(post(onDraft))).rejects.toThrow(/DN-NO-ORIGIN/);
    const misuse = await move('out_invoice', '2026-07-20', { x_dn_origin_id: inv });
    await expect(quiet(post(misuse))).rejects.toThrow(/DN-ORIGIN-TYPE/);

    const [orig] = await su.model('x_move').browse(inv).read(['x_name']);
    const out = await html('ใบเพิ่มหนี้ / Debit Note', bare, 'debit-note');
    expect(out).toContain('1 ก.ค. 2569'); // date of the original invoice
    for (const s of ['ใบเพิ่มหนี้', String(orig!.x_name), 'มูลค่าที่ถูกต้อง', '1,200.00', 'ผลต่าง', '200.00', '14.00', 'เพิ่มราคาค่าบริการ', 'Extra 2 hours of service', VALID_BUYER_TAX_ID]) {
      expect(out).toContain(s);
    }
  });

  it('item 3: the credit note print layout carries the s.86/10 content', async () => {
    const inv = await move('out_invoice', '2026-08-01');
    await post(inv);
    const cn = await move('out_refund', '2026-08-05', { x_origin_move_id: inv, x_cn_reason: 'goods_return' }, { base: 300 });
    await post(cn);
    const [orig] = await su.model('x_move').browse(inv).read(['x_name']);
    const out = await html('ใบลดหนี้ / Credit Note', cn, 'credit-note');
    for (const s of ['ใบลดหนี้', String(orig!.x_name), 'มูลค่าที่ถูกต้อง', '700.00', '300.00', '21.00', 'ส่งคืน', VALID_SELLER_TAX_ID]) expect(out).toContain(s);
  });

  it('item 5: warns (does not block) when a note is issued after the month following the event', async () => {
    const inv = await move('out_invoice', '2026-07-15');
    await post(inv);
    const inTime = await move('out_refund', '2026-08-31', { x_origin_move_id: inv, x_cn_reason: 'price_goods' }, { base: 100 });
    expect((await read(inTime, ['x_issue_window_warning'])).x_issue_window_warning).toBeFalsy();
    const late = await move('out_refund', '2026-09-01', { x_origin_move_id: inv, x_cn_reason: 'price_goods' }, { base: 100 });
    expect(String((await read(late, ['x_issue_window_warning'])).x_issue_window_warning)).toMatch(/NOTE-LATE.*2026-07-15/);
    // an explicit event date moves the window
    await acct.model('x_move').browse(late).write({ x_event_date: '2026-08-20' });
    expect((await read(late, ['x_issue_window_warning'])).x_issue_window_warning).toBeFalsy();
    await acct.model('x_move').browse(late).write({ x_event_date: '2026-07-01' });
    expect(String((await read(late, ['x_issue_window_warning'])).x_issue_window_warning)).toMatch(/NOTE-LATE/);
    await post(late); // warning only
    expect((await read(late, ['x_state'])).x_state).toBe('posted');

    const dnLate = await move('out_debit', '2026-10-01', { x_dn_origin_id: inv, x_dn_reason: 'price_goods' }, { base: 50 });
    expect(String((await read(dnLate, ['x_issue_window_warning'])).x_issue_window_warning)).toMatch(/NOTE-LATE/);
  });

  it('item 6: foreign-currency tax invoices show the amounts and VAT in baht', async () => {
    const id = await move('out_invoice', '2026-07-20', {}, { cur: usd, fx: 35, base: 100 });
    await post(id);
    expect(await read(id, ['x_is_foreign_currency', 'x_amount_untaxed_thb', 'x_amount_vat_thb', 'x_amount_total_thb', 'x_amount_untaxed_fc', 'x_amount_vat_fc'])).toMatchObject({
      x_is_foreign_currency: true, x_amount_untaxed_thb: 3500, x_amount_vat_thb: 245, x_amount_total_thb: 3745, x_amount_untaxed_fc: 100, x_amount_vat_fc: 7,
    });
    const out = await html('ใบกำกับภาษี / Tax Invoice', id, 'tax-invoice-usd');
    for (const s of ['3,500.00', '245.00', '3,745.00', 'บาท', '100.00', '7.00']) expect(out).toContain(s);
  });
});
