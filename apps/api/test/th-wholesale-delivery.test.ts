import 'reflect-metadata';
import { ButtonService, type Env, type TenantHandle } from '@samud/engine';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineService } from '../src/engine/engine.service';
import { PacksService } from '../src/engine/packs.service';
import { ReportPdfService } from '../src/engine/report-pdf.service';
import { generatePromptPayPayload } from '../src/engine/payments/promptpay';
import { ReportService, ServerActionService, getMenus, type MenuNode } from '@samud/engine';
import { authMe, uiButtons } from '../src/engine/ui-buttons';
import { getAction, getView } from '@samud/engine';

/** 120 x 60 checkerboard */
const SAMPLE_LOGO = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAHgAAAA8CAIAAAAiz+n/AAAAkElEQVR42u3ZMQ0AIAxE0RphxxUmMYITJOChA2nSl/z9krde3D3TjXXSddsN0KBBgwYNGjRo0KBBgwYNGjRo0KBBgwYNGjRo0KCLQsP6swsaNGjQoEGDBg0aNGjQoEGDBg0aNGjQoEGDBg0adFVoWF5w0KBBgwYNGjRo0KBBgwYNGjRo0KBBgwYNGjRo0K2hH5P2khYtTEsSAAAAAElFTkSuQmCC';

const REQUIRED_PACKS = [
  'th_accounting',
  'th_product',
  'th_inventory',
  'th_sales',
  'th_wholesale_delivery',
] as const;

