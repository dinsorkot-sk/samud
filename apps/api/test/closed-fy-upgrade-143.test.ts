import 'reflect-metadata';
import { ButtonService, type Env, type TenantHandle } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineService } from '../src/engine/engine.service';
import { PacksService } from '../src/engine/packs.service';

/**
 * #143: a tenant with a closed fiscal year and posted moves in it upgrades to th_accounting 1.9.0.
 *
 * The "previous" pack (recorded as version 1.6.0) is the current one minus the stored fields that the upgrade must
 * backfill (x_vat_posted from 1.7.0, x_is_counterpart / x_amount_total_posted / x_payment_status from 1.9.0) and minus
 * the 1.9.0 date-change rule, but with the 1.8.0 closed-fiscal-year automation already installed (no filter_pre_domain,
 * so it fired on any write to a posted move): the worst case for the backfill. The backfill runs while that old rule is
 * still installed, so it must not trip the lock; after the upgrade, x_ref edits and reconciliation against an invoice of
 * the closed year must work, and posting into the closed year must still be refused.
 */
const TENANT = `fy143up_${Date.now().toString(36)}`;

type Pack = Awaited<ReturnType<PacksService['load']>>;
type Node = { tag?: string; attrs?: { name?: string }; children?: Node[] };
type Step = {
  field?: { name: string };
  record?: { id?: string; values?: Record<string, unknown> };
  view?: { arch?: Node };
};

const ADDED_FIELDS = new Set(['x_vat_posted', 'x_is_counterpart', 'x_amount_total_posted', 'x_payment_status']);

function dropFields(node: Node): Node {
  const children = node.children?.filter((c) => !(c.tag === 'field' && c.attrs?.name && ADDED_FIELDS.has(c.attrs.name))).map(dropFields);
  return children ? { ...node, children } : node;
}

function previous(pack: Pack): Pack {
  const old = structuredClone(pack) as unknown as { version: string; steps: Step[] };
  old.steps = old.steps
    .filter((s) => !(s.field && ADDED_FIELDS.has(s.field.name)) && s.record?.id !== 'automation_move_closed_fiscal_year_date_check')
    .map((s) => {
      if (s.record?.id === 'automation_move_closed_fiscal_year_check' && s.record.values) delete s.record.values.filter_pre_domain;
      if (s.view?.arch) s.view.arch = dropFields(s.view.arch);
      return s;
    });
  old.version = '1.6.0';
  return old as unknown as Pack;
}

