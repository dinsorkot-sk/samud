import 'reflect-metadata';
import { ButtonService, type Env, type TenantHandle } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineService } from '../src/engine/engine.service';
import { PacksService } from '../src/engine/packs.service';
import { printHtml } from './report-print';

describe('th_pos V09-T1 starter pack flow', { timeout: 120_000 }, () => {
  const TENANT = `pos_flow_${Date.now().toString(36)}`;
  let engine: EngineService;
  let packs: PacksService;
  let handle: TenantHandle;
  let su: Env;
  let companyA: number;
  let companyB: number;
  let posUserGroupId: number;
  let posManagerGroupId: number;
  let cashierA: Env;
  let managerB: Env;
  let configAId: number;
  let productEspressoId: number;
  let productCroissantId: number;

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
      name: 'Phuket Cafe Co., Ltd.',
      currency_id: thbId,
    })).ids;

    const freshEnv = async () => handle.env({ uid: 1 });
    for (const packName of ['th_accounting', 'th_product', 'th_inventory', 'th_pos'] as const) {
      const pack = await packs.load(packName);
      await packs.apply(handle, freshEnv, pack, { company: companyA! });
    }
    // Apply th_accounting and th_pos to companyB as well so companyB has sequences & default POS-01
    for (const packName of ['th_accounting', 'th_pos'] as const) {
      const pack = await packs.load(packName);
      await packs.apply(handle, freshEnv, pack, { company: companyB! });
    }

    [posUserGroupId] = (await su.model('res.groups').search([['code', '=', 'th_pos.user']], { limit: 1 })).ids;
    [posManagerGroupId] = (await su.model('res.groups').search([['code', '=', 'th_pos.manager']], { limit: 1 })).ids;
    expect(posUserGroupId).toBeGreaterThan(0);
    expect(posManagerGroupId).toBeGreaterThan(0);

    const [uidCashierA] = (await su.model('res.users').create({
      name: 'POS Cashier A',
      login: 'pos.cashier.a@samud.test',
      company_id: companyA,
      company_ids: [companyA!],
      group_ids: [{ op: 'set', ids: [posUserGroupId!] }],
    })).ids;
    const [uidManagerB] = (await su.model('res.users').create({
      name: 'POS Manager B',
      login: 'pos.mgr.b@samud.test',
      company_id: companyB,
      company_ids: [companyB!],
      group_ids: [{ op: 'set', ids: [posManagerGroupId!] }],
    })).ids;

    cashierA = handle.env({ uid: uidCashierA!, companyIds: [companyA!] });
    managerB = handle.env({ uid: uidManagerB!, companyIds: [companyB!] });

    // Verify default register POS-01 seeded for both companies
    const configsA = await cashierA.model('x_pos_config').searchRead([], ['x_code', 'x_name', 'x_receipt_prefix', 'x_journal_code']);
    expect(configsA.length).toBe(1);
    expect(configsA[0]?.x_code).toBe('POS-01');
    expect(configsA[0]?.x_receipt_prefix).toBe('ABB/');
    expect(configsA[0]?.x_journal_code).toBe('SAL');
    configAId = Number(configsA[0]!.id);

    const configsB = await managerB.model('x_pos_config').searchRead([], ['x_code']);
    expect(configsB.length).toBe(1);
    expect(configsB[0]?.x_code).toBe('POS-01');

    // Create two sample products for Company A
    [productEspressoId] = (await su.model('x_product').create({
      x_name: 'Iced Espresso',
      x_sku: 'ESP-001',
      x_list_price: 100,
      x_company_id: companyA,
    })).ids;
    [productCroissantId] = (await su.model('x_product').create({
      x_name: 'Butter Croissant',
      x_sku: 'CRO-001',
      x_list_price: 50,
      x_company_id: companyA,
    })).ids;
  }, 360_000);

  afterAll(async () => {
    await engine?.onApplicationShutdown();
    vi.unstubAllEnvs();
  });

  it('runs open session -> order with lines -> pay & post ABB -> balanced GL -> close session totals', async () => {
    // 1. Create and open a POS session
    const [sessionId] = (await cashierA.model('x_pos_session').create({
      x_config_id: configAId,
      x_opening_cash: 2000,
      x_company_id: companyA,
    })).ids;

    const [sessionBefore] = await cashierA.model('x_pos_session').browse(sessionId!).read(['x_name', 'x_state']);
    expect(String(sessionBefore?.x_name)).toMatch(/^POS\/\d{4}/);
    expect(sessionBefore?.x_state).toBe('opening');

    await new ButtonService(cashierA).execute('x_pos_session', [sessionId!], { action: 'th_pos.session_open' });
    const [sessionOpened] = await cashierA.model('x_pos_session').browse(sessionId!).read(['x_state', 'x_opened_at']);
    expect(sessionOpened?.x_state).toBe('opened');
    expect(sessionOpened?.x_opened_at).toBeTruthy();

    // 2. Create Order #1 with 2 lines: 2x100 + 1x50 = 250 subtotal, VAT 7% = 17.50, Total = 267.50, Paid = 300, Change = 32.50
    const [order1Id] = (await cashierA.model('x_pos_order').create({
      x_session_id: sessionId,
      x_payment_method: 'cash',
      x_paid_amount: 300,
      x_client_uid: 'offline-uid-001',
      x_company_id: companyA,
    })).ids;

    await cashierA.model('x_pos_order_line').create({
      x_order_id: order1Id,
      x_product_id: productEspressoId,
      x_description: 'Iced Espresso',
      x_qty: 2,
      x_unit_price: 100,
      x_company_id: companyA,
    });
    await cashierA.model('x_pos_order_line').create({
      x_order_id: order1Id,
      x_product_id: productCroissantId,
      x_description: 'Butter Croissant',
      x_qty: 1,
      x_unit_price: 50,
      x_company_id: companyA,
    });

    // 3. Pay & Post ABB Receipt
    await new ButtonService(cashierA).execute('x_pos_order', [order1Id!], { action: 'th_pos.order_pay_post' });

    const [order1] = await cashierA.model('x_pos_order').browse(order1Id!).read([
      'x_name', 'x_state', 'x_subtotal', 'x_vat_amount', 'x_total_amount', 'x_paid_amount', 'x_change_amount', 'x_move_id', 'x_client_uid',
    ]);
    expect(String(order1?.x_name)).toMatch(/^ABB\/\d{4}/);
    expect(order1?.x_state).toBe('posted');
    expect(Number(order1?.x_subtotal)).toBe(250);
    expect(Number(order1?.x_vat_amount)).toBe(17.5);
    expect(Number(order1?.x_total_amount)).toBe(267.5);
    expect(Number(order1?.x_change_amount)).toBe(32.5);
    expect(order1?.x_client_uid).toBe('offline-uid-001');

    const moveId = idOf(order1?.x_move_id);
    expect(moveId).toBeGreaterThan(0);

    // 4. Verify balanced posted x_move in GL
    const [move] = await su.model('x_move').browse(moveId!).read(['x_state', 'x_move_type', 'x_ref']);
    expect(move?.x_state).toBe('posted');

    const moveLines = await su.model('x_move_line').searchRead(
      [['x_move_id', '=', moveId]],
      ['x_account_id', 'x_debit', 'x_credit', 'x_role'],
    );
    expect(moveLines.length).toBe(3);

    const totalDebit = Math.round(moveLines.reduce((s, l) => s + Number(l.x_debit || 0), 0) * 100) / 100;
    const totalCredit = Math.round(moveLines.reduce((s, l) => s + Number(l.x_credit || 0), 0) * 100) / 100;
    expect(totalDebit).toBe(267.5);
    expect(totalCredit).toBe(267.5);

    const accountIds = moveLines.map((l) => idOf(l.x_account_id)!).filter(Boolean);
    const accounts = await su.model('x_account').searchRead([['id', 'in', accountIds]], ['x_code']);
    const codeById = new Map(accounts.map((a) => [Number(a.id), String(a.x_code)]));

    const byCode = new Map(moveLines.map((l) => [codeById.get(idOf(l.x_account_id)!), { debit: Number(l.x_debit || 0), credit: Number(l.x_credit || 0) }]));
    expect(byCode.get('1110')).toEqual({ debit: 267.5, credit: 0 });
    expect(byCode.get('4100')).toEqual({ debit: 0, credit: 250 });
    expect(byCode.get('2150')).toEqual({ debit: 0, credit: 17.5 });

    // 5. Verify ABB Tax Invoice report renders properly
    const rendered = await printHtml(cashierA, [['model_name', '=', 'x_pos_order']], order1Id!, 'pos-receipt');
    for (const text of ['250.00', '17.50', '267.50', 'เงินสด']) expect(rendered).toContain(text);
    expect(rendered).not.toContain('DRAFT');
    expect(rendered).toContain('ใบกำกับภาษีอย่างย่อ');
    expect(rendered).toContain(String(order1?.x_name));
    expect(rendered).toContain('Iced Espresso');
    expect(rendered).toContain('VAT INCLUDED');

    // 6. Double-post rejection
    await expect(
      new ButtonService(cashierA).execute('x_pos_order', [order1Id!], { action: 'th_pos.order_pay_post' }),
    ).rejects.toThrow();

    // 7. Create a second posted order (PromptPay: 100 + 7 = 107) and one draft order (should be excluded from session close totals)
    const [order2Id] = (await cashierA.model('x_pos_order').create({
      x_session_id: sessionId,
      x_payment_method: 'promptpay',
      x_paid_amount: 107,
      x_company_id: companyA,
    })).ids;
    await cashierA.model('x_pos_order_line').create({
      x_order_id: order2Id,
      x_product_id: productEspressoId,
      x_description: 'Iced Espresso',
      x_qty: 1,
      x_unit_price: 100,
      x_company_id: companyA,
    });
    await new ButtonService(cashierA).execute('x_pos_order', [order2Id!], { action: 'th_pos.order_pay_post' });

    const [draftOrderId] = (await cashierA.model('x_pos_order').create({
      x_session_id: sessionId,
      x_payment_method: 'cash',
      x_paid_amount: 0,
      x_company_id: companyA,
    })).ids;
    expect(draftOrderId).toBeGreaterThan(0);

    // An unpaid or cancelled receipt says so on paper
    const [cancelledId] = (await cashierA.model('x_pos_order').create({ x_session_id: sessionId, x_payment_method: 'cash', x_paid_amount: 0, x_company_id: companyA })).ids;
    expect(await printHtml(cashierA, [['model_name', '=', 'x_pos_order']], cancelledId!)).toContain('DRAFT');
    await new ButtonService(cashierA).execute('x_pos_order', [cancelledId!], { action: 'th_pos.order_cancel' });
    expect(await printHtml(cashierA, [['model_name', '=', 'x_pos_order']], cancelledId!)).toContain('CANCELLED');

    // 8. Close session and verify aggregated posted totals (267.5 + 107 = 374.5, count = 2)
    await new ButtonService(cashierA).execute('x_pos_session', [sessionId!], { action: 'th_pos.session_close' });
    const [sessionClosed] = await cashierA.model('x_pos_session').browse(sessionId!).read([
      'x_state', 'x_closed_at', 'x_order_count', 'x_total_sales',
    ]);
    expect(sessionClosed?.x_state).toBe('closed');
    expect(sessionClosed?.x_closed_at).toBeTruthy();
    expect(Number(sessionClosed?.x_order_count)).toBe(2);
    expect(Number(sessionClosed?.x_total_sales)).toBe(374.5);
  });

  it('rejects insufficient payment and orders without lines', async () => {
    const [sessionId] = (await cashierA.model('x_pos_session').create({
      x_config_id: configAId,
      x_company_id: companyA,
    })).ids;
    await new ButtonService(cashierA).execute('x_pos_session', [sessionId!], { action: 'th_pos.session_open' });

    // Empty order -> rejected
    const [emptyOrderId] = (await cashierA.model('x_pos_order').create({
      x_session_id: sessionId,
      x_payment_method: 'cash',
      x_paid_amount: 100,
      x_company_id: companyA,
    })).ids;
    await expect(
      new ButtonService(cashierA).execute('x_pos_order', [emptyOrderId!], { action: 'th_pos.order_pay_post' }),
    ).rejects.toThrow();

    // Insufficient payment (subtotal 100 -> total 107, paid 100) -> rejected
    const [underpaidOrderId] = (await cashierA.model('x_pos_order').create({
      x_session_id: sessionId,
      x_payment_method: 'cash',
      x_paid_amount: 100,
      x_company_id: companyA,
    })).ids;
    await cashierA.model('x_pos_order_line').create({
      x_order_id: underpaidOrderId,
      x_product_id: productEspressoId,
      x_description: 'Iced Espresso',
      x_qty: 1,
      x_unit_price: 100,
      x_company_id: companyA,
    });
    await expect(
      new ButtonService(cashierA).execute('x_pos_order', [underpaidOrderId!], { action: 'th_pos.order_pay_post' }),
    ).rejects.toThrow();

    // Verify order remained draft and no GL move was created
    const [stillDraft] = await cashierA.model('x_pos_order').browse(underpaidOrderId!).read(['x_state', 'x_move_id']);
    expect(stillDraft?.x_state).toBe('draft');
    expect(idOf(stillDraft?.x_move_id)).toBeNull();
  });

  it('enforces multi-company isolation across all POS models', async () => {
    // Company B manager should see only Company B's POS-01 register, and zero sessions/orders/lines from Company A
    const configsSeenByB = await managerB.model('x_pos_config').searchRead([], ['id', 'x_company_id']);
    expect(configsSeenByB.every((r) => idOf(r.x_company_id) === companyB)).toBe(true);

    const sessionsSeenByB = await managerB.model('x_pos_session').searchRead([], ['id', 'x_company_id']);
    expect(sessionsSeenByB.length).toBe(0);

    const ordersSeenByB = await managerB.model('x_pos_order').searchRead([], ['id', 'x_company_id']);
    expect(ordersSeenByB.length).toBe(0);

    const linesSeenByB = await managerB.model('x_pos_order_line').searchRead([], ['id', 'x_company_id']);
    expect(linesSeenByB.length).toBe(0);
  });
});