describe('th_wholesale_delivery starter pack (Phase 1)', { timeout: 120_000 }, () => {
  const TENANT = `wholesale_delivery_${Date.now().toString(36)}`;
  let engine: EngineService;
  let packs: PacksService;
  let handle: TenantHandle;
  let mainCompanyId: number;
  let partnerId: number;
  let productId: number;
  let profileId: number;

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

    const freshEnv = async () => handle.env({ uid: 1 });
    for (const name of REQUIRED_PACKS) {
      const pack = await packs.load(name);
      await packs.apply(handle, freshEnv, pack, { company: mainCompanyId });
    }

    const setupEnv = handle.env({ uid: 1 });
    const partners = await setupEnv.model('res.partner').create({
      name: 'Fresh Market Shop A',
    });
    partnerId = partners.ids[0]!;

    const products = await setupEnv.model('x_product').create({
      x_name: 'Fresh Pork Shoulder 1kg',
      x_company_id: mainCompanyId,
    });
    productId = products.ids[0]!;
  }, 480_000);

  afterAll(async () => {
    await engine?.onApplicationShutdown();
    vi.unstubAllEnvs();
  });

  it('re-applies th_wholesale_delivery idempotently', async () => {
    const freshEnv = async () => handle.env({ uid: 1 });
    const pack = await packs.load('th_wholesale_delivery');
    const result = await packs.apply(handle, freshEnv, pack, { company: mainCompanyId });

    expect(result.pack).toBe('th_wholesale_delivery');
    expect(result.created).toEqual({
      models: 0,
      fields: 0,
      records: 0,
      menus: 0,
      views: 0,
    });
  });

  it('creates a customer spec & delivery profile', async () => {
    const env = handle.env({ uid: 1 });
    const rs = await env.model('x_customer_profile').create({
      x_name: 'Shop A - Morning Route',
      x_partner_id: partnerId,
      x_company_id: mainCompanyId,
      x_product_spec: 'Trim fat < 1cm, vacuum pack 2kg',
      x_location_url: 'https://maps.google.com/?q=13.7563,100.5018',
      x_shop_photo_url: 'https://example.com/photos/shop-a.jpg',
      x_contact_phone: '081-234-5678',
      x_delivery_window: '05:00-07:00',
      x_drop_off_note: 'Place inside blue cooler behind kitchen door',
      x_billing_method: 'credit',
      x_credit_limit: 50000,
      x_overdue_amount: 0,
      x_credit_blocked: false,
      x_route_zone: 'Zone-North-1',
    });
    profileId = rs.ids[0]!;
    expect(profileId).toBeGreaterThan(0);

    const [row] = await env.model('x_customer_profile').searchRead(
      [['id', '=', profileId]],
      [
        'x_name',
        'x_billing_method',
        'x_credit_limit',
        'x_credit_blocked',
        'x_drop_off_note',
      ],
    );
    expect(row?.x_billing_method).toBe('credit');
    expect(row?.x_credit_limit).toBe(50000);
    expect(row?.x_credit_blocked).toBe(false);
    expect(row?.x_drop_off_note).toContain('blue cooler');
  });

  const makeUser = async (login: string, groupCode: string): Promise<Env> => {
    const su = handle.env({ uid: 1 });
    const [groupId] = (await su.model('res.groups').search([['code', '=', groupCode]], { limit: 1 })).ids;
    expect(groupId).toBeGreaterThan(0);
    const [uid] = (
      await su.model('res.users').create({
        name: login,
        login: `${login}@samud.test`,
        company_id: mainCompanyId,
        company_ids: [mainCompanyId],
        group_ids: [{ op: 'set', ids: [groupId!] }],
      })
    ).ids;
    return handle.env({ uid: uid!, companyIds: [mainCompanyId] });
  };
  const press = (env: Env, id: number, key: string) =>
    new ButtonService(env).execute('x_prep_order', [id], { action: `th_wholesale_delivery.prep_order_${key}` });
  const stateOf = async (id: number) =>
    (await handle.env({ uid: 1 }).model('x_prep_order').searchRead([['id', '=', id]], ['x_state']))[0]?.x_state;

  it('gates the prep order lifecycle by team and by complete weights', async () => {
    const prep = await makeUser('wd.prep', 'th_wholesale_delivery.prep');
    const acct = await makeUser('wd.acct', 'th_wholesale_delivery.accounting');
    const driver = await makeUser('wd.driver', 'th_wholesale_delivery.driver');
    const su = handle.env({ uid: 1 });

    const [prepId] = (
      await su.model('x_prep_order').create({
        x_name: 'PREP-0001',
        x_company_id: mainCompanyId,
        x_customer_profile_id: profileId,
        x_order_source: 'line_oa',
      })
    ).ids;
    expect(await stateOf(prepId!)).toBe('pending');

    // State can only move through transitions.
    await expect(su.model('x_prep_order').browse([prepId!]).write({ x_state: 'billed' })).rejects.toThrow();

    // Accounting cannot start packing; prep can.
    await expect(press(acct, prepId!, 'start_packing')).rejects.toThrow();
    await press(prep, prepId!, 'start_packing');
    expect(await stateOf(prepId!)).toBe('packing');

    // No lines -> cannot go to billing.
    await expect(press(prep, prepId!, 'ready')).rejects.toThrow(/at least one item/);
    const [lineId] = (
      await su.model('x_prep_order_line').create({
        x_prep_order_id: prepId!,
        x_product_id: productId,
        x_qty_ordered: 10,
        x_pricing_mode: 'weight',
        x_price_unit: 150,
      })
    ).ids;
    // Weighed line without actual weight -> blocked.
    await expect(press(prep, prepId!, 'ready')).rejects.toThrow(/actual weight/);
    await prep.model('x_prep_order_line').browse([lineId!]).write({ x_actual_weight_kg: 10.25 });
    await press(prep, prepId!, 'ready');
    expect(await stateOf(prepId!)).toBe('ready_for_billing');

    // Lines are frozen once sent to billing.
    await expect(su.model('x_prep_order_line').browse([lineId!]).write({ x_actual_weight_kg: 9 })).rejects.toThrow();

    // Accounting sends it back, prep corrects, resubmits.
    await press(acct, prepId!, 'return_to_packing');
    await prep.model('x_prep_order_line').browse([lineId!]).write({ x_actual_weight_kg: 10.5 });
    await press(prep, prepId!, 'ready');

    // Only accounting bills; only driver delivers.
    await expect(press(prep, prepId!, 'bill')).rejects.toThrow();
    await press(acct, prepId!, 'bill');
    expect(await stateOf(prepId!)).toBe('billed');
    await expect(press(acct, prepId!, 'deliver')).rejects.toThrow();
    await press(driver, prepId!, 'deliver');

    const [row] = await su
      .model('x_prep_order')
      .searchRead([['id', '=', prepId!]], ['x_state', 'x_amount_total', 'x_total_weight_kg']);
    expect(row?.x_state).toBe('delivered');
    expect(row?.x_amount_total).toBe(1575);
    expect(row?.x_total_weight_kg).toBe(10.5);
    await expect(press(su, prepId!, 'cancel')).rejects.toThrow();
  });

  const idOf = (v: unknown) => (Array.isArray(v) ? (v[0] as number) : (v as number));
  const onHand = async (product: number) => {
    const su = handle.env({ uid: 1 });
    const locs = await su.model('x_stock_location').searchRead([['x_company_id', '=', mainCompanyId], ['x_usage', '=', 'internal']], ['id']);
    const quants = await su.model('x_stock_quant').searchRead(
      [['x_product_id', '=', product], ['x_location_id', 'in', locs.map((l) => l.id as number)]],
      ['x_qty'],
    );
    return quants.reduce((t, q) => t + Number(q.x_qty || 0), 0);
  };
  const makeStockedProduct = async (name: string, qty: number) => {
    const su = handle.env({ uid: 1 });
    const [unit] = (await su.model('x_uom').search([['x_company_id', '=', mainCompanyId], ['x_name', '=', 'Units']])).ids;
    const [template] = (await su.model('x_product_template').create({ x_name: name, x_type: 'product', x_company_id: mainCompanyId })).ids;
    const [product] = (await su.model('x_product').create({
      x_name: name, x_template_id: template, x_list_price: 120, x_uom_id: unit, x_company_id: mainCompanyId,
    })).ids;
    if (qty > 0) {
      const locs = await su.model('x_stock_location').searchRead([['x_company_id', '=', mainCompanyId]], ['id', 'x_usage']);
      const stock = locs.find((l) => l.x_usage === 'internal')!.id as number;
      const vendor = locs.find((l) => l.x_usage === 'supplier')!.id as number;
      const [picking] = (await su.model('x_stock_picking').create({
        x_picking_type: 'incoming', x_location_id: vendor, x_location_dest_id: stock, x_company_id: mainCompanyId,
      })).ids;
      await su.model('x_stock_move').create({
        x_picking_id: picking, x_name: 'Receive', x_product_id: product, x_uom_id: unit, x_qty: qty, x_price_unit: 80,
        x_location_id: vendor, x_location_dest_id: stock, x_company_id: mainCompanyId,
      });
      await new ServerActionService(su).run('th_inventory.picking_validate', { model: 'x_stock_picking', ids: [picking!] });
    }
    return product!;
  };
  const readyOrder = async (name: string, product: number, weight: number, profile = profileId) => {
    const su = handle.env({ uid: 1 });
    const prep = await makeUser(`wd.prep.${name}`, 'th_wholesale_delivery.prep');
    const [id] = (await su.model('x_prep_order').create({ x_name: name, x_company_id: mainCompanyId, x_customer_profile_id: profile })).ids;
    await press(prep, id!, 'start_packing');
    await su.model('x_prep_order_line').create({
      x_prep_order_id: id!, x_product_id: product, x_qty_ordered: 10, x_pricing_mode: 'weight', x_price_unit: 150, x_actual_weight_kg: weight,
    });
    await press(prep, id!, 'ready');
    return id!;
  };

  it('bills in one click: posted invoice, stock deducted, PromptPay QR for the exact amount', async () => {
    const su = handle.env({ uid: 1 });
    await su.model('x_wholesale_config').create({ x_name: 'Main', x_company_id: mainCompanyId, x_promptpay_id: '081-234-5678' });
    const pork = await makeStockedProduct('Pork Belly (stock)', 50);
    expect(await onHand(pork)).toBe(50);
    const acct = await makeUser('wd.acct.bill', 'th_wholesale_delivery.accounting');
    const id = await readyOrder('PREP-BILL-1', pork, 10.5);

    await press(acct, id, 'bill');

    const [prep] = await su.model('x_prep_order').searchRead([['id', '=', id]], [
      'x_state', 'x_sale_order_id', 'x_invoice_id', 'x_billed_amount', 'x_promptpay_qr_ref', 'x_promptpay_payload',
    ]);
    expect(prep?.x_state).toBe('billed');
    expect(prep?.x_billed_amount).toBe(1575);
    expect(prep?.x_promptpay_qr_ref).toBeTruthy();
    expect(prep?.x_promptpay_payload).toBe(generatePromptPayPayload({ target: '0812345678', amount: 1575 }).payload);

    const [so] = await su.model('x_sale_order').browse(idOf(prep!.x_sale_order_id)).read(['x_state', 'x_delivery_id']);
    expect(so?.x_state).toBe('sale');
    const [dl] = await su.model('x_sale_delivery').browse(idOf(so!.x_delivery_id)).read(['x_state']);
    expect(dl?.x_state).toBe('done');
    const [inv] = await su.model('x_sale_invoice').browse(idOf(prep!.x_invoice_id)).read(['x_state', 'x_amount_total', 'x_move_id']);
    expect(inv?.x_state).toBe('posted');
    expect(inv?.x_amount_total).toBe(1575);
    expect(idOf(inv!.x_move_id)).toBeGreaterThan(0);

    expect(await onHand(pork)).toBeCloseTo(39.5, 6);

    const [report] = (await su.model('ir.actions.report').search([['model_name', '=', 'x_prep_order']], { limit: 1 })).ids;
    const [file] = await new ReportService(su).render(report!, [id], 'html');
    expect(file!.content).toContain('Delivery Bill');
    expect(file!.content).toContain('Pork Belly (stock)');
    expect(file!.content).toContain(String(prep!.x_promptpay_payload));
    expect(file!.content).toContain('blue cooler');
  });

  it('prints the arranged bill for every role that works with it, only after it is switched on', async () => {
    const su = handle.env({ uid: 1 });
    const driver = await makeUser('wd.driver.bill', 'th_wholesale_delivery.driver');
    const [prep] = await su.model('x_prep_order').searchRead([['x_name', '=', 'PREP-BILL-1']], ['id', 'x_billed_date', 'x_promptpay_qr_ref', 'x_promptpay_payload']);
    expect(prep!.x_billed_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const report = su.model('ir.actions.report').browse((await su.model('ir.actions.report').search([['model_name', '=', 'x_prep_order']])).ids[0]!);
    const [stored] = await report.read(['design', 'design_source']);
    expect(stored!.design).toBeNull();
    const design = (stored!.design_source as { default: Record<string, unknown> }).default;
    const before = await new ReportService(su).designSample(report.ids[0]!);
    expect(before.record!.id).toBe(prep!.id);
    expect(before.columns.map((column) => column.key)).toEqual(['item', 'qty', 'kg', 'price', 'sum', 'note']);
    expect(before.qr).toBeTruthy();

    await report.write({ design });
    try {
      const [file] = await new ReportService(driver).render(report.ids[0]!, [prep!.id as number], 'html');
      for (const part of ['ใบส่งของ', String(prep!.x_promptpay_qr_ref), 'ลูกค้า: Fresh Market Shop A', 'blue cooler', 'เครดิต', 'Pork Belly (stock)', '10.50', '1,575.00 บาท', 'ผู้รับของ', 'กรุณาตรวจสินค้า']) {
        expect(file!.content).toContain(part);
      }
      expect(file!.content).not.toContain('credit');
      const year = Number(String(prep!.x_billed_date).slice(0, 4)) + 543;
      expect(file!.content).toContain(String(year));
      // a bill from before the upgrade has no known bill date: print none rather than the order date
      await su.model('x_prep_order').browse(prep!.id as number).write({ x_billed_date: null });
      const [old] = await new ReportService(driver).render(report.ids[0]!, [prep!.id as number], 'html');
      expect(old!.content).not.toContain(String(year));
      await su.model('x_prep_order').browse(prep!.id as number).write({ x_billed_date: prep!.x_billed_date });
      // an upgrade refreshes the catalog and keeps the shop's own layout
      await packs.apply(handle, async () => handle.env({ uid: 1 }), await packs.load('th_wholesale_delivery'), { company: mainCompanyId });
      expect((await report.read(['design']))[0]!.design).toMatchObject({ size: 'A4' });
    } finally {
      await report.write({ design: null });
    }
  });

  it('prints the PromptPay QR only while the whole bill is unpaid', async () => {
    const su = handle.env({ uid: 1 });
    const acct = await makeUser('wd.acct.qr', 'th_wholesale_delivery.accounting');
    const driver = await makeUser('wd.driver.qr', 'th_wholesale_delivery.driver');
    const id = await readyOrder('PREP-QR', await makeStockedProduct('Pork QR (stock)', 50), 10);
    await press(acct, id, 'bill');
    const report = su.model('ir.actions.report').browse((await su.model('ir.actions.report').search([['model_name', '=', 'x_prep_order']])).ids[0]!);
    const design = ((await report.read(['design_source']))[0]!.design_source as { default: Record<string, unknown> }).default;
    const due = async () => (await handle.env({ uid: driver.uid, companyIds: [mainCompanyId] }).model('x_prep_order').browse(id).read(['x_amount_due', 'x_billed_amount', 'x_promptpay_payload']))[0]!;
    const payload = String((await due()).x_promptpay_payload);
    expect(payload).toMatch(/^000201/);
    const qrShown = async () => {
      const print = async () => (await new ReportService(handle.env({ uid: driver.uid, companyIds: [mainCompanyId] })).render(report.ids[0]!, [id], 'html'))[0]!;
      const plain = (await print()).content.includes(payload);
      await report.write({ design });
      try {
        const { content, css } = await print();
        expect(content.includes('rd-qr')).toBe(Boolean(css?.includes('--rd-qr:url(')));
        return [plain, content.includes('rd-qr')];
      } finally { await report.write({ design: null }); }
    };
    expect(await due()).toMatchObject({ x_amount_due: 1500, x_billed_amount: 1500 });
    expect(await qrShown()).toEqual([true, true]);

    const [invoice] = await su.model('x_prep_order').browse(id).read(['x_invoice_id']);
    const [inv] = await su.model('x_sale_invoice').browse(idOf(invoice!.x_invoice_id)).read(['x_move_id']);
    const [entry] = await su.model('x_move').browse(idOf(inv!.x_move_id)).read(['x_currency_id', 'x_company_currency_id', 'x_partner_id']);
    const accounts = Object.fromEntries((await su.model('x_account').searchRead([['x_company_id', '=', mainCompanyId]], ['x_code'])).map((a) => [a.x_code, a.id as number]));
    const [journal] = (await su.model('x_journal').search([['x_code', '=', 'MISC'], ['x_company_id', '=', mainCompanyId]])).ids;
    const receivable = async (move: number) => (await su.model('x_move_line').search([['x_move_id', '=', move], ['x_role', '=', 'receivable']])).ids[0]!;
    const pay = async (amount: number) => {
      const currency = { x_currency_id: idOf(entry!.x_currency_id), x_company_currency_id: idOf(entry!.x_company_currency_id), x_company_id: mainCompanyId };
      const [move] = (await su.model('x_move').create({
        x_move_type: 'entry', x_journal_id: journal, x_date: new Date().toISOString().slice(0, 10), ...currency,
        x_line_ids: [
          { op: 'create', values: { x_name: 'Cash', x_account_id: accounts['1110'], x_debit: amount, x_credit: 0, x_amount_currency: amount, ...currency } },
          { op: 'create', values: { x_name: 'Receivable', x_role: 'receivable', x_account_id: accounts['1120'], x_partner_id: idOf(entry!.x_partner_id), x_debit: 0, x_credit: amount, x_amount_currency: -amount, ...currency } },
        ],
      })).ids;
      await new ButtonService(su).execute('x_move', [move!], { action: 'th_accounting.move_post' });
      await new ButtonService(su).execute('x_move_line', [await receivable(idOf(inv!.x_move_id)), await receivable(move!)], { action: 'th_accounting.reconcile' });
    };
    await pay(500);
    expect((await due()).x_amount_due).toBe(1000);
    expect(await qrShown()).toEqual([false, false]);
    expect((await new ReportService(su).render(report.ids[0]!, [id], 'html'))[0]!.content).toContain('Outstanding (THB): 1000');
    await report.write({ design });
    try { expect((await new ReportService(su).render(report.ids[0]!, [id], 'html'))[0]!.content).toContain('ยอดค้างชำระ 1,000.00 บาท'); } finally { await report.write({ design: null }); }
    await pay(1000);
    expect((await due()).x_amount_due).toBe(0);
    expect(await qrShown()).toEqual([false, false]);
  });

  it('bills an order of 45 products at different prices within the default limits', async () => {
    const su = handle.env({ uid: 1 });
    const goods: number[] = [];
    for (let i = 0; i < 45; i++) goods.push(await makeStockedProduct(`Large ${i}`, 10));
    const [pf] = (await su.model('x_customer_profile').create({
      x_name: 'Large', x_partner_id: (await su.model('res.partner').create({ name: 'Large' })).ids[0], x_company_id: mainCompanyId, x_billing_method: 'cash',
    })).ids;
    const prepUser = await makeUser('wd.prep.large', 'th_wholesale_delivery.prep');
    const acct = await makeUser('wd.acct.large', 'th_wholesale_delivery.accounting');
    const [id] = (await su.model('x_prep_order').create({ x_name: 'PREP-LARGE', x_company_id: mainCompanyId, x_customer_profile_id: pf })).ids;
    await press(prepUser, id!, 'start_packing');
    await su.model('x_prep_order_line').create(goods.map((product, i) => ({
      x_prep_order_id: id!, x_product_id: product, x_qty_ordered: 1, x_pricing_mode: 'weight', x_price_unit: 70 + i, x_actual_weight_kg: 1.5,
    })));
    await press(prepUser, id!, 'ready');
    await press(acct, id!, 'bill');

    const total = goods.reduce((sum, _, i) => sum + 1.5 * (70 + i), 0);
    const [prep] = await su.model('x_prep_order').browse(id!).read(['x_state', 'x_billed_amount', 'x_amount_due', 'x_sale_order_id', 'x_invoice_id']);
    expect(prep).toMatchObject({ x_state: 'billed', x_billed_amount: total, x_amount_due: total });
    const soLines = await su.model('x_sale_order_line').searchRead([['x_order_id', '=', idOf(prep!.x_sale_order_id)]], ['x_product_id', 'x_price_unit', 'x_qty'], { order: 'id' });
    expect(soLines.map((l) => [idOf(l.x_product_id), l.x_price_unit, l.x_qty])).toEqual(goods.map((product, i) => [product, 70 + i, 1.5]));
    const invoiceLines = await su.model('x_sale_invoice_line').searchRead([['x_invoice_id', '=', idOf(prep!.x_invoice_id)]], ['x_order_line_id', 'x_product_id', 'x_price_unit'], { order: 'id' });
    expect(invoiceLines.map((l) => [idOf(l.x_order_line_id), idOf(l.x_product_id), l.x_price_unit])).toEqual(soLines.map((l) => [l.id, idOf(l.x_product_id), l.x_price_unit]));
    for (const product of [goods[0]!, goods[21]!, goods[44]!]) expect(await onHand(product)).toBeCloseTo(8.5, 6);
    const [delivery] = await su.model('x_sale_order').browse(idOf(prep!.x_sale_order_id)).read(['x_delivery_id']);
    const delivered = await su.model('x_sale_delivery_line').searchRead([['x_delivery_id', '=', idOf(delivery!.x_delivery_id)]], ['x_product_id', 'x_move_id'], { order: 'id' });
    expect(delivered).toHaveLength(45);
    const moves = await su.model('x_stock_move').searchRead([['id', 'in', delivered.map((l) => idOf(l.x_move_id))]], ['x_product_id', 'x_state']);
    const moveOf = new Map(moves.map((m) => [m.id, m]));
    for (const l of delivered) expect(moveOf.get(idOf(l.x_move_id))).toMatchObject({ x_product_id: l.x_product_id, x_state: 'done' });
  });

  it.runIf(process.env.SAMUD_TEST_REAL_PDF === '1')('makes a real multi-page PDF of the arranged bill', async () => {
    const su = handle.env({ uid: 1 });
    await su.model('res.company').browse(mainCompanyId).write({ name: 'ร้านไก่สดทดสอบ' });
    const pork = await makeStockedProduct('อกไก่ลอกหนัง (ทดสอบ)', 5000);
    const [id] = (await su.model('x_prep_order').create({ x_name: 'PREP-LONG', x_company_id: mainCompanyId, x_customer_profile_id: profileId })).ids;
    const prepUser = await makeUser('wd.prep.long', 'th_wholesale_delivery.prep');
    await press(prepUser, id!, 'start_packing');
    for (let i = 0; i < 45; i++) {
      await su.model('x_prep_order_line').create({ x_prep_order_id: id!, x_product_id: pork, x_qty_ordered: 2, x_pricing_mode: 'weight', x_price_unit: 80, x_actual_weight_kg: 1.5 + i / 10, x_spec: i % 3 ? '' : 'แพ็กถุงละ 2 กก.' });
    }
    await press(prepUser, id!, 'ready');
    const [billed] = (await su.model('x_prep_order').search([['x_name', '=', 'PREP-BILL-1']])).ids;
    const [report] = (await su.model('ir.actions.report').search([['model_name', '=', 'x_prep_order']])).ids;
    const service = new ReportService(su, new ReportPdfService());
    const { default: standard } = await service.designSample(report!, id);
    const small = { ...standard, size: 'A5', style: 'grid', color: '#18794e', page: 'R', logo: SAMPLE_LOGO };
    // The same bills in the detailed mode: every piece on its own millimetres, with a frame and larger letters.
    const free = (from: typeof standard, side: number) => {
      const heights = { ph: 0, head: 0, sum: 0 };
      const bands = Object.fromEntries(Object.entries(from.bands).map(([band, rows]) => [band, rows.flatMap((row) => {
        const high = row.some((b) => b.key === 'qr') ? 42 : 18;
        const y = heights[band as keyof typeof heights];
        heights[band as keyof typeof heights] += high;
        const w = Math.floor(side / row.length);
        return row.map((b, i) => [{ ...b, box: { x: i * w, y, w: w - 2, h: high - 1 }, ...(b.key === 'customer' ? { frame: true, scale: 120 } : {}) }]);
      })])) as typeof standard.bands;
      return { ...from, mode: 'free' as const, heights, bands, columns: from.columns.map((c, i) => ({ ...c, width: i ? 15 : 40 })) };
    };
    for (const [name, record, design, many] of [
      ['free-a4', id!, free(standard, 182), true], ['free-a5', id!, free(small, 128), true],
      ['free-qr-a4', billed!, free(standard, 182), false], ['free-qr-a5', billed!, free(small, 128), false],
      ['a4', id!, standard, true], ['a5', id!, small, true], ['qr-a4', billed!, standard, false], ['qr-a5', billed!, small, false]] as const) {
      const pdf = Buffer.from((await service.previewDesign(report!, record, design)).content, 'base64');
      expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
      const pages = pdf.toString('latin1').match(/\/Type\s*\/Page\b/g)!.length;
      if (many) expect(pages).toBeGreaterThan(1);
      else expect(pages).toBe(1);
      if (process.env.SAMUD_TEST_PDF_DIR) writeFileSync(join(process.env.SAMUD_TEST_PDF_DIR, `bill-${name}.pdf`), pdf);
    }
  });

  it('rolls the bill back when stock is short, leaving the order ready for billing', async () => {
    const su = handle.env({ uid: 1 });
    const acct = await makeUser('wd.acct.short', 'th_wholesale_delivery.accounting');
    const chicken = await makeStockedProduct('Chicken Thigh (stock)', 2);
    const id = await readyOrder('PREP-SHORT', chicken, 5);
    await expect(press(acct, id, 'bill')).rejects.toThrow(/stock|สต็อก|insufficient|negative/i);
    expect(await stateOf(id)).toBe('ready_for_billing');
    expect(await onHand(chicken)).toBe(2);
    expect(await su.model('x_sale_order').search([['x_name', '=', 'PREP-SHORT']])).toHaveProperty('ids', []);
  });

  const makeProfile = async (name: string, values: Record<string, unknown>) => {
    const su = handle.env({ uid: 1 });
    const [partner] = (await su.model('res.partner').create({ name })).ids;
    return (await su.model('x_customer_profile').create({ x_name: name, x_partner_id: partner, x_company_id: mainCompanyId, ...values })).ids[0]!;
  };

  it('blocks a bill over the credit limit until a manager approves an override', async () => {
    const su = handle.env({ uid: 1 });
    const acct = await makeUser('wd.acct.limit', 'th_wholesale_delivery.accounting');
    const mgr = await makeUser('wd.mgr.limit', 'th_wholesale_delivery.manager');
    const shop = await makeProfile('Limit Shop', { x_billing_method: 'credit', x_credit_limit: 1000 });
    const beef = await makeStockedProduct('Beef (limit)', 50);
    const id = await readyOrder('PREP-LIMIT', beef, 10.5, shop);

    await expect(press(acct, id, 'bill')).rejects.toThrow(/Credit limit 1000\.00 THB exceeded/);
    expect(await stateOf(id)).toBe('ready_for_billing');

    await expect(acct.model('x_credit_override').create({ x_name: 'trusted', x_prep_order_id: id })).rejects.toThrow();
    await mgr.model('x_credit_override').create({ x_name: 'Long-time customer, pays Friday', x_prep_order_id: id });
    await press(acct, id, 'bill');
    expect(await stateOf(id)).toBe('billed');

    const [pf] = await su.model('x_customer_profile').searchRead([['id', '=', shop]], ['x_outstanding_amount', 'x_credit_status']);
    expect(pf?.x_outstanding_amount).toBe(1575);
  });

  it('warns on a new order and blocks billing when a credit customer has an overdue invoice', async () => {
    const su = handle.env({ uid: 1 });
    const acct = await makeUser('wd.acct.overdue', 'th_wholesale_delivery.accounting');
    const shop = await makeProfile('Overdue Shop', { x_billing_method: 'credit', x_credit_limit: 0, x_credit_days: 30 });
    const fish = await makeStockedProduct('Fish (overdue)', 50);
    const first = await readyOrder('PREP-OD-1', fish, 2, shop);
    await press(acct, first, 'bill');

    // The first bill falls past its term.
    await su.model('x_customer_profile').browse([shop]).write({ x_credit_days: -1 });
    await new ButtonService(acct).execute('x_customer_profile', [shop], { action: 'th_wholesale_delivery.profile_credit_refresh' });
    const [pf] = await su.model('x_customer_profile').searchRead([['id', '=', shop]], ['x_overdue_amount', 'x_credit_status']);
    expect(pf?.x_overdue_amount).toBe(300);
    expect(pf?.x_credit_status).toBe('overdue');

    const second = await readyOrder('PREP-OD-2', fish, 1, shop);
    const [warn] = await su.model('x_prep_order').searchRead([['id', '=', second]], ['x_credit_warning']);
    expect(warn?.x_credit_warning).toMatch(/Overdue balance 300\.00 THB/);
    await expect(press(acct, second, 'bill')).rejects.toThrow(/Overdue balance 300\.00/);
  });

  it('does not apply the credit limit to transfer/cash customers', async () => {
    const acct = await makeUser('wd.acct.cash', 'th_wholesale_delivery.accounting');
    const shop = await makeProfile('Cash Shop', { x_billing_method: 'transfer', x_credit_limit: 10 });
    const veg = await makeStockedProduct('Veg (cash)', 50);
    const id = await readyOrder('PREP-CASH', veg, 3, shop);
    await press(acct, id, 'bill');
    expect(await stateOf(id)).toBe('billed');
  });

  const scan = async () => {
    const su = handle.env({ uid: 1 });
    const cron = await su.model('ir.cron').search([['key', '=', 'th_wholesale_delivery.cron_stock_alert_scan']]);
    expect(cron.ids).toHaveLength(1);
    const [result] = (await cron.call('run_now')) as Array<{ ok: boolean; error: string | null }>;
    expect(result?.error ?? null).toBeNull();
    expect(result?.ok).toBe(true);
  };
  const alertsOf = async (product: number, type: string) =>
    handle.env({ uid: 1 }).model('x_stock_alert').searchRead(
      [['x_product_id', '=', product], ['x_alert_type', '=', type]],
      ['x_state', 'x_qty_on_hand', 'x_min_qty', 'x_days_inactive'],
    );

  it('opens a low stock alert right after billing, without duplicates, and resolves it when restocked', async () => {
    const su = handle.env({ uid: 1 });
    const acct = await makeUser('wd.acct.low', 'th_wholesale_delivery.accounting');
    const duck = await makeStockedProduct('Duck (low)', 50);
    const [stock] = (await su.model('x_stock_location').search([['x_company_id', '=', mainCompanyId], ['x_usage', '=', 'internal']], { limit: 1 })).ids;
    await su.model('x_stock_reorder_rule').create({ x_product_id: duck, x_location_id: stock, x_company_id: mainCompanyId, x_min_qty: 45, x_max_qty: 100 });
    const shop = await makeProfile('Low Shop', { x_billing_method: 'transfer' });
    const id = await readyOrder('PREP-LOW', duck, 10.5, shop);
    await press(acct, id, 'bill');

    let alerts = await alertsOf(duck, 'low_stock');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ x_state: 'open', x_qty_on_hand: 39.5, x_min_qty: 45 });

    await scan();
    expect(await alertsOf(duck, 'low_stock')).toHaveLength(1);

    const more = await makeStockedProduct('Duck restock helper', 0);
    expect(more).toBeGreaterThan(0);
    const locs = await su.model('x_stock_location').searchRead([['x_company_id', '=', mainCompanyId]], ['id', 'x_usage']);
    const vendor = locs.find((l) => l.x_usage === 'supplier')!.id as number;
    const [picking] = (await su.model('x_stock_picking').create({ x_picking_type: 'incoming', x_location_id: vendor, x_location_dest_id: stock, x_company_id: mainCompanyId })).ids;
    await su.model('x_stock_move').create({ x_picking_id: picking, x_name: 'Restock', x_product_id: duck, x_qty: 20, x_price_unit: 80, x_location_id: vendor, x_location_dest_id: stock, x_company_id: mainCompanyId });
    await new ServerActionService(su).run('th_inventory.picking_validate', { model: 'x_stock_picking', ids: [picking!] });

    await scan();
    alerts = await alertsOf(duck, 'low_stock');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ x_state: 'resolved', x_qty_on_hand: 59.5 });
  });

  it('flags dead stock after the configured idle days and resolves it when the threshold changes', async () => {
    const su = handle.env({ uid: 1 });
    const salt = await makeStockedProduct('Salt (idle)', 30);
    const [cfg] = (await su.model('x_wholesale_config').search([['x_company_id', '=', mainCompanyId]], { limit: 1 })).ids;
    await su.model('x_wholesale_config').browse([cfg!]).write({ x_dead_stock_days: 0 });
    await scan();
    let alerts = await alertsOf(salt, 'dead_stock');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ x_state: 'open', x_qty_on_hand: 30, x_days_inactive: 0 });

    await su.model('x_wholesale_config').browse([cfg!]).write({ x_dead_stock_days: 30 });
    await scan();
    alerts = await alertsOf(salt, 'dead_stock');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.x_state).toBe('resolved');
  });

  it('shows work-queue counters per role and coloured buttons with confirmations', async () => {
    const prep = await makeUser('wd.prep.badge', 'th_wholesale_delivery.prep');
    const acct = await makeUser('wd.acct.badge', 'th_wholesale_delivery.accounting');
    const flat = (nodes: MenuNode[]): MenuNode[] => nodes.flatMap((n) => [n, ...flat(n.children)]);
    const badgeOf = async (env: Env, id: string) => flat(await getMenus(env)).find((m) => m.xmlId === `pack_th_wholesale_delivery.menu_${id}`);
    const before = (await badgeOf(prep, 'queue_to_pack'))?.badge ?? 0;
    const shop = await makeProfile('Badge Shop', { x_billing_method: 'transfer' });
    const [orderId] = (await handle.env({ uid: 1 }).model('x_prep_order').create({ x_name: 'PREP-BADGE', x_company_id: mainCompanyId, x_customer_profile_id: shop })).ids;
    expect((await badgeOf(prep, 'queue_to_pack'))?.badge).toBe(before + 1);
    // the accounting queue is not a prep menu, and prep's queue is not accounting's
    expect(await badgeOf(prep, 'queue_ready_to_bill')).toBeUndefined();
    expect(typeof (await badgeOf(acct, 'queue_ready_to_bill'))?.badge).toBe('number');
    expect(await badgeOf(acct, 'queue_to_pack')).toBeUndefined();

    const { buttons } = await uiButtons(prep, 'x_prep_order', [orderId!]);
    const byAction = Object.fromEntries(buttons.map((b) => [b.action, b]));
    expect(byAction['th_wholesale_delivery.prep_order_start_packing']).toMatchObject({ kind: 'primary', confirm: null });
    expect(byAction['th_wholesale_delivery.prep_order_cancel']).toMatchObject({ kind: 'danger' });
    expect(byAction['th_wholesale_delivery.prep_order_cancel']!.confirm).toMatch(/ยกเลิก.* \/ Cancel/);
    expect(byAction['th_wholesale_delivery.prep_order_bill']).toMatchObject({ kind: 'primary' });
  });

  it('lands each role on its own work queue and opens queues as a lifecycle board', async () => {
    const A = (m: string) => `pack_th_wholesale_delivery.action_${m}`;
    const home = async (code: string) => (await authMe(await makeUser(`wd.home.${code.split('.')[1]}`, code))).homeAction;
    expect(await home('th_wholesale_delivery.prep')).toBe(A('queue_to_pack'));
    expect(await home('th_wholesale_delivery.accounting')).toBe(A('queue_ready_to_bill'));
    expect(await home('th_wholesale_delivery.driver')).toBe(A('queue_to_deliver'));
    // a manager implies the prep team but lands on the manager's home
    expect(await home('th_wholesale_delivery.manager')).toBe(A('prep_orders'));
    expect(await home('th_wholesale_delivery.owner')).toBe(A('overview'));

    const queue = await getAction(handle.env({ uid: 1 }), A('queue_to_pack'));
    expect(queue.viewTypes?.[0]).toBe('kanban');
    expect(queue.stateField).toBe('x_state');
    for (const menu of ['queue_to_pack', 'queue_ready_to_bill', 'queue_to_deliver']) {
      expect((await getAction(handle.env({ uid: 1 }), A(menu))).context?.nx_work_queue, menu).toBe(true);
    }
    expect((await getAction(handle.env({ uid: 1 }), A('customer_profiles'))).stateField).toBeUndefined();
  });

  it('lists its prerequisites, install state and post-install checklist for the Marketplace', async () => {
    const listed = (await packs.list()).find((p) => p.name === 'th_wholesale_delivery')!;
    expect(listed.requires).toEqual(['th_accounting', 'th_product', 'th_inventory', 'th_sales']);
    expect(listed.checklist.length).toBeGreaterThanOrEqual(4);
    expect(listed.checklist.every((c) => c.to.startsWith('/') && c.title_th)).toBe(true);
    const installed = await packs.installedVersions(handle.env({ uid: 1 }), ['th_wholesale_delivery', 'th_pos']);
    expect(installed).toEqual({ th_wholesale_delivery: listed.version });
    // company language is the screen default (company partner lang)
    const su = handle.env({ uid: 1 });
    const [company] = await su.model('res.company').browse([mainCompanyId]).read(['partner_id']);
    const partnerId = Array.isArray(company!.partner_id) ? Number(company!.partner_id[0]) : Number(company!.partner_id);
    await (await su.model('res.lang').search([['code', '=', 'th_TH'], ['active', 'in', [true, false]]])).write({ active: true });
    await su.model('res.partner').browse([partnerId]).write({ lang: 'th_TH' });
    const me = await authMe(await makeUser('wd.lang', 'th_wholesale_delivery.prep'));
    expect(me.companyLang).toBe('th_TH');
    await su.model('res.partner').browse([partnerId]).write({ lang: 'en_US' });
  });

  it('separates order admin, stock keeper and read-only owner roles', async () => {
    const admin = await makeUser('wd.order.admin', 'th_wholesale_delivery.order_admin');
    const stock = await makeUser('wd.stock', 'th_wholesale_delivery.stock');
    const owner = await makeUser('wd.owner', 'th_wholesale_delivery.owner');
    const shop = await makeProfile('Roles Shop', { x_billing_method: 'transfer' });

    // Order admin keys orders and lines, but packing belongs to the prep team.
    const [orderId] = (await admin.model('x_prep_order').create({ x_name: 'PREP-ROLES', x_company_id: mainCompanyId, x_customer_profile_id: shop })).ids;
    await admin.model('x_prep_order_line').create({ x_prep_order_id: orderId!, x_product_id: productId, x_qty_ordered: 3 });
    await admin.model('x_customer_profile').browse([shop]).write({ x_drop_off_note: 'Back door' });
    await expect(press(admin, orderId!, 'start_packing')).rejects.toThrow();

    // Stock keeper handles alerts, cannot key orders.
    const [alertId] = (await stock.model('x_stock_alert').create({ x_name: 'Check', x_product_id: productId, x_alert_type: 'low_stock' })).ids;
    await stock.model('x_stock_alert').browse([alertId!]).write({ x_state: 'acknowledged' });
    await expect(stock.model('x_prep_order').create({ x_name: 'NOPE', x_customer_profile_id: shop })).rejects.toThrow();

    // Owner sees everything, changes nothing.
    expect((await owner.model('x_prep_order').searchRead([['id', '=', orderId!]], ['x_name']))[0]?.x_name).toBe('PREP-ROLES');
    expect((await owner.model('x_stock_alert').searchRead([['id', '=', alertId!]], ['x_state']))[0]?.x_state).toBe('acknowledged');
    await expect(owner.model('x_customer_profile').browse([shop]).write({ x_drop_off_note: 'x' })).rejects.toThrow();
    await expect(owner.model('x_prep_order').create({ x_name: 'NOPE2', x_customer_profile_id: shop })).rejects.toThrow();
  });

  it('gives the read-only owner invoices and a summary whose every number the role can read', async () => {
    const owner = await makeUser('wd.owner.sum', 'th_wholesale_delivery.owner');
    for (const model of ['x_sale_invoice', 'x_sale_invoice_line', 'x_sale_order', 'x_sale_order_line']) {
      await expect(owner.model(model).searchCount([])).resolves.toBeTypeOf('number');
      await expect(owner.model(model).create({})).rejects.toThrow();
    }
    const overview = await getAction(owner, 'pack_th_wholesale_delivery.action_overview');
    expect(overview.access).toEqual({ create: false, write: false, unlink: false });
    const cards = overview.context?.nx_cards as Array<{ label: string; model: string; domain?: never[]; sum?: string; period?: { field: string }; action: string }>;
    expect(cards.length).toBeGreaterThanOrEqual(6);
    for (const card of cards) {
      const domain = [...(card.domain ?? []), ...(card.period ? [[card.period.field, '>=', '2020-01-01']] : [])] as never[];
      if (card.sum) await owner.model(card.model).readGroup(domain, [], [{ field: card.sum, op: 'sum' }]);
      else await owner.model(card.model).searchCount(domain);
      expect((await getAction(owner, card.action)).model).toBe(card.model);
    }
    // the menus are the owner's alone
    const driver = await makeUser('wd.driver.sum', 'th_wholesale_delivery.driver');
    const names = (menus: Awaited<ReturnType<typeof getMenus>>): string[] => menus.flatMap((m) => [m.name, ...names(m.children)]);
    expect(names(await getMenus(owner))).toEqual(expect.arrayContaining(['Overview', 'Invoices']));
    expect(names(await getMenus(driver))).not.toContain('Overview');
    expect(names(await getMenus(driver))).not.toContain('Invoices');
    await expect(driver.model('x_sale_invoice').searchCount([])).rejects.toThrow();
  });

  it('adds up the sales of a period for the owner and accounting: payments, credit notes, other companies and salespeople', async () => {
    const su = handle.env({ uid: 1 });
    interface Column { key: string; kind: string; field?: string; domain?: never[]; minus?: [string, string] }
    interface Tab { label: string; model: string; domain: never[]; date: string; by: string; comodel?: string; columns: Column[]; currency?: { model: string; field: string; date: string; domain: never[] } }
    const owner = await makeUser('wd.owner.sales', 'th_wholesale_delivery.owner');
    const acct = await makeUser('wd.acct.sales', 'th_wholesale_delivery.accounting');
    const manager = await makeUser('wd.manager.sales', 'th_wholesale_delivery.manager');
    const xmlId = 'pack_th_wholesale_delivery.action_sales_summary';
    const tabs = (await getAction(owner, xmlId)).context!.nx_tabs as Tab[];
    expect(tabs.map((tab) => tab.label)).toEqual(['By Day', 'By Customer', 'By Product']);

    // the same reads as the page, for one row
    const today = (await su.model('x_prep_order').searchRead([['x_name', '=', 'PREP-BILL-1']], ['x_billed_date']))[0]!.x_billed_date as string;
    const rowOf = async (env: Env, tab: Tab, key: unknown) => {
      const values: Record<string, number> = {};
      for (const { key: name, kind, field, domain, minus } of tab.columns) {
        if (minus) continue;
        const groups = await env.model(tab.model).readGroup(
          [...tab.domain, [tab.date, '>=', today], [tab.date, '<=', today], ...(domain ?? [])] as never[], [tab.by], field ? [{ field, op: kind === 'count' ? 'count_distinct' : 'sum' }] : [],
        );
        const group = groups.find((g) => g[tab.by] === key);
        values[name] = Math.round(Number((field ? group?.[`${field}_${kind === 'count' ? 'count_distinct' : 'sum'}`] : group?.__count) ?? 0) * 100) / 100;
      }
      for (const { key: name, minus } of tab.columns) if (minus) values[name] = Math.round((values[minus[0]]! - values[minus[1]]!) * 100) / 100;
      return values;
    };
    const [day, customer, item] = tabs as [Tab, Tab, Tab];
    const before = await rowOf(owner, day, today);

    const goods = await makeStockedProduct('Summary goods', 50);
    const shop = await makeProfile('Summary Shop', { x_billing_method: 'transfer' });
    const partner = idOf((await su.model('x_customer_profile').browse([shop]).read(['x_partner_id']))[0]!.x_partner_id);
    const moves: number[] = [];
    // each bill by a different accounting user: a salesperson sees only the own bills, the summary must show all
    for (const [i, weight] of [10, 4].entries()) {
      const id = await readyOrder(`PREP-SUM-${i}`, goods, weight, shop);
      await press(await makeUser(`wd.acct.sales${i}`, 'th_wholesale_delivery.accounting'), id, 'bill');
      const [prep] = await su.model('x_prep_order').browse(id).read(['x_invoice_id']);
      moves.push(idOf((await su.model('x_sale_invoice').browse(idOf(prep!.x_invoice_id)).read(['x_move_id']))[0]!.x_move_id));
    }
    for (const env of [owner, acct, manager]) {
      expect(await rowOf(env, customer, partner)).toEqual({ bills: 2, sales: 2100, outstanding: 2100, settled: 0 });
      expect(await rowOf(env, item, goods)).toEqual({ qty: 14, amount: 2100 });
      expect((await env.model('x_product').browse([goods]).read(['display_name']))[0]!.display_name).toContain('Summary goods');
      expect((await env.model('res.partner').browse([partner]).read(['display_name']))[0]!.display_name).toBeTruthy();
      const { model, field, date, domain } = item.currency!;
      expect(await env.model(model).readGroup([...domain, [date, '>=', today]] as never[], [field], [])).toHaveLength(1);
    }

    // 500 paid on the first bill, and a credit note of 100 for it
    const [first] = await su.model('x_move').browse(moves[0]!).read(['x_currency_id', 'x_company_currency_id', 'x_journal_id']);
    const currency = { x_currency_id: idOf(first!.x_currency_id), x_company_currency_id: idOf(first!.x_company_currency_id), x_company_id: mainCompanyId };
    const lines = await su.model('x_move_line').searchRead([['x_move_id', '=', moves[0]!]], ['x_role', 'x_account_id', 'x_partner_id']);
    const receivable = idOf(lines.find((l) => l.x_role === 'receivable')!.x_account_id);
    const income = idOf(lines.find((l) => l.x_role === 'base')!.x_account_id);
    const cash = (await su.model('x_account').search([['x_code', '=', '1110'], ['x_company_id', '=', mainCompanyId]])).ids[0]!;
    const misc = (await su.model('x_journal').search([['x_code', '=', 'MISC'], ['x_company_id', '=', mainCompanyId]])).ids[0]!;
    const post = async (type: string, journal: number, amount: number, debit: { account: number; role?: string }, extra = {}) => {
      const [move] = (await su.model('x_move').create({
        x_move_type: type, x_journal_id: journal, x_date: today, x_partner_id: partner, ...currency, ...extra,
        x_line_ids: [
          { op: 'create', values: { x_name: 'Debit', ...(debit.role ? { x_role: debit.role } : {}), x_account_id: debit.account, x_debit: amount, x_credit: 0, x_amount_currency: amount, ...currency } },
          { op: 'create', values: { x_name: 'Receivable', x_role: 'receivable', x_account_id: receivable, x_partner_id: partner, x_debit: 0, x_credit: amount, x_amount_currency: -amount, ...currency } },
        ],
      })).ids;
      await new ButtonService(su).execute('x_move', [move!], { action: 'th_accounting.move_post' });
      return move!;
    };
    const receivableLine = async (move: number) => (await su.model('x_move_line').search([['x_move_id', '=', move], ['x_role', '=', 'receivable']])).ids[0]!;
    const paid = await post('entry', misc, 500, { account: cash });
    await new ButtonService(su).execute('x_move_line', [await receivableLine(moves[0]!), await receivableLine(paid)], { action: 'th_accounting.reconcile' });
    await post('out_refund', idOf(first!.x_journal_id), 100, { account: income, role: 'base' }, { x_origin_move_id: moves[0]!, x_cn_reason: 'price_goods' });
    for (const env of [owner, acct, manager]) {
      expect(await rowOf(env, customer, partner)).toEqual({ bills: 2, sales: 2000, outstanding: 1500, settled: 500 });
      const after = await rowOf(env, day, today);
      expect({ bills: after.bills! - before.bills!, sales: Math.round((after.sales! - before.sales!) * 100) / 100 }).toEqual({ bills: 2, sales: 2000 });
    }

    // another company's user sees none of it, and accounting still changes only the own bills
    const [other] = (await su.model('res.company').create({ name: 'Summary Other Co' })).ids;
    const outsider = await makeUser('wd.owner.other', 'th_wholesale_delivery.owner');
    await su.model('res.users').browse([outsider.uid]).write({ company_id: other, company_ids: [{ op: 'set', ids: [other!] }] });
    const elsewhere = handle.env({ uid: outsider.uid, companyIds: [other!] });
    expect(await rowOf(elsewhere, customer, partner)).toEqual({ bills: 0, sales: 0, outstanding: 0, settled: 0 });
    expect(await rowOf(elsewhere, item, goods)).toEqual({ qty: 0, amount: 0 });
    const [foreign] = await su.model('x_sale_invoice').search([['x_move_id', '=', moves[0]!]]).then((r) => r.ids);
    await expect(acct.model('x_sale_invoice').browse([foreign!]).write({ x_name: 'x' })).rejects.toThrow();

    const names = (menus: Awaited<ReturnType<typeof getMenus>>): string[] => menus.flatMap((m) => [m.name, ...names(m.children)]);
    for (const env of [owner, acct, manager]) expect(names(await getMenus(env))).toContain('Sales Summary');
    for (const role of ['driver', 'prep', 'stock', 'order_admin']) {
      const env = await makeUser(`wd.${role}.nosales`, `th_wholesale_delivery.${role}`);
      expect(names(await getMenus(env)), role).not.toContain('Sales Summary');
    }
  });

  it('opens posted invoices for the owner with every field of the list and form, also when the owner has a second role', async () => {
    const su = handle.env({ uid: 1 });
    const acct = await makeUser('wd.acct.owner', 'th_wholesale_delivery.accounting');
    const goods = await makeStockedProduct('Owner goods', 50);
    const orderId = await readyOrder('PREP-OWNER', goods, 2, await makeProfile('Owner Shop', { x_billing_method: 'transfer' }));
    await press(acct, orderId, 'bill');
    const [order] = await su.model('x_prep_order').browse([orderId]).read(['x_invoice_id']);
    const invoice = idOf(order!.x_invoice_id);

    const owner = await makeUser('wd.owner.inv', 'th_wholesale_delivery.owner');
    const both = await makeUser('wd.owner.prep', 'th_wholesale_delivery.owner');
    const groupId = async (code: string) => (await su.model('res.groups').search([['code', '=', code]], { limit: 1 })).ids[0]!;
    await su.model('res.users').browse([both.uid]).write({
      group_ids: [{ op: 'set', ids: [await groupId('th_wholesale_delivery.owner'), await groupId('th_wholesale_delivery.prep')] }],
    });
    const twoRoles = handle.env({ uid: both.uid, companyIds: [mainCompanyId] });
    type Node = { tag: string; attrs?: Record<string, unknown>; children?: unknown[] };
    const fieldsOf = (node: Node): string[] => [
      ...(node.tag === 'field' ? [String(node.attrs?.name)] : []), ...(node.children ?? []).flatMap((c) => fieldsOf(c as Node)),
    ];
    for (const env of [owner, twoRoles]) {
      for (const type of ['list', 'form'] as const) {
        const { arch } = await getView(env, 'x_sale_invoice', type);
        const [row] = await env.model('x_sale_invoice').searchRead([['id', '=', invoice]], [...new Set(fieldsOf(arch as Node))]);
        expect(row, type).toBeTruthy();
      }
      const [row] = await env.model('x_sale_invoice').searchRead([['id', '=', invoice]], ['x_payment_status', 'x_order_id']);
      expect(row?.x_payment_status).toBeTruthy();
      expect(await env.model('x_sale_order').searchCount([['id', '=', idOf(row!.x_order_id)]])).toBe(1);
      await expect(env.model('x_move').create({})).rejects.toThrow();
    }
    // reading everything does not let the second role change other people's orders
    const [invRow] = await su.model('x_sale_invoice').browse([invoice]).read(['x_order_id']);
    await expect(twoRoles.model('x_sale_order').browse([idOf(invRow!.x_order_id)]).write({ x_note: 'x' })).rejects.toThrow();
    // the right to read entries brings no accounting menu
    const roots = (await getMenus(owner)).map((m) => m.xmlId);
    expect(roots.filter((x) => /accounting/.test(x))).toEqual([]);
  });

  it('shows the driver where to deliver and the prep team what to pack on their cards', async () => {
    const names = (node: { attrs?: Record<string, unknown>; children?: unknown[] }): string[] =>
      [...(typeof node.attrs?.name === 'string' ? [node.attrs.name] : []), ...(node.children ?? []).flatMap((c) => names(c as typeof node))];
    const driver = await makeUser('wd.driver.card', 'th_wholesale_delivery.driver');
    const prep = await makeUser('wd.prep.card', 'th_wholesale_delivery.prep');
    const driverCard = names((await getView(driver, 'x_prep_order', 'kanban')).arch);
    const prepCard = names((await getView(prep, 'x_prep_order', 'kanban')).arch);
    expect(driverCard).toEqual(expect.arrayContaining(['x_customer_profile_id', 'x_line_ids', 'x_contact_phone', 'x_location_url', 'x_drop_off_note']));
    expect(driverCard).not.toContain('x_amount_total');
    expect(prepCard).toEqual(expect.arrayContaining(['x_line_ids', 'x_spec_snapshot']));
    expect(prepCard).not.toContain('x_contact_phone');

    const shop = await makeProfile('Card Shop', { x_billing_method: 'transfer', x_contact_phone: '081-000-0000', x_drop_off_note: 'Side gate' });
    const [id] = (await handle.env({ uid: 1 }).model('x_prep_order').create({ x_name: 'PREP-CARD', x_company_id: mainCompanyId, x_customer_profile_id: shop })).ids;
    const [card] = await driver.model('x_prep_order').browse([id!]).read(['x_contact_phone', 'x_drop_off_note', 'x_location_url']);
    expect(card).toMatchObject({ x_contact_phone: '081-000-0000', x_drop_off_note: 'Side gate' });
    await expect(driver.model('x_prep_order').searchRead([['id', '=', id!]], ['x_name'], { order: 'x_delivery_sequence, id' })).resolves.toHaveLength(1);
  });

  it('copies customer spec and agreed price onto prep lines and totals by actual weight', async () => {
    const env = handle.env({ uid: 1 });
    const unitProduct = await env.model('x_product').create({
      x_name: 'Egg Tray 30',
      x_company_id: mainCompanyId,
    });
    const unitProductId = unitProduct.ids[0]!;
    await env.model('x_customer_spec_line').create({
      x_profile_id: profileId,
      x_product_id: productId,
      x_spec: 'Slice 1cm, no skin',
      x_pricing_mode: 'weight',
      x_price_unit: 150,
    });
    await env.model('x_customer_spec_line').create({
      x_profile_id: profileId,
      x_product_id: unitProductId,
      x_spec: 'Size L only',
      x_pricing_mode: 'unit',
      x_price_unit: 120,
    });

    const order = await env.model('x_prep_order').create({
      x_name: 'PREP-LINES',
      x_company_id: mainCompanyId,
      x_customer_profile_id: profileId,
    });
    const orderId = order.ids[0]!;
    const meat = await env.model('x_prep_order_line').create({
      x_prep_order_id: orderId,
      x_product_id: productId,
      x_qty_ordered: 10,
    });
    const eggs = await env.model('x_prep_order_line').create({
      x_prep_order_id: orderId,
      x_product_id: unitProductId,
      x_qty_ordered: 2,
    });

    const [meatRow] = await env
      .model('x_prep_order_line')
      .searchRead([['id', '=', meat.ids[0]!]], ['x_spec', 'x_price_unit', 'x_pricing_mode']);
    expect(meatRow?.x_spec).toBe('Slice 1cm, no skin');
    expect(meatRow?.x_price_unit).toBe(150);
    expect(meatRow?.x_pricing_mode).toBe('weight');

    // Prep team records actual weight; weighted line bills by weight, unit line by quantity.
    await env.model('x_prep_order_line').browse([meat.ids[0]!]).write({ x_actual_weight_kg: 10.4 });
    await env.model('x_prep_order_line').browse([eggs.ids[0]!]).write({ x_actual_weight_kg: 3.6 });

    const [eggRow] = await env
      .model('x_prep_order_line')
      .searchRead([['id', '=', eggs.ids[0]!]], ['x_spec', 'x_pricing_mode', 'x_subtotal']);
    expect(eggRow?.x_spec).toBe('Size L only');
    expect(eggRow?.x_pricing_mode).toBe('unit');
    expect(eggRow?.x_subtotal).toBe(240);

    const [orderRow] = await env
      .model('x_prep_order')
      .searchRead([['id', '=', orderId]], ['x_amount_total', 'x_total_weight_kg']);
    expect(orderRow?.x_amount_total).toBe(1800);
    expect(orderRow?.x_total_weight_kg).toBe(14);
  });

  it('keeps a spec typed by the user and does not overwrite it', async () => {
    const env = handle.env({ uid: 1 });
    const order = await env.model('x_prep_order').create({
      x_name: 'PREP-OVERRIDE',
      x_company_id: mainCompanyId,
      x_customer_profile_id: profileId,
    });
    const line = await env.model('x_prep_order_line').create({
      x_prep_order_id: order.ids[0]!,
      x_product_id: productId,
      x_spec: 'Today only: whole piece',
      x_price_unit: 140,
    });
    const [row] = await env
      .model('x_prep_order_line')
      .searchRead([['id', '=', line.ids[0]!]], ['x_spec', 'x_price_unit']);
    expect(row?.x_spec).toBe('Today only: whole piece');
    expect(row?.x_price_unit).toBe(140);
  });

  it('blocks creating a prep order when customer is credit-blocked', async () => {
    const env = handle.env({ uid: 1 });
    await env.model('x_customer_profile').browse([profileId]).write({
      x_overdue_amount: 65000,
      x_credit_blocked: true,
    });

    await expect(
      env
        .model('x_prep_order')
        .create({
          x_name: 'PREP-BLOCKED',
          x_company_id: mainCompanyId,
          x_customer_profile_id: profileId,
          x_order_source: 'line_group',
        })
        .then((rs) => rs.ids),
    ).rejects.toThrow(/credit-blocked/i);

    await env.model('x_customer_profile').browse([profileId]).write({
      x_overdue_amount: 0,
      x_credit_blocked: false,
    });
  });

  it('creates low_stock and dead_stock alerts', async () => {
    const env = handle.env({ uid: 1 });
    const low = await env.model('x_stock_alert').create({
      x_name: 'Low Stock: Pork Shoulder',
      x_company_id: mainCompanyId,
      x_product_id: productId,
      x_alert_type: 'low_stock',
      x_qty_on_hand: 3,
      x_min_qty: 10,
      x_state: 'open',
    });
    const dead = await env.model('x_stock_alert').create({
      x_name: 'Dead Stock: Pork Shoulder',
      x_company_id: mainCompanyId,
      x_product_id: productId,
      x_alert_type: 'dead_stock',
      x_qty_on_hand: 15,
      x_days_inactive: 45,
      x_state: 'open',
    });

    expect(low.ids.length).toBe(1);
    expect(dead.ids.length).toBe(1);
  });
});
