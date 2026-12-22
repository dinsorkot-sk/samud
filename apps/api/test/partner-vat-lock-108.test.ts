import 'reflect-metadata';
import { ButtonService, FieldLockError, type Env, type TenantHandle } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineService } from '../src/engine/engine.service';
import { PacksService } from '../src/engine/packs.service';

const TENANT = `vat108_${Date.now().toString(36)}`;

describe('Issue #108 conditional res.partner.vat lock', { timeout: 300_000 }, () => {
  let engine: EngineService;
  let packs: PacksService;
  let handle: TenantHandle;
  let su: Env;
  let companyId: number;
  let currencyId: number;
  let salJournalId: number;
  let miscJournalId: number;
  let arAccId: number;
  let revAccId: number;
  let vatAccId: number;
  let expAccId: number;
  let cashAccId: number;
  let sellerEnv: Env;
  let accountingEnv: Env;
  let accountingManagerEnv: Env;
  let adminEnv: Env;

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
    const accountingUser = await group('th_accounting.user');
    const accountingManager = await group('th_accounting.manager');
    const system = await group('base.group_system');

    const mk = async (name: string, login: string, groups: number[]) => (await su.model('res.users').create({
      name, login, company_id: companyId, company_ids: [companyId], group_ids: groups,
    })).ids[0]!;
    const sellerId = await mk('Seller', `seller108-${Date.now()}@test`, [salesUser]);
    const accountingId = await mk('Accounting', `accounting108-${Date.now()}@test`, [accountingUser]);
    const accountingManagerId = await mk('Accounting Manager', `acctmgr108-${Date.now()}@test`, [accountingManager]);
    const adminId = await mk('Admin', `admin108-${Date.now()}@test`, [system]);

    const journals = await su.model('x_journal').searchRead([['x_company_id', '=', companyId]], ['x_code']);
    const journal = (code: string) => (journals.find((j) => j.x_code === code)?.id ?? journals[0]!.id) as number;
    salJournalId = journal('SAL');
    miscJournalId = journal('MISC');

    const accounts = await su.model('x_account').searchRead([['x_company_id', '=', companyId]], ['x_code']);
    const acc = (code: string) => accounts.find((a) => a.x_code === code)!.id as number;
    arAccId = acc('1120');
    revAccId = acc('4100');
    vatAccId = acc('2150');
    expAccId = acc('5200');
    cashAccId = acc('1100');

    sellerEnv = handle.env({ uid: sellerId, companyIds: [companyId] });
    accountingEnv = handle.env({ uid: accountingId, companyIds: [companyId] });
    accountingManagerEnv = handle.env({ uid: accountingManagerId, companyIds: [companyId] });
    adminEnv = handle.env({ uid: adminId, companyIds: [companyId] });
  }, 300_000);

  afterAll(async () => {
    await engine?.onApplicationShutdown();
    vi.unstubAllEnvs();
  });

  it('allows setting and editing partner vat until a posted tax document exists, then locks it except for accounting manager / system', async () => {
    const bs = new ButtonService(su);

    // Sales user can create a partner with a VAT ID and edit it before any posted tax document
    const [partnerId] = (await sellerEnv.model('res.partner').create({
      name: 'Customer 108',
      vat: '0105550001119',
      company_id: companyId,
    })).ids as [number];

    await sellerEnv.model('res.partner').browse(partnerId).write({ vat: '0105550002221' });

    // A draft tax document does not lock partner.vat
    const [invId] = (await accountingEnv.model('x_move').create({
      x_move_type: 'out_invoice',
      x_state: 'draft',
      x_company_id: companyId,
      x_journal_id: salJournalId,
      x_currency_id: currencyId,
      x_company_currency_id: currencyId,
      x_partner_id: partnerId,
      x_date: '2026-07-15',
      x_vat_rate: 7,
      x_line_ids: [
        { op: 'create', values: { x_name: 'AR', x_account_id: arAccId, x_partner_id: partnerId, x_role: 'receivable', x_debit: 1070, x_credit: 0, x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: companyId, x_amount_currency: 1070 } },
        { op: 'create', values: { x_name: 'Sales', x_account_id: revAccId, x_role: 'base', x_debit: 0, x_credit: 1000, x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: companyId, x_amount_currency: -1000 } },
        { op: 'create', values: { x_name: 'Output VAT', x_account_id: vatAccId, x_role: 'vat', x_debit: 0, x_credit: 70, x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: companyId, x_amount_currency: -70 } },
      ],
    })).ids as [number];

    await sellerEnv.model('res.partner').browse(partnerId).write({ vat: '0105550003332' });

    // A posted non-tax journal entry ('entry') also does not lock partner.vat
    const [jeId] = (await su.model('x_move').create({
      x_move_type: 'entry',
      x_state: 'draft',
      x_company_id: companyId,
      x_journal_id: miscJournalId,
      x_currency_id: currencyId,
      x_company_currency_id: currencyId,
      x_partner_id: partnerId,
      x_date: '2026-07-15',
      x_line_ids: [
        { op: 'create', values: { x_name: 'Expense', x_account_id: expAccId, x_debit: 100, x_credit: 0, x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: companyId, x_amount_currency: 100 } },
        { op: 'create', values: { x_name: 'Cash', x_account_id: cashAccId, x_debit: 0, x_credit: 100, x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: companyId, x_amount_currency: -100 } },
      ],
    })).ids as [number];
    await bs.execute('x_move', [jeId], { action: 'th_accounting.move_post' });
    await sellerEnv.model('res.partner').browse(partnerId).write({ vat: '0105550004444' });

    // Once a posted tax document (out_invoice) exists, sales and accounting users cannot change vat
    await bs.execute('x_move', [invId], { action: 'th_accounting.move_post' });
    await expect(sellerEnv.model('res.partner').browse(partnerId).write({ vat: '0105550005556' }))
      .rejects.toThrow(FieldLockError);
    await expect(accountingEnv.model('res.partner').browse(partnerId).write({ vat: '0105550005556' }))
      .rejects.toThrow(FieldLockError);

    // Other fields and no-op saves repeating the same vat still succeed
    await sellerEnv.model('res.partner').browse(partnerId).write({ phone: '02-123-4567', vat: '0105550004444' });

    // Accounting manager and system admin can override if needed
    await accountingManagerEnv.model('res.partner').browse(partnerId).write({ vat: '0105550006668' });
    await adminEnv.model('res.partner').browse(partnerId).write({ vat: '0105550007770' });
    const [row] = await adminEnv.model('res.partner').browse(partnerId).read(['vat', 'phone']);
    expect(row).toMatchObject({ vat: '0105550007770', phone: '02-123-4567' });
  });
});
