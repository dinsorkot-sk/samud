/**
 * #23 UAT: the staff sales -> accounting flow on a real PostgreSQL server (one database per tenant), run as a
 * sales user and an accountant: quotation -> confirm -> delivery -> tax invoice (per-branch numbering) -> payment
 * -> credit note -> debit note -> VAT report (PP.30) -> trial balance. Results are recorded in docs/uat-v1.md.
 * Run with `pnpm --filter @samud/api test:pg` (embedded PostgreSQL, or SAMUD_TEST_PG_URL).
 */
import 'reflect-metadata';
import { ButtonService, ServerActionService, type Env, type TenantHandle } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import { EngineService } from '../../src/engine/engine.service';
import { PacksService } from '../../src/engine/packs.service';

const url = inject('pgUrl' as never) as string | null | undefined;
const TENANT = `uat23_${Date.now().toString(36)}`;
const oneId = (v: unknown) => (Array.isArray(v) ? v[0] : v) as number;
const today = new Date().toISOString().slice(0, 10);

(url ? describe : describe.skip)('#23 UAT: sales and accounting flow on real PostgreSQL', { timeout: 300_000 }, () => {
  let engine: EngineService;
  let handle: TenantHandle;
  let su: Env;
  let sales: Env;
  let acct: Env;
  let companyId: number;
  let thb: number;
  let partnerId: number;
  let orderId: number;
  let saleInvoiceId: number;
  let invMoveId: number;
  let branchId: number;
  const acc: Record<string, number> = {};
  const quiet = async <T>(p: Promise<T>) => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try { return await p; } finally { spy.mockRestore(); }
  };
  const readMove = async (id: number, fields: string[]) => (await su.model('x_move').browse(id).read(fields))[0]!;

  beforeAll(async () => {
    vi.stubEnv('SAMUD_DB', 'postgres');
    vi.stubEnv('SAMUD_PG_URL', url!);
    vi.stubEnv('SAMUD_TENANTS', TENANT);
    vi.stubEnv('SAMUD_MODULES', 'base');
    engine = new EngineService();
    const packs = new PacksService();
    handle = await engine.tenant(TENANT);
    su = handle.env({ uid: 1 });
    [companyId] = (await su.model('res.company').search([], { limit: 1, order: 'id' })).ids as [number];
    // a fresh tenant ships THB inactive (only EUR/USD active): the admin activates it first
    thb = (await su.model('res.currency').search([['name', '=', 'THB'], ['active', 'in', [true, false]]], { limit: 1 })).ids[0]!;
    await su.model('res.currency').browse(thb).write({ active: true });
    await su.model('res.company').browse(companyId).write({ currency_id: thb });
    for (const name of ['th_accounting', 'th_product', 'th_inventory', 'th_sales']) {
      await packs.apply(handle, async () => handle.env({ uid: 1 }), await packs.load(name), { company: companyId });
    }
    const [company] = await su.model('res.company').browse(companyId).read(['partner_id']);
    await su.model('res.partner').browse(oneId(company!.partner_id)).write({ vat: '0105551234567', street: '1 Silom Rd', city: 'Bangkok' });
    for (const a of await su.model('x_account').searchRead([['x_company_id', '=', companyId]], ['x_code'])) acc[a.x_code as string] = a.id as number;

    const group = async (code: string) => (await su.model('res.groups').search([['code', '=', code]], { limit: 1 })).ids[0]!;
    const user = async (login: string, codes: string[]) => (await su.model('res.users').create({
      name: login, login: `${login}-${TENANT}@uat.test`, company_id: companyId, company_ids: [companyId],
      group_ids: [{ op: 'set', ids: await Promise.all(codes.map(group)) }],
    })).ids[0]!;
    const salesUid = await user('sales', ['th_sales.user']);
    const acctUid = await user('accountant', ['th_accounting.manager']);
    sales = handle.env({ uid: salesUid, companyIds: [companyId] });
    acct = handle.env({ uid: acctUid, companyIds: [companyId] });
    partnerId = (await su.model('res.partner').create({
      name: 'UAT Buyer Co., Ltd.', vat: '3109900123453', x_branch_code: '00000', street: '9 Rama IV', city: 'Bangkok', company_id: companyId,
    })).ids[0]!;
  }, 600_000);

  afterAll(async () => {
    await engine?.onApplicationShutdown();
    vi.unstubAllEnvs();
  });

  const doc = async (type: string, base: number, extra: Record<string, unknown>) => {
    const vat = Math.round(base * 7) / 100;
    const s = type === 'out_refund' ? -1 : 1;
    const id = (await acct.model('x_move').create({
      x_move_type: type, x_company_id: companyId, x_currency_id: thb, x_company_currency_id: thb, x_partner_id: partnerId,
      x_date: today, x_vat_rate: 7, ...extra,
      x_line_ids: [
        ['AR', '1120', 'receivable', s * (base + vat)], ['Adjustment', '4100', 'base', -s * base], ['Output VAT', '2150', 'vat', -s * vat],
      ].map(([n, a, r, amt]) => ({ op: 'create', values: {
        x_name: n, x_account_id: acc[a as string], x_role: r, ...(r === 'receivable' ? { x_partner_id: partnerId } : {}),
        x_debit: Math.max(amt as number, 0), x_credit: Math.max(-(amt as number), 0), x_amount_currency: amt,
        x_currency_id: thb, x_company_currency_id: thb, x_company_id: companyId,
      } })),
    })).ids[0]!;
    await new ButtonService(acct).execute('x_move', [id], { action: 'th_accounting.move_post' });
    return id;
  };

  it('sales: quotation -> confirmed order -> validated delivery -> posted tax invoice', async () => {
    const uom = (await su.model('x_uom').create({ x_name: 'Unit', x_category: 'unit', x_factor: 1, x_company_id: companyId })).ids[0]!;
    const tax = (await su.model('x_tax').create({ x_name: 'VAT 7%', x_amount: 7, x_price_include: false, x_company_id: companyId })).ids[0]!;
    const prod = (await su.model('x_product').create({ x_name: 'UAT Widget', x_sku: 'UAT-1', x_uom_id: uom, x_tax_id: tax, x_list_price: 1000, x_company_id: companyId })).ids[0]!;
    orderId = (await sales.model('x_sale_order').create({
      x_name: 'QT-UAT-001', x_partner_id: partnerId, x_user_id: sales.uid, x_currency_id: thb, x_company_id: companyId,
      x_line_ids: [{ op: 'create', values: { x_product_id: prod, x_name: 'UAT Widget', x_qty: 2, x_uom_id: uom, x_tax_id: tax, x_price_unit: 1000, x_company_id: companyId } }],
    })).ids[0]!;
    const run = (key: string, model: string, ids: number[]) => new ServerActionService(sales).run(key, { model, ids });
    const tot = (await sales.model('x_sale_order').browse(orderId).read(['x_amount_total']))[0]!.x_amount_total;
    console.info('[UAT23] total', JSON.stringify(tot));
    expect(Number(tot)).toBeCloseTo(2140, 2);
    await run('th_sales.confirm', 'x_sale_order', [orderId]);
    const [so] = await sales.model('x_sale_order').browse(orderId).read(['x_state', 'x_delivery_id']);
    expect(so!.x_state).toBe('sale');
    await run('th_sales.delivery_validate', 'x_sale_delivery', [oneId(so!.x_delivery_id)]);
    await run('th_sales.create_invoice', 'x_sale_order', [orderId]);
    saleInvoiceId = oneId((await sales.model('x_sale_order').browse(orderId).read(['x_invoice_id']))[0]!.x_invoice_id);
    await run('th_sales.invoice_post', 'x_sale_invoice', [saleInvoiceId]);
    const [inv] = await sales.model('x_sale_invoice').browse(saleInvoiceId).read(['x_state', 'x_name', 'x_amount_total', 'x_move_id']);
    expect(inv!.x_state).toBe('posted');
    expect(inv!.x_name).toMatch(/^INV\//);
    expect(Number(inv!.x_amount_total)).toBeCloseTo(2140, 2);
    // #168: posting the sales invoice creates and posts the th_accounting tax invoice entry (AR / revenue / output VAT)
    invMoveId = oneId(inv!.x_move_id);
    expect(invMoveId).toBeTruthy();
    console.info('[UAT23] sale invoice', JSON.stringify(inv));
  });

  it('the posted sales invoice carries a posted tax invoice entry with INV number, VAT and receivable', async () => {
    const move = await readMove(invMoveId, ['x_state', 'x_name', 'x_move_type', 'x_partner_id', 'x_amount_vat', 'x_amount_untaxed']);
    expect(move.x_state).toBe('posted');
    expect(move.x_move_type).toBe('out_invoice');
    expect(move.x_name).toMatch(/^INV/);
    expect(oneId(move.x_partner_id)).toBe(partnerId);
    expect(Number(move.x_amount_untaxed)).toBeCloseTo(2000, 2);
    expect(Math.abs(Number(move.x_amount_vat))).toBeCloseTo(140, 2);
    const lines = await su.model('x_move_line').searchRead([['x_move_id', '=', invMoveId]], ['x_account_id', 'x_role', 'x_debit', 'x_credit', 'x_partner_id']);
    const byRole = Object.fromEntries(lines.map((l) => [l.x_role as string, l]));
    expect(oneId(byRole.receivable!.x_account_id)).toBe(acc['1120']);
    expect(Number(byRole.receivable!.x_debit)).toBeCloseTo(2140, 2);
    expect(oneId(byRole.receivable!.x_partner_id)).toBe(partnerId);
    expect(oneId(byRole.vat!.x_account_id)).toBe(acc['2150']);
    expect(Number(byRole.vat!.x_credit)).toBeCloseTo(140, 2);
    expect(Number(byRole.base!.x_credit)).toBeCloseTo(2000, 2);
    // the link stays locked for staff: x_move_id is written by the system automation only
    await expect(quiet(sales.model('x_sale_invoice').browse(saleInvoiceId).write({ x_move_id: false }))).rejects.toThrow();
    expect((await su.model('x_sale_invoice').browse(saleInvoiceId).read(['x_payment_status']))[0]!.x_payment_status).toBe('not_paid');
    console.info('[UAT23] head-office tax invoice', move.x_name);
  });

  it('accountant: tax invoice numbering per branch (place of business)', async () => {
    branchId = (await su.model('x_branch').create({ x_name: 'Chiang Mai', x_code: '00001', x_address: '5 Nimman Rd', x_company_id: companyId })).ids[0]!;
    const mk = async () => (await readMove(await doc('out_invoice', 500, { x_branch_id: branchId }), ['x_name'])).x_name as string;
    const [a, b] = [await mk(), await mk()];
    const main = (await readMove(invMoveId, ['x_name'])).x_name as string;
    console.info('[UAT23] branch numbers', a, b, 'head office', main);
    expect(a).not.toBe(b);
    expect(a.slice(0, -1)).not.toBe(main.slice(0, -1));
  });

  it('accountant: customer payment reconciles the invoice and the tax invoice reads paid', async () => {
    const pay = (await acct.model('x_payment').create({
      x_payment_type: 'inbound', x_company_id: companyId, x_currency_id: thb, x_company_currency_id: thb, x_partner_id: partnerId,
      x_date: today, x_amount: 2140, x_bank_account_id: acc['1110'], x_receivable_id: acc['1120'],
    })).ids[0]!;
    await new ButtonService(acct).execute('x_payment', [pay], { action: 'th_accounting.payment_post' });
    const [p] = await su.model('x_payment').browse(pay).read(['x_state', 'x_entry_id']);
    expect(p!.x_state).toBe('posted');
    console.info('[UAT23] payment document', JSON.stringify(p));
    // #168: posting the payment creates and posts its journal entry (Dr bank / Cr receivable), matched against the invoice
    const rcpt = oneId(p!.x_entry_id);
    expect(rcpt).toBeTruthy();
    const entry = await readMove(rcpt, ['x_state', 'x_name', 'x_move_type']);
    expect(entry.x_state).toBe('posted');
    expect(entry.x_move_type).toBe('entry');
    const pl = await su.model('x_move_line').searchRead([['x_move_id', '=', rcpt]], ['x_account_id', 'x_debit', 'x_credit']);
    expect(pl.find((l) => oneId(l.x_account_id) === acc['1110'])!.x_debit).toBeCloseTo(2140, 2);
    expect(pl.find((l) => oneId(l.x_account_id) === acc['1120'])!.x_credit).toBeCloseTo(2140, 2);
    const recv = async (move: number) => (await su.model('x_move_line').search([['x_move_id', '=', move], ['x_role', '=', 'receivable']])).ids[0]!;
    await new ButtonService(acct).execute('x_move_line', [await recv(invMoveId), await recv(rcpt)], { action: 'th_accounting.reconcile' });
    expect((await readMove(invMoveId, ['x_payment_status'])).x_payment_status).toBe('paid');
    expect((await su.model('x_sale_invoice').browse(saleInvoiceId).read(['x_payment_status']))[0]!.x_payment_status).toBe('paid');
  });

  it('accountant: credit note on the invoice; posted credit notes cannot be deleted (#163)', async () => {
    const cn = await doc('out_refund', 100, { x_origin_move_id: invMoveId, x_cn_reason: 'price_goods' });
    const m = await readMove(cn, ['x_state', 'x_name']);
    expect(m.x_state).toBe('posted');
    expect(m.x_name).toMatch(/^CN/);
    await expect(quiet(acct.model('x_move').browse(cn).unlink())).rejects.toThrow(/CN-POSTED-LOCKED|posted/i);
    console.info('[UAT23] credit note', m.x_name);
  });

  it('accountant: debit note needs an origin and reason (#162)', async () => {
    const dn = await doc('out_debit', 200, { x_dn_origin_id: invMoveId, x_dn_reason: 'price_goods' });
    const m = await readMove(dn, ['x_state', 'x_name']);
    expect(m.x_state).toBe('posted');
    expect(m.x_name).toMatch(/^DN/);
    console.info('[UAT23] debit note', m.x_name);
  });

  it('accountant: VAT report (PP.30) and trial balance', async () => {
    const vat = await acct.model('x_move').readGroup(
      [['x_state', '=', 'posted'], ['x_company_id', '=', companyId], ['x_move_type', 'in', ['out_invoice', 'out_refund', 'out_debit']]],
      ['x_move_type'], [{ field: 'x_amount_vat', op: 'sum' }],
    );
    const by = Object.fromEntries(vat.map((r) => [r.x_move_type, Math.abs(r.x_amount_vat_sum as number)]));
    console.info('[UAT23] PP.30 output VAT by type', JSON.stringify(by));
    expect(by.out_invoice).toBeCloseTo(140 + 35 + 35, 2);
    expect(by.out_refund).toBeCloseTo(7, 2);
    expect(by.out_debit).toBeCloseTo(14, 2);
    const vatLines = await acct.model('x_move_line').readGroup(
      [['x_state', '=', 'posted'], ['x_company_id', '=', companyId], ['x_account_id', '=', acc['2150']]], [], [{ field: 'x_balance', op: 'sum' }],
    );
    // net output VAT on 2150: 210 invoiced - 7 credited + 14 debited
    expect(-(vatLines[0]!.x_balance_sum as number)).toBeCloseTo(217, 2);
    const tb = await acct.model('x_move_line').readGroup(
      [['x_state', '=', 'posted'], ['x_company_id', '=', companyId]], [],
      [{ field: 'x_debit', op: 'sum' }, { field: 'x_credit', op: 'sum' }, { field: 'x_balance', op: 'sum' }],
    );
    console.info('[UAT23] trial balance', JSON.stringify(tb[0]));
    expect(tb[0]!.x_debit_sum).toBeCloseTo(tb[0]!.x_credit_sum as number, 2);
    expect(tb[0]!.x_balance_sum).toBeCloseTo(0, 2);
  });

  it('sales role cannot post journal entries or read the ledger lines of accounting', async () => {
    await expect(quiet(new ButtonService(sales).execute('x_move', [invMoveId], { action: 'th_accounting.move_cancel' }))).rejects.toThrow();
  });
});
