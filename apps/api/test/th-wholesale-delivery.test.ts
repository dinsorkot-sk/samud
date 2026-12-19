import 'reflect-metadata';
import type { TenantHandle } from '@nexa/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineService } from '../src/engine/engine.service';
import { PacksService } from '../src/engine/packs.service';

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
    vi.stubEnv('NEXA_DB', 'pglite');
    vi.stubEnv('NEXA_DATA_DIR', ':memory:');
    vi.stubEnv('NEXA_TENANTS', TENANT);
    vi.stubEnv('NEXA_MODULES', 'base');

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

  it('runs a prep order through packing, ready_for_billing, and billed with weight/photo/QR ref', async () => {
    const env = handle.env({ uid: 1 });
    const rs = await env.model('x_prep_order').create({
      x_name: 'PREP-0001',
      x_company_id: mainCompanyId,
      x_customer_profile_id: profileId,
      x_order_source: 'line_oa',
      x_state: 'pending',
      x_spec_snapshot: 'Trim fat < 1cm, vacuum pack 2kg',
      x_items_note: 'Pork shoulder 10kg',
      x_delivery_sequence: 1,
    });
    const prepId = rs.ids[0]!;
    expect(prepId).toBeGreaterThan(0);

    await env.model('x_prep_order').browse([prepId]).write({
      x_state: 'packing',
      x_actual_weight_kg: 10.25,
      x_photo_url: 'https://example.com/prep/prep-0001.jpg',
    });

    await env.model('x_prep_order').browse([prepId]).write({
      x_state: 'ready_for_billing',
      x_billed_amount: 1537.5,
      x_promptpay_qr_ref: 'PP-PREP-0001-153750',
    });

    await env.model('x_prep_order').browse([prepId]).write({
      x_state: 'billed',
    });

    const [row] = await env.model('x_prep_order').searchRead(
      [['id', '=', prepId]],
      [
        'x_state',
        'x_actual_weight_kg',
        'x_photo_url',
        'x_billed_amount',
        'x_promptpay_qr_ref',
      ],
    );
    expect(row?.x_state).toBe('billed');
    expect(row?.x_actual_weight_kg).toBe(10.25);
    expect(row?.x_photo_url).toBe('https://example.com/prep/prep-0001.jpg');
    expect(row?.x_billed_amount).toBe(1537.5);
    expect(row?.x_promptpay_qr_ref).toBe('PP-PREP-0001-153750');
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
