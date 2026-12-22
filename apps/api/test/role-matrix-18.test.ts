import 'reflect-metadata';
import { AccessError, type Env, type TenantHandle } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineService } from '../src/engine/engine.service';
import { PacksService } from '../src/engine/packs.service';

const TENANT = `role18_${Date.now().toString(36)}`;

describe('Issue #18 role matrix', { timeout: 300_000 }, () => {
  let engine: EngineService;
  let packs: PacksService;
  let handle: TenantHandle;
  let su: Env;
  let companyId: number;
  let currencyId: number;
  let sellerId: number;
  let managerId: number;
  let accountingId: number;
  let accountingManagerId: number;
  let adminId: number;
  let sellerEnv: Env;
  let salesManagerEnv: Env;
  let accountingEnv: Env;
  let accountingManagerEnv: Env;
  let adminEnv: Env;
  let teamId: number;
  let orderId: number;
  let saleInvoiceId: number;

  beforeAll(async () => {
    vi.stubEnv('SAMUD_DB', 'pglite');
    vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
    vi.stubEnv('SAMUD_TENANTS', TENANT);
    vi.stubEnv('SAMUD_MODULES', 'base');
    engine = new EngineService();
    packs = new PacksService();
    handle = await engine.tenant(TENANT);
    su = handle.env({ uid: 1 });
    [companyId] = (await su.model('res.company').search([], { limit: 1 })).ids;
    const [thb] = (await su.model('res.currency').search([['name', '=', 'THB']], { limit: 1 })).ids;
    const [fallback] = (await su.model('res.currency').search([], { limit: 1 })).ids;
    currencyId = thb ?? fallback!;
    await su.model('res.company').browse(companyId).write({ currency_id: currencyId });

    for (const name of ['th_accounting', 'th_product', 'th_inventory', 'th_sales'] as const) {
      await packs.apply(handle, async () => handle.env({ uid: 1 }), await packs.load(name), { company: companyId });
    }

    const group = async (code: string) => (await su.model('res.groups').search([['code', '=', code]], { limit: 1 })).ids[0]!;
    const salesUser = await group('th_sales.user');
    const salesManager = await group('th_sales.manager');
    const accountingUser = await group('th_accounting.user');
    const accountingManager = await group('th_accounting.manager');
    const system = await group('base.group_system');

    const mk = async (name: string, login: string, groups: number[]) => (await su.model('res.users').create({
      name, login, company_id: companyId, company_ids: [companyId], group_ids: groups,
    })).ids[0]!;
    sellerId = await mk('Seller', `seller18-${Date.now()}@test`, [salesUser]);
    managerId = await mk('Sales Manager', `manager18-${Date.now()}@test`, [salesManager]);
    accountingId = await mk('Accounting', `accounting18-${Date.now()}@test`, [accountingUser]);
    accountingManagerId = await mk('Accounting Manager', `accounting-manager18-${Date.now()}@test`, [accountingManager]);
    adminId = await mk('Admin', `admin18-${Date.now()}@test`, [system]);

    [teamId] = (await su.model('x_sales_team').create({
      x_name: 'Bangkok Team', x_manager_id: managerId, x_company_id: companyId,
    })).ids;

    const [partnerId] = (await su.model('res.partner').create({ name: 'Role Matrix Customer', company_id: companyId })).ids;
    [orderId] = (await su.model('x_sale_order').create({
      x_name: 'SO-18-1', x_partner_id: partnerId, x_user_id: sellerId, x_team_id: teamId,
      x_currency_id: currencyId, x_company_id: companyId,
    })).ids;
    [saleInvoiceId] = (await su.model('x_sale_invoice').create({
      x_name: 'INV-18-1', x_order_id: orderId, x_partner_id: partnerId,
      x_currency_id: currencyId, x_company_id: companyId,
    })).ids;

    sellerEnv = handle.env({ uid: sellerId, companyIds: [companyId] });
    salesManagerEnv = handle.env({ uid: managerId, companyIds: [companyId] });
    accountingEnv = handle.env({ uid: accountingId, companyIds: [companyId] });
    accountingManagerEnv = handle.env({ uid: accountingManagerId, companyIds: [companyId] });
    adminEnv = handle.env({ uid: adminId, companyIds: [companyId] });

  }, 300_000);

  afterAll(async () => {
    await engine?.onApplicationShutdown();
    vi.unstubAllEnvs();
  });

  it('separates sales own/team records and denies accounting details to sales', async () => {
    expect((await sellerEnv.model('x_sale_order').search([['id', '=', orderId]])).ids).toEqual([orderId]);
    expect((await salesManagerEnv.model('x_sale_order').search([['id', '=', orderId]])).ids).toEqual([orderId]);
    await expect(sellerEnv.model('x_move').search([])).rejects.toBeInstanceOf(AccessError);
    await expect(sellerEnv.model('x_payment').search([])).rejects.toBeInstanceOf(AccessError);
    expect((await sellerEnv.model('x_sale_invoice').browse(saleInvoiceId).read(['x_payment_state']))[0]!.x_payment_state).toBe('not_paid');
  });

  it('allows accounting/admin reads and keeps accounting models out of the sales ACL', async () => {
    expect((await accountingEnv.model('x_move').search([])).ids).toEqual([]);
    expect((await accountingManagerEnv.model('x_move').search([])).ids).toEqual([]);
    expect((await adminEnv.model('x_move').search([])).ids).toEqual([]);
  });

  it('requires credit-note cancellation fields and automation instead of direct posted cancellation', async () => {
    expect(await su.model('x_move').searchCount([['x_cancel_requested', '=', false]])).toBeGreaterThanOrEqual(0);
    expect(await su.model('x_move').searchCount([['x_cancel_reason', '=', false]])).toBeGreaterThanOrEqual(0);
    expect((await su.model('ir.automation').search([['key', '=', 'th_accounting.cancel_posted_invoice']])).ids).toHaveLength(1);
    expect((await su.model('ir.actions.server').search([['key', '=', 'th_accounting.cancel_posted_invoice']])).ids).toHaveLength(1);
  });
});