describe('Upgrade of th_accounting with a closed fiscal year and posted moves (#143)', { timeout: 300_000 }, () => {
  let engine: EngineService;
  let env: Env;
  let handle: TenantHandle;
  let companyId: number;
  let currencyId: number;
  let miscJournal: number;
  let accounts: Record<string, number> = {};
  let customer: number;
  let fyId: number;
  const ids: Record<string, number> = {};

  const post = async (model: string, rec: readonly number[], action: string): Promise<void> => {
    await new ButtonService(env).execute(model, [...rec], { action });
  };
  const line = (role: string | null, account: string, partnerId: number | null, amount: number) => ({
    op: 'create',
    values: {
      x_name: role ?? account, x_account_id: accounts[account], ...(role ? { x_role: role } : {}), x_partner_id: partnerId ?? undefined,
      x_debit: amount > 0 ? amount : 0, x_credit: amount < 0 ? -amount : 0,
      x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: companyId, x_amount_currency: amount,
    },
  });
  const reread = async (moveId: number, fields: string[]) => (await handle.env({ uid: 1 }).model('x_move').browse([moveId]).read(fields))[0]!;
  const lineOf = async (moveId: number, role: string) =>
    (await env.model('x_move_line').search([['x_move_id', '=', moveId], ['x_role', '=', role]])).ids[0]!;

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
    const apply = async (pack: Pack) => packs.apply(handle, async () => handle.env({ uid: 1 }), pack, { company: companyId });
    const current = await packs.load('th_accounting');
    await apply(previous(current));
    const [company] = await env.model('res.company').browse([companyId]).read(['currency_id']);
    currencyId = company!.currency_id as number;
    const acc = await env.model('x_account').searchRead([['x_company_id', '=', companyId]], ['x_code']);
    accounts = Object.fromEntries(acc.map((a) => [a.x_code as string, a.id as number]));
    miscJournal = (await env.model('x_journal').search([['x_code', '=', 'MISC'], ['x_company_id', '=', companyId]], { limit: 1 })).ids[0]!;
    customer = (await env.model('res.partner').create({ name: 'Closed FY customer' })).ids[0]!;

    // FY 2025 holds a posted mixed-VAT invoice (1,000 taxable + 500 exempt + 70 VAT = 1,570) and a posted vendor bill
    const common = { x_company_id: companyId, x_currency_id: currencyId, x_company_currency_id: currencyId, x_partner_id: customer, x_date: '2025-06-10', x_vat_rate: 7 };
    ids.invoice = (await env.model('x_move').create({
      ...common, x_move_type: 'out_invoice',
      x_line_ids: [line('receivable', '1120', customer, 1570), line('base', '4100', null, -1000), line('base', '4100', null, -500), line('vat', '2150', null, -70)],
    })).ids[0]!;
    await post('x_move', [ids.invoice], 'th_accounting.move_post');
    ids.bill = (await env.model('x_move').create({
      ...common, x_move_type: 'in_invoice',
      x_line_ids: [line('base', '5200', null, 400), line('vat', '1140', null, 28), line('payable', '2100', customer, -428)],
    })).ids[0]!;
    await post('x_move', [ids.bill], 'th_accounting.move_post');

    fyId = (await env.model('x_fiscal_year').create({ x_name: 'FY 2025', x_date_from: '2025-01-01', x_date_to: '2025-12-31', x_company_id: companyId })).ids[0]!;
    await post('x_fiscal_year', [fyId], 'th_accounting.fiscal_year_close');

    // the upgrade backfills the stored fields of the posted moves of the closed year
    await apply(current);
  }, 300_000);

  afterAll(async () => {
    await engine?.onApplicationShutdown();
    vi.unstubAllEnvs();
  });

  it('backfills x_vat_posted and x_amount_total_posted on posted moves of the closed year', async () => {
    const inv = await reread(ids.invoice!, ['x_state', 'x_vat_posted', 'x_amount_total_posted', 'x_amount_total', 'x_payment_status']);
    expect(inv.x_state).toBe('posted');
    expect(inv.x_vat_posted).toBeCloseTo(70, 2);
    expect(inv.x_amount_total_posted).toBe(1570);
    // x_amount_total keeps its rate-based definition (1,500 * 7% = 105 VAT) for upgrade safety
    expect(inv.x_amount_total).toBeCloseTo(1605, 2);
    expect(inv.x_payment_status).toBe('not_paid');
    const bill = await reread(ids.bill!, ['x_vat_posted', 'x_amount_total_posted', 'x_payment_status']);
    expect(bill.x_vat_posted).toBeCloseTo(-28, 2);
    expect(bill.x_amount_total_posted).toBeCloseTo(428, 2);
    expect(bill.x_payment_status).toBe('not_paid');
    expect((await env.model('x_fiscal_year').browse([fyId]).read(['x_state']))[0]!.x_state).toBe('closed');
  });

  it('lets x_ref be edited on a posted move of the closed year', async () => {
    await env.model('x_move').browse([ids.invoice!]).write({ x_ref: 'PO 2025-001' });
    expect((await reread(ids.invoice!, ['x_ref'])).x_ref).toBe('PO 2025-001');
  });

  it('settles an invoice of the closed year with a payment entry of an open year', async () => {
    const payment = (await env.model('x_move').create({
      x_move_type: 'entry', x_company_id: companyId, x_currency_id: currencyId, x_company_currency_id: currencyId,
      x_journal_id: miscJournal, x_date: '2026-02-01',
      x_line_ids: [line(null, '1110', null, 1000), line('receivable', '1120', customer, -1000)],
    })).ids[0]!;
    await post('x_move', [payment], 'th_accounting.move_post');
    await post('x_move_line', [await lineOf(ids.invoice!, 'receivable'), await lineOf(payment, 'receivable')], 'th_accounting.reconcile');
    const partial = await reread(ids.invoice!, ['x_residual', 'x_payment_status']);
    expect(partial.x_residual).toBeCloseTo(570, 2);
    expect(partial.x_payment_status).toBe('partial');

    const rest = (await env.model('x_move').create({
      x_move_type: 'entry', x_company_id: companyId, x_currency_id: currencyId, x_company_currency_id: currencyId,
      x_journal_id: miscJournal, x_date: '2026-02-02',
      x_line_ids: [line(null, '1110', null, 570), line('receivable', '1120', customer, -570)],
    })).ids[0]!;
    await post('x_move', [rest], 'th_accounting.move_post');
    await post('x_move_line', [await lineOf(ids.invoice!, 'receivable'), await lineOf(rest, 'receivable')], 'th_accounting.reconcile');
    const paid = await reread(ids.invoice!, ['x_residual', 'x_payment_status', 'x_state']);
    expect(paid.x_residual).toBeCloseTo(0, 2);
    expect(paid.x_payment_status).toBe('paid');
    expect(paid.x_state).toBe('posted');
  });

  it('refuses to move a posted move of an open year into the closed year by changing its date', async () => {
    const open = (await env.model('x_move').create({
      x_move_type: 'entry', x_company_id: companyId, x_currency_id: currencyId, x_company_currency_id: currencyId,
      x_journal_id: miscJournal, x_date: '2026-03-01',
      x_line_ids: [line(null, '1110', null, 40), line(null, '1100', null, -40)],
    })).ids[0]!;
    await post('x_move', [open], 'th_accounting.move_post');
    // x_date and x_company_id of a posted move are locked by its state (also for sudo writes), so a posted move cannot be
    // moved into the closed year; the 1.9.0 date-change automation (move_closed_fiscal_year_date_check) is a second line
    await expect(env.model('x_move').browse([open]).write({ x_date: '2025-06-30' })).rejects.toThrow(/locked/i);
    await expect(env.sudo().model('x_move').browse([open]).write({ x_date: '2025-06-30' })).rejects.toThrow(/locked/i);
    const other = (await env.model('res.company').create({ name: 'Other FY Co', currency_id: currencyId })).ids[0]!;
    await expect(env.sudo().model('x_move').browse([open]).write({ x_company_id: other })).rejects.toThrow(/locked/i);
    const after = await reread(open, ['x_date', 'x_state']);
    expect([after.x_date, after.x_state]).toEqual(['2026-03-01', 'posted']);
    // x_ref stays editable on it
    await env.model('x_move').browse([open]).write({ x_ref: 'still editable' });
    expect((await reread(open, ['x_ref'])).x_ref).toBe('still editable');
  });

  it('still refuses to post a new move into the closed year', async () => {
    const late = (await env.model('x_move').create({
      x_move_type: 'entry', x_company_id: companyId, x_currency_id: currencyId, x_company_currency_id: currencyId,
      x_journal_id: miscJournal, x_date: '2025-11-30',
      x_line_ids: [line(null, '1110', null, 50), line(null, '1100', null, -50)],
    })).ids[0]!;
    await expect(post('x_move', [late], 'th_accounting.move_post')).rejects.toThrow(/closed.*locked/i);
    expect((await reread(late, ['x_state'])).x_state).toBe('draft');
  });
});
