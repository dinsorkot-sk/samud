import 'reflect-metadata';
import { ButtonService, type Env, type TenantHandle } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineService } from '../src/engine/engine.service';
import { PacksService } from '../src/engine/packs.service';

/**
 * #146: x_sale_invoice.x_payment_status follows x_move.x_payment_status (posted totals), so an unpaid mixed-VAT
 * sale invoice reads 'not_paid' instead of the rate-based 'partial' of the legacy x_payment_state.
 */
const TENANT = `salepay146_${Date.now().toString(36)}`;

describe('th_sales sale invoice payment status (#146)', { timeout: 300_000 }, () => {
  let engine: EngineService;
  let handle: TenantHandle;
  let env: Env;
  let companyId: number;
  let currencyId: number;
  let accounts: Record<string, number> = {};
  let miscJournal: number;
  let customer: number;
  let moveId: number;
  let saleInvoiceId: number;

  const post = async (model: string, rec: number[], action: string) => new ButtonService(env).execute(model, rec, { action });
  const line = (role: string | null, account: string, partnerId: number | null, amount: number) => ({
    op: 'create',
    values: {
      x_name: role ?? account, x_account_id: accounts[account], ...(role ? { x_role: role } : {}), x_partner_id: partnerId ?? undefined,
      x_debit: amount > 0 ? amount : 0, x_credit: amount < 0 ? -amount : 0,
      x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: companyId, x_amount_currency: amount,
    },
  });
  const lineOf = async (move: number, role: string) =>
    (await env.model('x_move_line').search([['x_move_id', '=', move], ['x_role', '=', role]])).ids[0]!;
  const status = async () => {
    const [row] = await handle.env({ uid: 1 }).model('x_sale_invoice').browse([saleInvoiceId]).read(['x_payment_status', 'x_payment_state']);
    return { status: row!.x_payment_status, legacy: row!.x_payment_state };
  };
  const pay = async (amount: number, date: string) => {
    const [payment] = (await env.model('x_move').create({
      x_move_type: 'entry', x_company_id: companyId, x_currency_id: currencyId, x_company_currency_id: currencyId,
      x_journal_id: miscJournal, x_date: date,
      x_line_ids: [line(null, '1110', null, amount), line('receivable', '1120', customer, -amount)],
    })).ids as [number];
    await post('x_move', [payment], 'th_accounting.move_post');
    await post('x_move_line', [await lineOf(moveId, 'receivable'), await lineOf(payment, 'receivable')], 'th_accounting.reconcile');
  };

  beforeAll(async () => {
    vi.stubEnv('SAMUD_DB', 'pglite');
    vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
    vi.stubEnv('SAMUD_TENANTS', TENANT);
    vi.stubEnv('SAMUD_MODULES', 'base');
    engine = new EngineService();
    const packs = new PacksService();
    handle = await engine.tenant(TENANT);
    env = handle.env({ uid: 1 });
    [companyId] = (await env.model('res.company').search([], { limit: 1, order: 'id' })).ids as [number];
    const [thb] = (await env.model('res.currency').search([['name', '=', 'THB']], { limit: 1 })).ids;
    if (thb) await env.model('res.company').browse([companyId]).write({ currency_id: thb });
    for (const name of ['th_accounting', 'th_product', 'th_inventory', 'th_sales'] as const) {
      await packs.apply(handle, async () => handle.env({ uid: 1 }), await packs.load(name), { company: companyId });
    }
    const [company] = await env.model('res.company').browse([companyId]).read(['currency_id']);
    currencyId = company!.currency_id as number;
    const acc = await env.model('x_account').searchRead([['x_company_id', '=', companyId]], ['x_code']);
    accounts = Object.fromEntries(acc.map((a) => [a.x_code as string, a.id as number]));
    miscJournal = (await env.model('x_journal').search([['x_code', '=', 'MISC'], ['x_company_id', '=', companyId]], { limit: 1 })).ids[0]!;
    customer = (await env.model('res.partner').create({ name: 'Mixed VAT sale customer', company_id: companyId })).ids[0]!;

    // mixed VAT: 1,000 taxable + 500 exempt + 70 VAT = 1,570 receivable (rate-based x_amount_total would be 1,605)
    [moveId] = (await env.model('x_move').create({
      x_move_type: 'out_invoice', x_company_id: companyId, x_currency_id: currencyId, x_company_currency_id: currencyId,
      x_partner_id: customer, x_date: '2026-07-10', x_vat_rate: 7,
      x_line_ids: [line('receivable', '1120', customer, 1570), line('base', '4100', null, -1000), line('base', '4100', null, -500), line('vat', '2150', null, -70)],
    })).ids as [number];
    await post('x_move', [moveId], 'th_accounting.move_post');

    const [salesUser] = (await env.model('res.groups').search([['code', '=', 'th_sales.user']], { limit: 1 })).ids;
    const [seller] = (await env.model('res.users').create({
      name: 'Seller 146', login: `seller146-${Date.now()}@test`, company_id: companyId, company_ids: [companyId], group_ids: [salesUser!],
    })).ids as [number];
    const [orderId] = (await env.model('x_sale_order').create({
      x_name: 'SO-146', x_partner_id: customer, x_user_id: seller, x_currency_id: currencyId, x_company_id: companyId,
    })).ids as [number];
    [saleInvoiceId] = (await env.model('x_sale_invoice').create({
      x_name: 'INV-146', x_order_id: orderId, x_partner_id: customer, x_currency_id: currencyId, x_company_id: companyId, x_move_id: moveId,
    })).ids as [number];
  }, 300_000);

  afterAll(async () => {
    await engine?.onApplicationShutdown();
    vi.unstubAllEnvs();
  });

  it('reads not_paid for an unpaid mixed-VAT invoice, then partial, then paid', async () => {
    const unpaid = await status();
    expect(unpaid.status).toBe('not_paid');
    // the legacy rate-based field is kept for API compatibility and still reads 'partial' here
    expect(unpaid.legacy).toBe('partial');

    await pay(1000, '2026-07-15');
    expect((await status()).status).toBe('partial');

    await pay(570, '2026-07-16');
    expect((await status()).status).toBe('paid');
  });

  it('shows x_payment_status (not x_payment_state) in the th_sales sale invoice views', async () => {
    const pack = (await new PacksService().load('th_sales')) as unknown as { steps: { view?: { model: string; arch: unknown } }[] };
    const archs = pack.steps.filter((s) => s.view?.model === 'x_sale_invoice').map((s) => JSON.stringify(s.view!.arch));
    expect(archs.length).toBeGreaterThan(0);
    expect(archs.every((a) => a.includes('"x_payment_status"'))).toBe(true);
    expect(archs.some((a) => a.includes('"x_payment_state"'))).toBe(false);
  });
});
