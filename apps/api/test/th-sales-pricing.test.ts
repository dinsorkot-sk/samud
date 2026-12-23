import 'reflect-metadata';
import { ServerActionService, type TenantHandle } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineService } from '../src/engine/engine.service';
import { PacksService } from '../src/engine/packs.service';

const tenant = `th_sales_pricing_${process.pid}`;
let engine: EngineService;
let handle: TenantHandle;
let companyA: number;
let companyB: number;
let partner: number;
let defaultUser: number;

const root = (companyIds?: number[]) => handle.env({ uid: 1, ...(companyIds ? { companyIds } : {}) });
const round2 = (n: number) => Math.round(n * 100) / 100;

async function orderWithLine(values: Record<string, unknown>, company = companyA, uid = 1) {
  const env = handle.env({ uid, companyIds: [companyA, companyB] });
  const order = await env.model('x_sale_order').create({
    x_partner_id: partner,
    x_user_id: defaultUser,
    x_company_id: company,
    x_line_ids: [{ op: 'create', values: { x_name: '', x_company_id: company, ...values } }],
  });
  const [line] = await env.model('x_sale_order_line').searchRead([['x_order_id', '=', order.ids[0]]], [
    'id', 'x_name', 'x_product_id', 'x_uom_id', 'x_tax_id', 'x_tax_rate', 'x_tax_price_include',
    'x_price_unit', 'x_discount', 'x_price_subtotal', 'x_price_tax', 'x_price_total',
  ]);
  return { env, order, line: line! };
}

async function product(env: ReturnType<typeof root>, args: {
  name: string; company: number; price: number; uom: number; tax?: number | null;
}) {
  return env.model('x_product').create({
    x_name: args.name, x_list_price: args.price, x_uom_id: args.uom, x_tax_id: args.tax ?? null,
    x_company_id: args.company,
  });
}

type ArchNode = { tag?: string; attrs?: { name?: string }; children?: ArchNode[] };

/** Field names of the x_sale_invoice list and form views, in document order. */
async function invoiceViewFields(driver: TenantHandle['driver']) {
  const rows = await driver.query<{ type: string; arch: unknown }>({
    text: "SELECT type, arch FROM nx_view WHERE module = 'pack_th_sales' AND model = 'x_sale_invoice' AND type IN ('list', 'form')",
    params: [],
  });
  const fieldNames = (node: ArchNode): string[] => [
    ...(node.tag === 'field' && node.attrs?.name ? [node.attrs.name] : []),
    ...(node.children ?? []).flatMap(fieldNames),
  ];
  const arch = (type: string) => {
    const row = rows.find((r) => r.type === type);
    if (!row) throw new Error(`No ${type} view for x_sale_invoice`);
    return fieldNames((typeof row.arch === 'string' ? JSON.parse(row.arch) : row.arch) as ArchNode);
  };
  return { list: arch('list'), form: arch('form') };
}

type SeedLine = { productId: number; uomId?: number; qty?: number; price?: number; discount?: number };

/**
 * Inserts order lines straight into the table, in the state th_sales.line_sync leaves them (synced, flags and
 * snapshot filled, price from the product, totals computed; the product tax, not price-included). Creating a line
 * through the engine costs about 45 ms, so fixtures of hundreds of lines use this instead. A typed price or discount
 * marks the line manual. The parity test in 'bulk repricing (#80)' keeps this in step with the real thing.
 * Seeded rows have empty create_uid, write_uid and dates, and the stored totals of the order stay 0 until its first
 * write recomputes them, so a test reads order totals only after a write.
 * Every seeded line has a product, so x_product_tax_auto is true, also when the product has no tax (as line_sync does).
 */
async function seedLines(driver: TenantHandle['driver'], orderId: number, company: number, lines: SeedLine[]) {
  await driver.query({
    text: `INSERT INTO x_sale_order_line (
        x_order_id, x_company_id, x_product_id, x_uom_id, x_qty, x_name, x_price_unit, x_discount, x_tax_id, x_tax_rate,
        x_tax_price_include, x_price_manual, x_discount_manual, x_product_tax_auto, x_tax_manual, x_synced, x_synced_product_id,
        x_synced_tax_id, x_synced_price, x_synced_discount, x_price_subtotal, x_price_tax, x_price_total, x_qty_delivered,
        x_company_key, x_order_company_key, x_pricelist_company_key, x_product_company_key, x_tax_company_key,
        x_uom_company_key, x_product_uom_category_key, x_line_uom_category_key)
      SELECT $1::int, $2::int, p.id, u.id, r.qty, p.x_name, c.price, c.disc, p.x_tax_id, COALESCE(t.x_amount, 0),
        false, r.price IS NOT NULL, r.disc IS NOT NULL, true, false, true, p.id,
        COALESCE(p.x_tax_id, 0), c.price, c.disc, s.sub, x.tax, (s.sub + x.tax)::float8::numeric, 0,
        $2::int, $2::int, (SELECT pl.x_company_id FROM x_sale_order o JOIN x_pricelist pl ON pl.id = o.x_pricelist_id WHERE o.id = $1::int),
        p.x_company_id, t.x_company_id, u.x_company_id, bu.x_category, u.x_category
      FROM unnest($3::int[], $4::int[], $5::numeric[], $6::numeric[], $7::numeric[]) WITH ORDINALITY AS r(pid, uom, qty, price, disc, ord)
      JOIN x_product p ON p.id = r.pid
      JOIN x_uom bu ON bu.id = p.x_uom_id
      JOIN x_uom u ON u.id = COALESCE(r.uom, p.x_uom_id)
      LEFT JOIN x_tax t ON t.id = p.x_tax_id
      CROSS JOIN LATERAL (SELECT COALESCE(r.price, round(p.x_effective_price * u.x_factor / bu.x_factor, 2)::float8::numeric) AS price, COALESCE(r.disc, 0) AS disc) c
      CROSS JOIN LATERAL (SELECT round(r.qty * c.price * (1 - c.disc / 100), 2)::float8::numeric AS sub) s
      CROSS JOIN LATERAL (SELECT round(s.sub * COALESCE(t.x_amount, 0) / 100, 2)::float8::numeric AS tax) x
      ORDER BY r.ord`,
    params: [
      orderId, company,
      lines.map((l) => l.productId), lines.map((l) => l.uomId ?? null), lines.map((l) => l.qty ?? 1),
      lines.map((l) => l.price ?? null), lines.map((l) => l.discount ?? null),
    ],
  });
}

describe('Thailand sales pack pricing', { timeout: 60_000 }, () => {
  let unitA: number;
  let dozenA: number;
  let kgA: number;
  let vat7A: number;
  let vat7B: number;

  beforeAll(async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('SAMUD_DB', 'pglite');
    vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
    vi.stubEnv('SAMUD_TENANTS', tenant);
    vi.stubEnv('SAMUD_MODULES', 'base');
    engine = new EngineService();
    handle = await engine.tenant(tenant);
    const base = root();
    [companyA] = (await base.model('res.company').search([], { limit: 1, order: 'id' })).ids;
    [companyB] = (await base.model('res.company').create({ name: 'Pricing company B' })).ids;
    const packs = new PacksService();
    const productPack = await packs.load('th_product');
    const accountingPack = await packs.load('th_accounting');
    const inventoryPack = await packs.load('th_inventory');
    const pack = await packs.load('th_sales');
    const fresh = async () => root([companyA!, companyB!]);
    for (const company of [companyA!, companyB!]) {
      await packs.apply(handle, fresh, accountingPack, { company });
      await packs.apply(handle, fresh, productPack, { company });
      await packs.apply(handle, fresh, inventoryPack, { company });
    }
    await packs.apply(handle, fresh, pack, { company: companyA! });
    await packs.apply(handle, fresh, pack, { company: companyB! });
    [partner] = (await base.model('res.partner').create({ name: 'Pricing buyer' })).ids;
    [defaultUser] = (await base.model('res.users').search([], { limit: 1 })).ids;
    const uoms = await base.model('x_uom').searchRead([['x_company_id', '=', companyA]], ['id', 'x_name']);
    unitA = uoms.find((u) => u.x_name === 'Units')!.id as number;
    dozenA = uoms.find((u) => u.x_name === 'Dozen')!.id as number;
    kgA = uoms.find((u) => u.x_name === 'kg')!.id as number;
    [vat7A] = (await base.model('x_tax').search([['x_company_id', '=', companyA], ['x_amount', '=', 7]])).ids;
    [vat7B] = (await base.model('x_tax').search([['x_company_id', '=', companyB], ['x_amount', '=', 7]])).ids;
  }, 360_000);

  afterAll(async () => {
    await engine?.onApplicationShutdown();
    vi.unstubAllEnvs();
  });

  it('applies VIP rule/minimum quantity, pricelist default discount, and keeps an explicit manual price', async () => {
    const env = root();
    const [productId] = (await product(env, { name: 'VIP Widget', company: companyA, price: 100, uom: unitA, tax: vat7A })).ids;
    const [vip] = (await env.model('x_pricelist').create({
      x_name: 'VIP rules', x_discount_percent: 10, x_company_id: companyA,
    })).ids;
    await env.model('x_pricelist_item').create({
      x_pricelist_id: vip, x_product_id: productId, x_min_qty: 3,
      x_compute_price: 'fixed', x_fixed_price: 90, x_company_id: companyA,
    });
    const discountedOrder = await env.model('x_sale_order').create({
      x_partner_id: partner, x_user_id: defaultUser, x_company_id: companyA, x_pricelist_id: vip,
      x_line_ids: [{ op: 'create', values: { x_name: '', x_product_id: productId, x_uom_id: unitA, x_qty: 2, x_company_id: companyA } }],
    });
    const [defaultLine] = await env.model('x_sale_order_line').searchRead([['x_order_id', '=', discountedOrder.ids[0]]], ['x_price_unit', 'x_discount']);
    expect(defaultLine).toMatchObject({ x_price_unit: 100, x_discount: 10 });

    const [fixedOrderId] = (await env.model('x_sale_order').create({
      x_partner_id: partner, x_user_id: defaultUser, x_company_id: companyA, x_pricelist_id: vip,
      x_line_ids: [{ op: 'create', values: { x_name: '', x_product_id: productId, x_uom_id: unitA, x_qty: 3, x_company_id: companyA } }],
    })).ids;
    const [fixedLine] = await env.model('x_sale_order_line').searchRead([['x_order_id', '=', fixedOrderId]], ['x_price_unit', 'x_discount', 'x_name', 'x_tax_rate', 'x_tax_id', 'x_uom_id']);
    expect(fixedLine).toMatchObject({ x_price_unit: 90, x_discount: 0, x_name: 'VIP Widget', x_tax_rate: 7, x_tax_id: vat7A, x_uom_id: unitA });

    const [percentList] = (await env.model('x_pricelist').create({
      x_name: 'Percentage rules', x_discount_percent: 5, x_company_id: companyA,
    })).ids;
    await env.model('x_pricelist_item').create({
      x_pricelist_id: percentList, x_product_id: productId, x_min_qty: 1,
      x_compute_price: 'percentage', x_percent_discount: 20, x_company_id: companyA,
    });
    const [percentOrderId] = (await env.model('x_sale_order').create({
      x_partner_id: partner, x_user_id: defaultUser, x_company_id: companyA, x_pricelist_id: percentList,
      x_line_ids: [{ op: 'create', values: { x_name: '', x_product_id: productId, x_uom_id: unitA, x_qty: 1, x_company_id: companyA } }],
    })).ids;
    const [percentLine] = await env.model('x_sale_order_line').searchRead([['x_order_id', '=', percentOrderId]], ['x_price_unit', 'x_discount']);
    expect(percentLine).toMatchObject({ x_price_unit: 100, x_discount: 20 });

    const [manualOrderId] = (await env.model('x_sale_order').create({
      x_partner_id: partner, x_user_id: defaultUser, x_company_id: companyA, x_pricelist_id: vip,
      x_line_ids: [{ op: 'create', values: { x_name: '', x_product_id: productId, x_uom_id: unitA, x_qty: 3, x_price_unit: 77, x_price_manual: true, x_company_id: companyA } }],
    })).ids;
    const [manual] = await env.model('x_sale_order_line').searchRead([['x_order_id', '=', manualOrderId]], ['x_price_unit']);
    expect(manual?.x_price_unit).toBe(77);

    const [untaxedProduct] = (await product(env, { name: 'No VAT Product', company: companyA, price: 25, uom: unitA })).ids;
    const noTax = await orderWithLine({ x_product_id: untaxedProduct, x_uom_id: unitA, x_qty: 1 });
    expect(noTax.line).toMatchObject({ x_tax_id: null, x_tax_rate: 0, x_price_tax: 0, x_price_total: 25 });
  });

  it('converts the unit price between compatible UoMs and rejects category mismatches', async () => {
    const env = root();
    const [productId] = (await product(env, { name: 'Dozen Widget', company: companyA, price: 5, uom: unitA, tax: vat7A })).ids;
    const { line } = await orderWithLine({ x_product_id: productId, x_uom_id: dozenA, x_qty: 1 });
    expect(line.x_price_unit).toBe(60);
    expect(line.x_name).toBe('Dozen Widget');
    await expect(orderWithLine({ x_product_id: productId, x_uom_id: kgA, x_qty: 1 })).rejects.toThrow(/same unit category/);
  });

  it('extracts included VAT, adds excluded VAT, rounds each line, and applies discount before tax', async () => {
    const env = root();
    const [includedTax] = (await env.model('x_tax').create({
      x_name: 'VAT 7 Included', x_type_tax_use: 'sale', x_amount: 7, x_price_include: true, x_company_id: companyA,
    })).ids;
    const [includedProduct] = (await product(env, { name: 'Gross 107', company: companyA, price: 107, uom: unitA, tax: includedTax })).ids;
    const included = await orderWithLine({ x_product_id: includedProduct, x_uom_id: unitA, x_qty: 1 });
    expect(included.line).toMatchObject({ x_price_unit: 107, x_price_subtotal: 100, x_price_tax: 7, x_price_total: 107, x_tax_price_include: true });

    const [exclusiveProduct] = (await product(env, { name: 'Net 100', company: companyA, price: 100, uom: unitA, tax: vat7A })).ids;
    const excl = await orderWithLine({ x_product_id: exclusiveProduct, x_uom_id: unitA, x_qty: 1 });
    expect(excl.line).toMatchObject({ x_price_subtotal: 100, x_price_tax: 7, x_price_total: 107, x_tax_price_include: false });
    await excl.env.model('x_sale_order_line').browse(excl.line.id as number).write({ x_discount: 10 });
    const [discounted] = await excl.env.model('x_sale_order_line').browse(excl.line.id as number).read(['x_price_subtotal', 'x_price_tax', 'x_price_total']);
    expect(discounted).toMatchObject({ x_price_subtotal: 90, x_price_tax: 6.3, x_price_total: 96.3 });

    const [small] = (await product(env, { name: 'Rounding', company: companyA, price: 0.05, uom: unitA, tax: vat7A })).ids;
    const rounded = await orderWithLine({ x_product_id: small, x_uom_id: unitA, x_qty: 1 });
    expect(rounded.line).toMatchObject({ x_price_subtotal: 0.05, x_price_tax: 0, x_price_total: 0.05 });
    expect(round2(rounded.line.x_price_total as number)).toBe(0.05);
  });

  it('snapshots the selected VAT on a line without a product', async () => {
    const env = root();
    const [vat] = (await env.model('x_tax').create({
      x_name: 'VAT 7 service', x_type_tax_use: 'sale', x_amount: 7, x_company_id: companyA,
    })).ids;
    const { line } = await orderWithLine({ x_name: 'Consulting', x_tax_id: vat, x_qty: 1, x_price_unit: 100 });
    expect(line).toMatchObject({ x_product_id: null, x_tax_id: vat, x_tax_rate: 7, x_price_unit: 100, x_price_tax: 7, x_price_total: 107 });
  });

  it('keeps a tax the user picked instead of the product tax', async () => {
    const env = root();
    const [vat] = (await env.model('x_tax').create({
      x_name: 'VAT 7 user', x_type_tax_use: 'sale', x_amount: 7, x_company_id: companyA,
    })).ids;
    const [zero] = (await env.model('x_tax').create({
      x_name: 'VAT 0 user', x_type_tax_use: 'sale', x_amount: 0, x_company_id: companyA,
    })).ids;
    const [productId] = (await product(env, { name: 'Tax Choice', company: companyA, price: 100, uom: unitA, tax: vat })).ids;
    const { env: sales, line } = await orderWithLine({ x_product_id: productId, x_uom_id: unitA, x_qty: 1 });
    expect(line).toMatchObject({ x_tax_id: vat, x_tax_rate: 7 });
    const lines = sales.model('x_sale_order_line').browse(line.id as number);
    await lines.write({ x_tax_id: zero });
    expect((await lines.read(['x_tax_id', 'x_tax_rate', 'x_price_tax']))[0]).toMatchObject({ x_tax_id: zero, x_tax_rate: 0, x_price_tax: 0 });
    await lines.write({ x_qty: 2 });
    expect((await lines.read(['x_tax_id', 'x_tax_rate']))[0]).toMatchObject({ x_tax_id: zero, x_tax_rate: 0 });
  });

  it('keeps a hand-typed price or discount when quantity, UoM or tax change', async () => {
    const env = root();
    const [productId] = (await product(env, { name: 'Hand Price', company: companyA, price: 100, uom: unitA, tax: vat7A })).ids;
    const typed = await orderWithLine({ x_product_id: productId, x_uom_id: unitA, x_qty: 1, x_price_unit: 80 });
    expect(typed.line.x_price_unit).toBe(80);

    const { env: sales, line } = await orderWithLine({ x_product_id: productId, x_uom_id: unitA, x_qty: 1 });
    expect(line.x_price_unit).toBe(100);
    const lines = sales.model('x_sale_order_line').browse(line.id as number);
    await lines.write({ x_discount: 15 });
    await lines.write({ x_qty: 4 });
    expect((await lines.read(['x_price_unit', 'x_discount']))[0]).toMatchObject({ x_price_unit: 100, x_discount: 15 });
  });

  it('prices a discount-only line and resets a manual price when the product changes', async () => {
    const env = root();
    const [first] = (await product(env, { name: 'First Product', company: companyA, price: 100, uom: unitA, tax: vat7A })).ids;
    const [second] = (await product(env, { name: 'Second Product', company: companyA, price: 40, uom: unitA, tax: vat7A })).ids;
    const discountOnly = await orderWithLine({ x_product_id: first, x_uom_id: unitA, x_qty: 1, x_discount: 5 });
    expect(discountOnly.line).toMatchObject({ x_price_unit: 100, x_discount: 5 });

    const { env: sales, line } = await orderWithLine({ x_product_id: first, x_uom_id: unitA, x_qty: 1, x_price_unit: 80 });
    expect(line).toMatchObject({ x_price_unit: 80, x_name: 'First Product' });
    const lines = sales.model('x_sale_order_line').browse(line.id as number);
    await lines.write({ x_product_id: second });
    expect((await lines.read(['x_price_unit', 'x_name']))[0]).toMatchObject({ x_price_unit: 40, x_name: 'Second Product' });
  });

  it('compares the pricelist minimum quantity in the product base unit', async () => {
    const env = root();
    const [productId] = (await product(env, { name: 'Bulk Unit', company: companyA, price: 10, uom: unitA, tax: vat7A })).ids;
    const [list] = (await env.model('x_pricelist').create({ x_name: 'Bulk', x_company_id: companyA })).ids;
    await env.model('x_pricelist_item').create({
      x_pricelist_id: list, x_product_id: productId, x_min_qty: 3,
      x_compute_price: 'fixed', x_fixed_price: 8, x_company_id: companyA,
    });
    const [orderId] = (await env.model('x_sale_order').create({
      x_partner_id: partner, x_user_id: defaultUser, x_company_id: companyA, x_pricelist_id: list,
      x_line_ids: [{ op: 'create', values: { x_name: '', x_product_id: productId, x_uom_id: dozenA, x_qty: 1, x_company_id: companyA } }],
    })).ids;
    const [line] = await env.model('x_sale_order_line').searchRead([['x_order_id', '=', orderId]], ['x_price_unit']);
    expect(line?.x_price_unit).toBe(96);
  });

  it('snapshots tax rates on the line and freezes confirmed order lines', async () => {
    const env = root();
    const [productId] = (await product(env, { name: 'Snapshot Widget', company: companyA, price: 100, uom: unitA, tax: vat7A })).ids;
    const created = await orderWithLine({ x_product_id: productId, x_uom_id: unitA, x_qty: 1 });
    const lineId = created.line.id as number;
    await new ServerActionService(created.env).run('th_sales.confirm', { model: 'x_sale_order', ids: [created.order.ids[0]!] });
    const before = await created.env.model('x_sale_order_line').browse(lineId).read(['x_tax_rate', 'x_price_tax', 'x_price_total']);
    await env.model('x_tax').browse(vat7A!).write({ x_amount: 10 });
    const after = await created.env.model('x_sale_order_line').browse(lineId).read(['x_tax_rate', 'x_price_tax', 'x_price_total']);
    expect(after).toEqual(before);
    expect(after[0]).toMatchObject({ x_tax_rate: 7, x_price_tax: 7, x_price_total: 107 });
    await expect(created.env.model('x_sale_order_line').browse(lineId).write({ x_tax_rate: 10 })).rejects.toThrow(/frozen/i);
  });

  it('rejects cross-company product, tax, and pricelist links for a non-admin with both companies enabled', async () => {
    const admin = root([companyA, companyB]);
    const [salesGroup] = (await admin.model('res.groups').search([['code', '=', 'th_sales.user']])).ids;
    const [user] = (await admin.model('res.users').create({
      name: 'Non-admin seller', login: `seller_${Date.now()}@example.test`, company_id: companyA,
      company_ids: [companyA, companyB], group_ids: salesGroup ? [salesGroup] : [],
    })).ids;
    const [productB] = (await product(admin, { name: 'Other Company Product', company: companyB, price: 100, uom: unitA, tax: vat7B })).ids;
    const [listB] = (await admin.model('x_pricelist').create({
      x_name: 'Company B list', x_company_id: companyB,
    })).ids;
    const [taxB] = (await admin.model('x_tax').create({
      x_name: 'Company B tax', x_type_tax_use: 'sale', x_amount: 5, x_company_id: companyB,
    })).ids;
    const sales = handle.env({ uid: user!, companyIds: [companyA, companyB] });
    await expect(sales.model('x_sale_order').create({
      x_partner_id: partner, x_user_id: user, x_company_id: companyA, x_pricelist_id: listB,
      x_line_ids: [{ op: 'create', values: { x_name: '', x_company_id: companyA } }],
    })).rejects.toThrow(/Pricelist must belong/);
    await expect(sales.model('x_sale_order').create({
      x_partner_id: partner, x_user_id: user, x_company_id: companyA,
      x_line_ids: [{ op: 'create', values: { x_name: '', x_product_id: productB, x_company_id: companyA } }],
    })).rejects.toThrow(/Product must belong/);
    await expect(sales.model('x_sale_order').create({
      x_partner_id: partner, x_user_id: user, x_company_id: companyA,
      x_line_ids: [{ op: 'create', values: { x_name: '', x_tax_id: taxB, x_company_id: companyA } }],
    })).rejects.toThrow(/Tax must belong/);
  });

  it('reprices automatic lines and totals when the order pricelist changes or is cleared', async () => {
    const env = root();
    const [productId] = (await product(env, { name: 'Reprice Widget', company: companyA, price: 100, uom: unitA })).ids;
    const [listA] = (await env.model('x_pricelist').create({ x_name: 'Reprice A', x_discount_percent: 10, x_company_id: companyA })).ids;
    const [listB] = (await env.model('x_pricelist').create({ x_name: 'Reprice B', x_company_id: companyA })).ids;
    await env.model('x_pricelist_item').create({
      x_pricelist_id: listB, x_product_id: productId, x_min_qty: 1,
      x_compute_price: 'fixed', x_fixed_price: 80, x_company_id: companyA,
    });
    const [orderId] = (await env.model('x_sale_order').create({
      x_partner_id: partner, x_user_id: defaultUser, x_company_id: companyA, x_pricelist_id: listA,
      x_line_ids: [{ op: 'create', values: { x_name: '', x_product_id: productId, x_uom_id: unitA, x_qty: 2, x_company_id: companyA } }],
    })).ids;
    const orders = env.model('x_sale_order').browse(orderId!);
    const state = async () => {
      const [line] = await env.model('x_sale_order_line').searchRead([['x_order_id', '=', orderId]], ['x_price_unit', 'x_discount', 'x_price_subtotal']);
      const [order] = await orders.read(['x_amount_untaxed']);
      return { line, untaxed: order!.x_amount_untaxed };
    };
    expect(await state()).toMatchObject({ line: { x_price_unit: 100, x_discount: 10, x_price_subtotal: 180 }, untaxed: 180 });

    await orders.write({ x_pricelist_id: listB });
    expect(await state()).toMatchObject({ line: { x_price_unit: 80, x_discount: 0, x_price_subtotal: 160 }, untaxed: 160 });

    await orders.write({ x_pricelist_id: null });
    expect(await state()).toMatchObject({ line: { x_price_unit: 100, x_discount: 0, x_price_subtotal: 200 }, untaxed: 200 });

    await orders.write({ x_pricelist_id: listA });
    expect(await state()).toMatchObject({ line: { x_price_unit: 100, x_discount: 10, x_price_subtotal: 180 }, untaxed: 180 });
  });

  it('keeps a manual price and a manual discount through pricelist changes, independently', async () => {
    const env = root();
    const [productId] = (await product(env, { name: 'Manual Survivor', company: companyA, price: 100, uom: unitA })).ids;
    const [listA] = (await env.model('x_pricelist').create({ x_name: 'Survivor A', x_discount_percent: 10, x_company_id: companyA })).ids;
    const [listB] = (await env.model('x_pricelist').create({ x_name: 'Survivor B', x_company_id: companyA })).ids;
    await env.model('x_pricelist_item').create({
      x_pricelist_id: listB, x_product_id: productId, x_min_qty: 1,
      x_compute_price: 'fixed', x_fixed_price: 80, x_company_id: companyA,
    });
    const line = (values: Record<string, unknown>) => ({
      op: 'create', values: { x_name: '', x_product_id: productId, x_uom_id: unitA, x_qty: 1, x_company_id: companyA, ...values },
    });
    const [orderId] = (await env.model('x_sale_order').create({
      x_partner_id: partner, x_user_id: defaultUser, x_company_id: companyA, x_pricelist_id: listA,
      x_line_ids: [
        line({ x_name: 'auto' }),
        line({ x_name: 'manual price', x_price_unit: 70, x_price_manual: true }),
        line({ x_name: 'manual discount', x_discount: 25, x_discount_manual: true }),
        line({ x_name: 'both manual', x_price_unit: 60, x_price_manual: true, x_discount: 5, x_discount_manual: true }),
      ],
    })).ids;
    const orders = env.model('x_sale_order').browse(orderId!);
    const byName = async () => {
      const rows = await env.model('x_sale_order_line').searchRead([['x_order_id', '=', orderId]], ['x_name', 'x_price_unit', 'x_discount']);
      return Object.fromEntries(rows.map((r) => [r.x_name as string, { price: r.x_price_unit, discount: r.x_discount }]));
    };
    expect(await byName()).toEqual({
      auto: { price: 100, discount: 10 },
      'manual price': { price: 70, discount: 10 },
      'manual discount': { price: 100, discount: 25 },
      'both manual': { price: 60, discount: 5 },
    });

    await orders.write({ x_pricelist_id: listB });
    expect(await byName()).toEqual({
      auto: { price: 80, discount: 0 },
      'manual price': { price: 70, discount: 0 },
      'manual discount': { price: 80, discount: 25 },
      'both manual': { price: 60, discount: 5 },
    });

    await orders.write({ x_pricelist_id: null });
    expect(await byName()).toEqual({
      auto: { price: 100, discount: 0 },
      'manual price': { price: 70, discount: 0 },
      'manual discount': { price: 100, discount: 25 },
      'both manual': { price: 60, discount: 5 },
    });
  });

  it('validates the pricelist company on an order without lines', async () => {
    const env = root([companyA, companyB]);
    const [listA] = (await env.model('x_pricelist').create({ x_name: 'Empty order A', x_company_id: companyA })).ids;
    const [listB] = (await env.model('x_pricelist').create({ x_name: 'Empty order B', x_company_id: companyB })).ids;
    // A plain message keeps a failed expectation from serializing the whole recordset.
    const rejection = async (promise: Promise<unknown>) => promise.then(() => 'accepted', (err: unknown) => (err as Error).message);
    const base = { x_partner_id: partner, x_user_id: defaultUser, x_company_id: companyA };

    expect(await rejection(env.model('x_sale_order').create({ ...base, x_pricelist_id: listB }))).toMatch(/Pricelist must belong/);

    const [ok] = (await env.model('x_sale_order').create({ ...base, x_pricelist_id: listA })).ids;
    const [noList] = (await env.model('x_sale_order').create(base)).ids;
    expect(await rejection(env.model('x_sale_order').browse(ok!).write({ x_pricelist_id: listB }))).toMatch(/Pricelist must belong/);
    expect(await rejection(env.model('x_sale_order').browse(noList!).write({ x_pricelist_id: listB }))).toMatch(/Pricelist must belong/);
    expect(await rejection(env.model('x_sale_order').browse(ok!).write({ x_company_id: companyB }))).toMatch(/Pricelist must belong/);

    // a rejected write leaves the order as it was, and a same-company or empty pricelist is still accepted
    expect((await env.model('x_sale_order').browse(ok!).read(['x_pricelist_id', 'x_company_id']))[0]).toMatchObject({ x_pricelist_id: listA, x_company_id: companyA });
    await env.model('x_sale_order').browse(noList!).write({ x_pricelist_id: listA });
    await env.model('x_sale_order').browse(noList!).write({ x_pricelist_id: null });
  });

  describe('order currency (#51)', () => {
    const cur: Record<string, number> = {};
    const DATE = '2026-03-01';

    beforeAll(async () => {
      const env = root([companyA, companyB]);
      for (const code of ['THB', 'USD', 'JPY', 'EUR', 'GBP', 'CHF']) {
        const [row] = await env.withContext({ activeTest: false }).model('res.currency').searchRead([['name', '=', code]], ['id']);
        cur[code] = row!.id as number;
        await env.model('res.currency').browse(cur[code]!).write({ active: true });
      }
      await env.model('res.company').browse(companyA).write({ currency_id: cur.THB });
      const rate = (code: string, name: string, value: number, company: number | false) =>
        env.model('res.currency.rate').create({ currency_id: cur[code], name, rate: value, company_id: company });
      await rate('THB', '2026-01-01', 1, companyA);
      await rate('USD', '2026-01-01', 0.04, companyA); // 1 USD = 25 THB
      await rate('USD', '2026-06-01', 0.05, companyA); // 1 USD = 20 THB, from June
      await rate('JPY', '2026-01-01', 5, companyA); // 1 THB = 5 JPY
      await rate('EUR', '2025-12-01', 0.1, companyA); // the company rate wins over a newer company-less row
      await rate('EUR', '2026-01-01', 0.02, false);
      await rate('EUR', '2026-01-01', 0.5, companyB);
      await rate('GBP', '2026-01-01', 0.025, false); // company-less only
    });

    const listOf = async (name: string, currency: number | null, discount = 0) => {
      const [id] = (await root().model('x_pricelist').create({
        x_name: name, x_company_id: companyA, x_discount_percent: discount, ...(currency ? { x_currency_id: currency } : {}),
      })).ids;
      return id!;
    };
    const makeOrder = async (args: {
      env?: ReturnType<typeof root>; currency?: number | null; pricelist?: number | null; date?: string; product: number; extra?: Record<string, unknown>[]; seller?: number;
    }) => {
      const env = args.env ?? root();
      const line = (values: Record<string, unknown>) => ({ op: 'create', values: { x_name: '', x_uom_id: unitA, x_qty: 1, x_company_id: companyA, ...values } });
      const [id] = (await env.model('x_sale_order').create({
        x_partner_id: partner, x_user_id: args.seller ?? defaultUser, x_company_id: companyA, x_date: args.date ?? DATE,
        ...(args.currency ? { x_currency_id: args.currency } : {}), ...(args.pricelist ? { x_pricelist_id: args.pricelist } : {}),
        x_line_ids: [line({ x_product_id: args.product, x_name: 'auto' }), ...(args.extra ?? []).map(line)],
      })).ids;
      return { env, id: id! };
    };
    const lines = async (env: ReturnType<typeof root>, orderId: number) => {
      const rows = await env.model('x_sale_order_line').searchRead([['x_order_id', '=', orderId]], ['x_name', 'x_price_unit', 'x_discount', 'x_price_subtotal']);
      return Object.fromEntries(rows.map((r) => [r.x_name as string, { price: r.x_price_unit, discount: r.x_discount, subtotal: r.x_price_subtotal }]));
    };
    const priceOf = async (env: ReturnType<typeof root>, orderId: number) => ((await lines(env, orderId)).auto as { price: number }).price;
    const fixedRule = (list: number, productId: number, price: number) => root().model('x_pricelist_item').create({
      x_pricelist_id: list, x_product_id: productId, x_min_qty: 1, x_compute_price: 'fixed', x_fixed_price: price, x_company_id: companyA,
    });

    it('converts a fixed pricelist price into the order currency at the order-date rate', async () => {
      const env = root();
      const [p] = (await product(env, { name: 'FX fixed', company: companyA, price: 100, uom: unitA })).ids;
      const usdList = await listOf('FX USD fixed', cur.USD!);
      await fixedRule(usdList, p!, 10);
      // USD 10 into a THB order: 10 * rate(THB) / rate(USD at the order date) = 10 * 1 / 0.04
      expect(await priceOf(env, (await makeOrder({ currency: cur.THB, pricelist: usdList, product: p! })).id)).toBe(250);
      // a later rate row only applies from its own date
      expect(await priceOf(env, (await makeOrder({ currency: cur.THB, pricelist: usdList, product: p!, date: '2026-07-01' })).id)).toBe(200);
      // the pricelist currency itself needs no conversion
      expect(await priceOf(env, (await makeOrder({ currency: cur.USD, pricelist: usdList, product: p! })).id)).toBe(10);
      // the UoM ratio applies before conversion: 12 * USD 10 -> THB
      const { id } = await makeOrder({ currency: cur.THB, pricelist: usdList, product: p!, extra: [{ x_product_id: p, x_uom_id: dozenA, x_name: 'dozen' }] });
      expect((await lines(env, id)).dozen).toMatchObject({ price: 3000 });
    });

    it('converts the product list price (company currency) into the order currency', async () => {
      const env = root();
      const [p] = (await product(env, { name: 'FX product', company: companyA, price: 100, uom: unitA })).ids;
      const thbList = await listOf('FX THB percent', cur.THB, 10);
      const usdList = await listOf('FX USD percent', cur.USD!, 10);
      const withList = await makeOrder({ currency: cur.USD, pricelist: thbList, product: p! });
      expect((await lines(env, withList.id)).auto).toMatchObject({ price: 4, discount: 10 });
      // no pricelist: THB product into a USD order
      expect(await priceOf(env, (await makeOrder({ currency: cur.USD, product: p! })).id)).toBe(4);
      // an order without a currency follows the pricelist currency, so the THB price is quoted in USD (percent stays a percent)
      expect((await lines(env, (await makeOrder({ pricelist: usdList, product: p! })).id)).auto).toMatchObject({ price: 4, discount: 10 });
      // a THB product priced for THB stays as it is, even with a non-company pricelist currency on the order
      expect(await priceOf(env, (await makeOrder({ currency: cur.THB, pricelist: usdList, product: p! })).id)).toBe(100);
    });

    it('reprices automatic lines when the currency, pricelist or date changes and keeps manual ones', async () => {
      const env = root();
      const [p] = (await product(env, { name: 'FX reprice', company: companyA, price: 100, uom: unitA })).ids;
      const usdList = await listOf('FX reprice USD', cur.USD!);
      await fixedRule(usdList, p!, 10);
      const { id } = await makeOrder({
        currency: cur.THB, pricelist: usdList, product: p!,
        extra: [
          { x_product_id: p, x_name: 'manual price', x_price_unit: 70, x_price_manual: true },
          { x_product_id: p, x_name: 'manual discount', x_discount: 25, x_discount_manual: true },
        ],
      });
      const order = env.model('x_sale_order').browse(id);
      expect(await lines(env, id)).toMatchObject({ auto: { price: 250, subtotal: 250 }, 'manual price': { price: 70 }, 'manual discount': { price: 250, discount: 25 } });

      await order.write({ x_currency_id: cur.USD });
      expect(await lines(env, id)).toMatchObject({ auto: { price: 10, subtotal: 10 }, 'manual price': { price: 70 }, 'manual discount': { price: 10, discount: 25 } });

      await order.write({ x_pricelist_id: null }); // THB product price into the USD order
      expect(await lines(env, id)).toMatchObject({ auto: { price: 4 }, 'manual price': { price: 70 }, 'manual discount': { price: 4, discount: 25 } });

      await order.write({ x_pricelist_id: usdList, x_currency_id: cur.THB });
      expect((await lines(env, id)).auto).toMatchObject({ price: 250 });

      await order.write({ x_date: '2026-07-01' }); // the June rate now applies
      expect(await lines(env, id)).toMatchObject({ auto: { price: 200 }, 'manual price': { price: 70 }, 'manual discount': { price: 200, discount: 25 } });
    });

    it('rounds the converted price to the order currency rounding', async () => {
      const env = root();
      const [p] = (await product(env, { name: 'FX rounding', company: companyA, price: 10.3, uom: unitA })).ids;
      expect(await priceOf(env, (await makeOrder({ currency: cur.JPY, product: p! })).id)).toBe(52); // 51.5 yen, 0 decimals, half away from zero
      const thbList = await listOf('FX rounding list', cur.THB);
      await fixedRule(thbList, p!, 0.5);
      expect(await priceOf(env, (await makeOrder({ currency: cur.USD, pricelist: thbList, product: p! })).id)).toBe(0.02); // 0.5 THB = 0.02 USD
    });

    it('prefers a company rate and falls back to the company-less rate', async () => {
      const env = root();
      const [p] = (await product(env, { name: 'FX rate scope', company: companyA, price: 100, uom: unitA })).ids;
      // EUR: the company rate (0.1) beats the newer company-less one (0.02) and company B's (0.5)
      expect(await priceOf(env, (await makeOrder({ currency: cur.EUR, product: p! })).id)).toBe(10);
      // GBP has only a company-less rate
      expect(await priceOf(env, (await makeOrder({ currency: cur.GBP, product: p! })).id)).toBe(2.5);
    });

    it('fails loudly instead of using 1 when a non-company currency has no exchange rate', async () => {
      const env = root();
      const [p] = (await product(env, { name: 'FX no rate', company: companyA, price: 100, uom: unitA })).ids;
      const rejection = async (promise: Promise<unknown>) => promise.then(() => 'accepted', (err: unknown) => (err as Error).message);
      const orderCount = async () => (await env.model('x_sale_order').search([])).ids.length;
      const before = await orderCount();
      // CHF has no rate row at all
      expect(await rejection(makeOrder({ currency: cur.CHF, product: p! }))).toMatch(/No exchange rate for CHF on 2026-03-01/);
      // USD has rows, but none on or before the order date
      expect(await rejection(makeOrder({ currency: cur.USD, product: p!, date: '2025-06-01' }))).toMatch(/No exchange rate for USD on 2025-06-01/);
      expect(await orderCount()).toBe(before); // the failed create is atomic
      // the company currency is the pricing base: it needs no rate row, even before the first row
      expect(await priceOf(env, (await makeOrder({ currency: cur.THB, product: p!, date: '2025-06-01' })).id)).toBe(100);
      // a rejected currency change leaves the order and its lines as they were
      const { id } = await makeOrder({ currency: cur.USD, product: p! });
      expect(await priceOf(env, id)).toBe(4);
      expect(await rejection(env.model('x_sale_order').browse(id).write({ x_currency_id: cur.CHF }))).toMatch(/No exchange rate for CHF/);
      expect((await env.model('x_sale_order').browse(id).read(['x_currency_id']))[0]).toMatchObject({ x_currency_id: cur.USD });
      expect(await priceOf(env, id)).toBe(4);
      // a rejected date change (before the first USD rate) also rolls back
      expect(await rejection(env.model('x_sale_order').browse(id).write({ x_date: '2025-06-01' }))).toMatch(/No exchange rate for USD on 2025-06-01/);
      expect((await env.model('x_sale_order').browse(id).read(['x_date']))[0]).toMatchObject({ x_date: DATE });
    });

    it('reprices back when the order currency is cleared, and only while the order is draft or sent', async () => {
      const env = root();
      const [p] = (await product(env, { name: 'FX states', company: companyA, price: 100, uom: unitA })).ids;
      const { id } = await makeOrder({ currency: cur.USD, product: p! });
      const order = env.model('x_sale_order').browse(id);
      expect(await priceOf(env, id)).toBe(4);
      await order.write({ x_currency_id: null }); // no currency: the company-currency price again
      expect(await priceOf(env, id)).toBe(100);

      const sent = await makeOrder({ currency: cur.USD, product: p! });
      // the pack has no transition into 'sent' (x_state is transition-only), so the fixture sets it directly
      await handle.driver.query({ text: "UPDATE x_sale_order SET x_state = 'sent' WHERE id = $1", params: [sent.id] });
      await env.model('x_sale_order').browse(sent.id).write({ x_currency_id: cur.THB });
      expect(await priceOf(env, sent.id)).toBe(100);

      const cancelled = await makeOrder({ currency: cur.USD, product: p! });
      await new ServerActionService(env).run('th_sales.cancel', { model: 'x_sale_order', ids: [cancelled.id] });
      expect((await env.model('x_sale_order').browse(cancelled.id).read(['x_state']))[0]).toMatchObject({ x_state: 'cancel' });
      await env.model('x_sale_order').browse(cancelled.id).write({ x_currency_id: cur.THB });
      expect(await priceOf(env, cancelled.id)).toBe(4); // a cancelled order keeps its prices
    });

    it('leaves same-currency and no-currency orders as before', async () => {
      const env = root();
      const [p] = (await product(env, { name: 'FX regression', company: companyA, price: 19.999, uom: unitA })).ids;
      const thbList = await listOf('FX regression THB', cur.THB, 5);
      await fixedRule(thbList, p!, 90.555);
      // no currency, no pricelist: the product price, rounded to cents
      expect(await priceOf(env, (await makeOrder({ product: p! })).id)).toBe(20);
      // no currency with a THB pricelist (the company currency), and the same with THB on the order
      expect(await priceOf(env, (await makeOrder({ pricelist: thbList, product: p! })).id)).toBe(90.56);
      expect(await priceOf(env, (await makeOrder({ currency: cur.THB, pricelist: thbList, product: p! })).id)).toBe(90.56);
      expect(await priceOf(env, (await makeOrder({ currency: cur.THB, product: p! })).id)).toBe(20);
      // a pricelist without any rule keeps the default discount
      const other = (await product(env, { name: 'FX regression 2', company: companyA, price: 50, uom: unitA })).ids[0]!;
      expect((await lines(env, (await makeOrder({ currency: cur.THB, pricelist: thbList, product: other })).id)).auto).toMatchObject({ price: 50, discount: 5 });
    });

    it('reprices for a sales user without elevation', async () => {
      const admin = root([companyA, companyB]);
      const [salesGroup] = (await admin.model('res.groups').search([['code', '=', 'th_sales.user']])).ids;
      const [user] = (await admin.model('res.users').create({
        name: 'FX seller', login: `fx_seller_${Date.now()}@example.test`, company_id: companyA,
        company_ids: [companyA], group_ids: salesGroup ? [salesGroup] : [],
      })).ids;
      const [p] = (await product(admin, { name: 'FX seller product', company: companyA, price: 100, uom: unitA })).ids;
      const usdList = await listOf('FX seller USD', cur.USD!);
      await fixedRule(usdList, p!, 10);
      const sales = handle.env({ uid: user!, companyIds: [companyA] });
      const { id } = await makeOrder({ env: sales, seller: user, currency: cur.THB, pricelist: usdList, product: p! });
      expect(await priceOf(sales, id)).toBe(250);
      await sales.model('x_sale_order').browse(id).write({ x_currency_id: cur.USD });
      expect(await priceOf(sales, id)).toBe(10);
      await sales.model('x_sale_order').browse(id).write({ x_currency_id: cur.JPY });
      expect(await priceOf(sales, id)).toBe(1250); // USD 10 * rate(JPY) / rate(USD) = 10 * 5 / 0.04
      // no pricelist: the company currency (res.company) is read without elevation too
      const plain = await makeOrder({ env: sales, seller: user, currency: cur.USD, product: p! });
      expect(await priceOf(sales, plain.id)).toBe(4);
      await sales.model('x_sale_order').browse(plain.id).write({ x_currency_id: cur.THB });
      expect(await priceOf(sales, plain.id)).toBe(100);
    });

    it('keeps a cleared tax and its flags through an order currency change', async () => {
      const env = root();
      // own tax: another test in this file raises the shared 7% tax to 10%
      const [vat7] = (await env.model('x_tax').create({ x_name: 'FX VAT 7', x_type_tax_use: 'sale', x_amount: 7, x_company_id: companyA })).ids as [number];
      const taxed = (await product(env, { name: 'FX cleared tax', company: companyA, price: 100, uom: unitA, tax: vat7 })).ids[0]!;
      const { id } = await makeOrder({ currency: cur.THB, product: taxed, extra: [{ x_name: 'cleared', x_product_id: taxed, x_tax_manual: true, x_tax_id: null }] });
      const asId = (v: unknown) => (Array.isArray(v) ? v[0] : v) ?? null;
      const read = async () => (await env.model('x_sale_order_line').searchRead([['x_order_id', '=', id]],
        ['x_name', 'x_price_unit', 'x_tax_id', 'x_tax_rate', 'x_price_tax', 'x_tax_manual', 'x_product_tax_auto'], { order: 'id asc' }))
        .map((l) => ({ name: l.x_name, price: l.x_price_unit, tax: asId(l.x_tax_id), rate: l.x_tax_rate, vat: l.x_price_tax, manual: l.x_tax_manual, auto: l.x_product_tax_auto }));
      expect(await read()).toEqual([
        { name: 'auto', price: 100, tax: vat7, rate: 7, vat: 7, manual: false, auto: true },
        { name: 'cleared', price: 100, tax: null, rate: 0, vat: 0, manual: true, auto: false },
      ]);
      await env.model('x_sale_order').browse(id).write({ x_currency_id: cur.USD });
      expect(await read()).toEqual([
        { name: 'auto', price: 4, tax: vat7, rate: 7, vat: 0.28, manual: false, auto: true },
        { name: 'cleared', price: 4, tax: null, rate: 0, vat: 0, manual: true, auto: false },
      ]);
      await env.model('x_sale_order').browse(id).write({ x_currency_id: cur.THB });
      expect(await read()).toEqual([
        { name: 'auto', price: 100, tax: vat7, rate: 7, vat: 7, manual: false, auto: true },
        { name: 'cleared', price: 100, tax: null, rate: 0, vat: 0, manual: true, auto: false },
      ]);
    });

    describe('invoice currency (#82)', () => {
      const idOf = (v: unknown) => (Array.isArray(v) ? v[0] : v) as number | null | false;
      const invoiceFor = async (env: ReturnType<typeof root>, orderId: number) => {
        const actions = new ServerActionService(env);
        await actions.run('th_sales.confirm', { model: 'x_sale_order', ids: [orderId] });
        await actions.run('th_sales.create_invoice', { model: 'x_sale_order', ids: [orderId] });
        const [order] = await env.model('x_sale_order').browse(orderId).read(['x_invoice_id']);
        const invoiceId = idOf(order!.x_invoice_id) as number;
        expect(invoiceId).toBeGreaterThan(0);
        const [invoice] = await env.model('x_sale_invoice').browse(invoiceId).read(['x_currency_id', 'x_amount_total']);
        return { invoiceId, currency: idOf(invoice!.x_currency_id) || null, total: invoice!.x_amount_total };
      };

      it('copies an explicit foreign order currency, even when the pricelist has another one', async () => {
        const env = root();
        const [p] = (await product(env, { name: 'INV fx order', company: companyA, price: 100, uom: unitA })).ids;
        const thbList = await listOf('INV THB list', cur.THB!);
        const usd = await invoiceFor(env, (await makeOrder({ currency: cur.USD, pricelist: thbList, product: p! })).id);
        expect(usd.currency).toBe(cur.USD);
        expect(usd.total).toBe(4); // THB 100 quoted in USD: the invoice amount is a USD amount
        const jpy = await invoiceFor(env, (await makeOrder({ currency: cur.JPY, product: p! })).id);
        expect(jpy.currency).toBe(cur.JPY);
      });

      it('falls back to the pricelist currency, then to the company currency', async () => {
        const env = root();
        const [p] = (await product(env, { name: 'INV fx fallback', company: companyA, price: 100, uom: unitA })).ids;
        const usdList = await listOf('INV USD list', cur.USD!);
        const fromList = await invoiceFor(env, (await makeOrder({ pricelist: usdList, product: p! })).id);
        expect(fromList.currency).toBe(cur.USD);
        const thbList = await listOf('INV THB list 2', cur.THB!);
        expect((await invoiceFor(env, (await makeOrder({ pricelist: thbList, product: p! })).id)).currency).toBe(cur.THB);
        // domestic order, no currency and no pricelist: the company currency (THB)
        const domestic = await invoiceFor(env, (await makeOrder({ product: p! })).id);
        expect(domestic.currency).toBe(cur.THB);
        expect(domestic.total).toBe(100);
        // an explicit THB order wins over a USD pricelist
        expect((await invoiceFor(env, (await makeOrder({ currency: cur.THB, pricelist: usdList, product: p! })).id)).currency).toBe(cur.THB);
      });

      it('uses the company currency when the pricelist has no currency', async () => {
        const env = root();
        const [p] = (await product(env, { name: 'INV null list', company: companyA, price: 100, uom: unitA })).ids;
        const [list] = (await env.model('x_pricelist').create({ x_name: 'INV no-currency list', x_company_id: companyA, x_currency_id: false })).ids;
        const [row] = await env.model('x_pricelist').browse(list!).read(['x_currency_id']);
        expect(row!.x_currency_id).toBeFalsy();
        const invoice = await invoiceFor(env, (await makeOrder({ pricelist: list!, product: p! })).id);
        expect(invoice.currency).toBe(cur.THB);
        expect(invoice.total).toBe(100);
      });

      it('leaves the currency empty when nothing can be resolved', async () => {
        const env = root();
        const [p] = (await product(env, { name: 'INV none', company: companyA, price: 10, uom: unitA })).ids;
        const { id } = await makeOrder({ product: p! });
        await env.model('res.company').browse(companyA).write({ currency_id: false });
        try {
          expect((await invoiceFor(env, id)).currency).toBeNull();
        } finally {
          await env.model('res.company').browse(companyA).write({ currency_id: cur.THB });
        }
      });

      it('works for a sales user without elevation and the currency is locked after create', async () => {
        const admin = root([companyA, companyB]);
        const [salesGroup] = (await admin.model('res.groups').search([['code', '=', 'th_sales.user']])).ids;
        const [user] = (await admin.model('res.users').create({
          name: 'INV seller', login: `inv_seller_${Date.now()}@example.test`, company_id: companyA,
          company_ids: [companyA], group_ids: salesGroup ? [salesGroup] : [],
        })).ids;
        const [p] = (await product(admin, { name: 'INV seller product', company: companyA, price: 100, uom: unitA })).ids;
        const usdList = await listOf('INV seller USD', cur.USD!);
        const sales = handle.env({ uid: user!, companyIds: [companyA] });
        const byOrder = await invoiceFor(sales, (await makeOrder({ env: sales, seller: user, currency: cur.USD, product: p! })).id);
        expect(byOrder.currency).toBe(cur.USD);
        const byList = await invoiceFor(sales, (await makeOrder({ env: sales, seller: user, pricelist: usdList, product: p! })).id);
        expect(byList.currency).toBe(cur.USD);
        const byCompany = await invoiceFor(sales, (await makeOrder({ env: sales, seller: user, product: p! })).id);
        expect(byCompany.currency).toBe(cur.THB);
        // no FX repricing on invoices: the currency cannot be changed afterwards, by the seller
        const reason = (promise: Promise<unknown>) => promise.then(() => 'accepted', (err: unknown) => (err as Error).message);
        expect(await reason(sales.model('x_sale_invoice').browse(byOrder.invoiceId).write({ x_currency_id: cur.JPY }))).toBe("Field 'x_sale_invoice.x_currency_id' is locked after creation");
        expect(idOf((await admin.model('x_sale_invoice').browse(byOrder.invoiceId).read(['x_currency_id']))[0]!.x_currency_id)).toBe(cur.USD);
      });

      it('shows the currency in the invoice list and form', async () => {
        const { list, form } = await invoiceViewFields(handle.driver);
        expect(list).toContain('x_currency_id');
        expect(list.indexOf('x_currency_id')).toBe(list.indexOf('x_amount_total') + 1);
        expect(form).toContain('x_currency_id');
        expect(form.indexOf('x_currency_id')).toBe(form.indexOf('x_company_id') - 1);
      });

      it('adds an optional currency field', async () => {
        const [field] = await handle.driver.query<{ required: boolean; comodel: string }>({
          text: "SELECT required, comodel FROM nx_field WHERE model = 'x_sale_invoice' AND name = 'x_currency_id'",
          params: [],
        });
        expect(field).toMatchObject({ required: false, comodel: 'res.currency' });
      });
    });

    describe('write groups and exchange rates (#80)', () => {
      const rejection = async (promise: Promise<unknown>) => promise.then(() => 'accepted', (err: unknown) => (err as Error).message);
      const products: number[] = [];
      // The lines are seeded (see seedLines): these tests are about the guards and the grouping, not about creating lines.
      const orderOf = async (count: number, perLine: (i: number) => SeedLine) => {
        const env = root();
        const [id] = (await env.model('x_sale_order').create({ x_partner_id: partner, x_user_id: defaultUser, x_company_id: companyA, x_date: DATE })).ids;
        await seedLines(handle.driver, id!, companyA, Array.from({ length: count }, (_, i) => perLine(i)));
        return id!;
      };
      const rows = (id: number) => root().model('x_sale_order_line').searchRead([['x_order_id', '=', id]], ['x_price_unit', 'x_discount', 'x_synced', 'x_price_subtotal'], { order: 'id asc' });

      beforeAll(async () => {
        products.push(...(await root().model('x_product').create(Array.from({ length: 140 }, (_, i) => ({
          x_name: 'W80 p' + i, x_list_price: 100 + i, x_uom_id: unitA, x_company_id: companyA,
        })))).ids);
      }, 300_000);

      it('refuses 200 lines that need 200 different writes, before anything is written', async () => {
        // 140 products with different prices; the last 60 lines use the dozen unit, so every line ends with its own price
        const id = await orderOf(200, (i) => ({ productId: products[i % 140]!, uomId: i < 140 ? unitA : dozenA }));
        const before = await rows(id);
        expect(before).toHaveLength(200);
        const message = await rejection(root().model('x_sale_order').browse(id).write({ x_currency_id: cur.USD }));
        expect(message).toMatch(/200 different changes, maximum 17/);
        expect(message).toMatch(/แบบ สูงสุด 17/);
        expect(await rows(id)).toEqual(before);
        expect((await root().model('x_sale_order').browse(id).read(['x_currency_id']))[0]!.x_currency_id).toBeFalsy();
      }, 300_000);

      it('refuses exactly one group more than the maximum for the number of lines', async () => {
        // 24 lines allow floor(1600 / (65 + 0.12 * 24)) = 23 different writes
        const id = await orderOf(24, (i) => ({ productId: products[i]! }));
        const before = await rows(id);
        const message = await rejection(root().model('x_sale_order').browse(id).write({ x_currency_id: cur.USD }));
        expect(message).toMatch(/24 different changes, maximum 23/);
        expect(await rows(id)).toEqual(before);
      }, 120_000);

      it('reprices 200 lines at the 17-group maximum in one call with margin under the 5 s quota', async () => {
        // The script runs one write per group of lines with the same change (~65-90 ms each plus fixed read/mark overhead),
        // and has a 5 s wall-clock quota. GROUP_MAX is 17 at 200 lines (~1.6 s write budget), leaving safe headroom.
        const prices = 17;
        const id = await orderOf(200, (i) => ({ productId: products[i % prices]! }));
        await root().model('x_sale_order').browse(id).write({ x_currency_id: cur.USD });
        const after = await rows(id);
        expect(after).toHaveLength(200);
        after.forEach((l, i) => expect(l.x_price_unit, 'line ' + i).toBeCloseTo(round2((100 + (i % prices)) * 0.04), 2));
        expect(new Set(after.map((l) => l.x_price_unit)).size).toBe(prices);
        expect(after.every((l) => l.x_synced === true)).toBe(true);
        const [order] = await root().model('x_sale_order').browse(id).read(['x_amount_untaxed']);
        expect(order!.x_amount_untaxed).toBeCloseTo(round2(after.reduce((total, l) => total + (l.x_price_subtotal as number), 0)), 2);
      }, 300_000);

      it('rolls back the whole currency change when an exchange rate is missing', async () => {
        const id = await orderOf(20, (i) => ({ productId: products[i % 5]! }));
        const before = await rows(id);
        const message = await rejection(root().model('x_sale_order').browse(id).write({ x_currency_id: cur.CHF }));
        expect(message).toMatch(/No exchange rate for CHF on 2026-03-01\./);
        expect(await rows(id)).toEqual(before);
        expect((await root().model('x_sale_order').browse(id).read(['x_currency_id']))[0]!.x_currency_id).toBeFalsy();
      }, 120_000);
    });
  });

  describe('line taxes (#53)', () => {
    const taxOf = async (env: ReturnType<typeof root>, id: number) =>
      (await env.model('x_sale_order_line').browse(id).read(['x_tax_id', 'x_tax_rate', 'x_price_tax', 'x_tax_price_include']))[0]!;
    let vat7: number;
    let zero: number;
    let vat10: number;

    beforeAll(async () => {
      const env = root();
      const mk = async (name: string, amount: number) => (await env.model('x_tax').create({
        x_name: name, x_type_tax_use: 'sale', x_amount: amount, x_company_id: companyA,
      })).ids[0]!;
      vat7 = await mk('VAT 7 (#53)', 7);
      zero = await mk('VAT 0 (#53)', 0);
      vat10 = await mk('VAT 10 (#53)', 10);
    });

    it('treats a UI-filled product tax as automatic and follows later product changes', async () => {
      const env = root();
      const taxed = (await product(env, { name: 'T53 taxed A', company: companyA, price: 100, uom: unitA, tax: vat7 })).ids[0]!;
      const other = (await product(env, { name: 'T53 taxed B', company: companyA, price: 100, uom: unitA, tax: vat10 })).ids[0]!;
      const bare = (await product(env, { name: 'T53 untaxed C', company: companyA, price: 100, uom: unitA })).ids[0]!;
      // the form already sends x_tax_id = product tax on create
      const { env: sales, line } = await orderWithLine({ x_product_id: taxed, x_uom_id: unitA, x_qty: 1, x_tax_id: vat7 });
      expect(await taxOf(sales, line.id as number)).toMatchObject({ x_tax_id: vat7, x_tax_rate: 7 });
      const lines = sales.model('x_sale_order_line').browse(line.id as number);
      await lines.write({ x_product_id: other });
      expect(await taxOf(sales, line.id as number)).toMatchObject({ x_tax_id: vat10, x_tax_rate: 10, x_price_tax: 10 });
      await lines.write({ x_product_id: bare });
      expect(await taxOf(sales, line.id as number)).toMatchObject({ x_tax_id: null, x_tax_rate: 0, x_price_tax: 0 });
      await lines.write({ x_product_id: taxed });
      expect(await taxOf(sales, line.id as number)).toMatchObject({ x_tax_id: vat7, x_tax_rate: 7 });
    });

    it('keeps no tax when the user clears it, across qty, UoM and pricelist changes', async () => {
      const env = root();
      const taxed = (await product(env, { name: 'T53 clear', company: companyA, price: 100, uom: unitA, tax: vat7 })).ids[0]!;
      const { env: sales, line } = await orderWithLine({ x_product_id: taxed, x_uom_id: unitA, x_qty: 1 });
      expect(await taxOf(sales, line.id as number)).toMatchObject({ x_tax_id: vat7, x_tax_rate: 7, x_price_tax: 7 });
      const lines = sales.model('x_sale_order_line').browse(line.id as number);
      await lines.write({ x_tax_id: null });
      expect(await taxOf(sales, line.id as number)).toMatchObject({ x_tax_id: null, x_tax_rate: 0, x_price_tax: 0 });
      await lines.write({ x_qty: 3 });
      expect(await taxOf(sales, line.id as number)).toMatchObject({ x_tax_id: null, x_tax_rate: 0, x_price_tax: 0 });
      await lines.write({ x_uom_id: dozenA });
      expect(await taxOf(sales, line.id as number)).toMatchObject({ x_tax_id: null, x_tax_rate: 0, x_price_tax: 0 });
      const [orderRow] = await lines.read(['x_order_id']);
      const orderId = Array.isArray(orderRow!.x_order_id) ? orderRow!.x_order_id[0] as number : orderRow!.x_order_id as number;
      const [list] = (await env.model('x_pricelist').create({ x_name: 'T53 list', x_discount_percent: 5, x_company_id: companyA })).ids;
      await sales.model('x_sale_order').browse(orderId).write({ x_pricelist_id: list });
      expect(await taxOf(sales, line.id as number)).toMatchObject({ x_tax_id: null, x_tax_rate: 0, x_price_tax: 0 });
    });

    it('keeps a product line untaxed when created with x_tax_manual and no tax', async () => {
      const env = root();
      const taxed = (await product(env, { name: 'T53 manual none', company: companyA, price: 100, uom: unitA, tax: vat7 })).ids[0]!;
      const { env: sales, line } = await orderWithLine({ x_product_id: taxed, x_uom_id: unitA, x_qty: 1, x_tax_manual: true, x_tax_id: null });
      expect(await taxOf(sales, line.id as number)).toMatchObject({ x_tax_id: null, x_tax_rate: 0, x_price_tax: 0 });
      await sales.model('x_sale_order_line').browse(line.id as number).write({ x_qty: 2 });
      expect(await taxOf(sales, line.id as number)).toMatchObject({ x_tax_id: null, x_tax_rate: 0, x_price_tax: 0 });
    });

    it('keeps a different user-picked tax on a UI-created line and on a qty change', async () => {
      const env = root();
      const taxed = (await product(env, { name: 'T53 picked', company: companyA, price: 100, uom: unitA, tax: vat7 })).ids[0]!;
      const { env: sales, line } = await orderWithLine({ x_product_id: taxed, x_uom_id: unitA, x_qty: 1, x_tax_id: zero });
      expect(await taxOf(sales, line.id as number)).toMatchObject({ x_tax_id: zero, x_tax_rate: 0 });
      await sales.model('x_sale_order_line').browse(line.id as number).write({ x_qty: 2 });
      expect(await taxOf(sales, line.id as number)).toMatchObject({ x_tax_id: zero, x_tax_rate: 0 });
    });

    it('keeps the tax written together with a product change', async () => {
      const env = root();
      const a = (await product(env, { name: 'T53 same A', company: companyA, price: 100, uom: unitA, tax: vat7 })).ids[0]!;
      const b = (await product(env, { name: 'T53 same B', company: companyA, price: 100, uom: unitA, tax: vat10 })).ids[0]!;
      const { env: sales, line } = await orderWithLine({ x_product_id: a, x_uom_id: unitA, x_qty: 1 });
      const lines = sales.model('x_sale_order_line').browse(line.id as number);
      await lines.write({ x_product_id: b, x_tax_id: zero });
      expect(await taxOf(sales, line.id as number)).toMatchObject({ x_tax_id: zero, x_tax_rate: 0 });
      await lines.write({ x_qty: 5 });
      expect(await taxOf(sales, line.id as number)).toMatchObject({ x_tax_id: zero, x_tax_rate: 0 });
    });

    it('sets x_tax_manual through the real onchange: false on product, true when the tax is cleared', async () => {
      const env = root();
      const taxed = (await product(env, { name: 'T53 onchange', company: companyA, price: 100, uom: unitA, tax: vat7 })).ids[0]!;
      const model = env.model('x_sale_order_line');
      const onProduct = await model.onchange({ x_product_id: taxed }, 'x_product_id');
      expect(onProduct).toMatchObject({ x_tax_manual: false, x_tax_rate: 7 });
      expect(onProduct.x_tax_id).toBeTruthy();
      const cleared = await model.onchange({ ...onProduct, x_product_id: taxed, x_tax_id: null }, 'x_tax_id');
      expect(cleared).toMatchObject({ x_tax_manual: true, x_tax_rate: 0 });
      const picked = await model.onchange({ ...onProduct, x_product_id: taxed, x_tax_id: zero }, 'x_tax_id');
      expect(picked).toMatchObject({ x_tax_manual: true, x_tax_rate: 0 });
      const same = await model.onchange({ ...onProduct, x_tax_manual: true, x_product_id: taxed, x_tax_id: vat7 }, 'x_tax_id');
      expect(same.x_tax_manual).toBe(false);
      const noProduct = await model.onchange({ x_tax_id: vat7 }, 'x_tax_id');
      expect(noProduct).toMatchObject({ x_tax_manual: true, x_tax_rate: 7 });
    });

    it('creates an invoice with zero tax from a no-tax line', async () => {
      const env = root([companyA, companyB]);
      const taxed = (await product(env, { name: 'T53 invoice', company: companyA, price: 100, uom: unitA, tax: vat7 })).ids[0]!;
      const { env: sales, order, line } = await orderWithLine({ x_product_id: taxed, x_uom_id: unitA, x_qty: 2 });
      await sales.model('x_sale_order_line').browse(line.id as number).write({ x_tax_id: null });
      const orderId = order.ids[0]!;
      const actions = new ServerActionService(sales);
      await actions.run('th_sales.confirm', { model: 'x_sale_order', ids: [orderId] });
      await actions.run('th_sales.create_invoice', { model: 'x_sale_order', ids: [orderId] });
      const [inv] = await sales.model('x_sale_order').browse(orderId).read(['x_invoice_id']);
      const invoiceId = Array.isArray(inv!.x_invoice_id) ? inv!.x_invoice_id[0] as number : inv!.x_invoice_id as number;
      expect(invoiceId).toBeGreaterThan(0);
      const invLines = await sales.model('x_sale_invoice_line').searchRead([['x_invoice_id', '=', invoiceId]], ['x_tax_rate', 'x_tax_amount', 'x_subtotal', 'x_total']);
      expect(invLines).toHaveLength(1);
      expect(invLines[0]).toMatchObject({ x_tax_rate: 0, x_tax_amount: 0, x_subtotal: 200, x_total: 200 });
    });

    const flagsOf = async (env: ReturnType<typeof root>, id: number) => {
      const [row] = await env.model('x_sale_order_line').browse(id).read(['x_tax_id', 'x_tax_rate', 'x_price_tax', 'x_tax_manual', 'x_product_tax_auto']);
      return { tax: row!.x_tax_id ?? null, rate: row!.x_tax_rate, vat: row!.x_price_tax, manual: row!.x_tax_manual, auto: row!.x_product_tax_auto };
    };

    it('keeps the tax flags accurate whenever the written tax equals the product tax or not (#86 L1)', async () => {
      const env = root();
      const taxed = (await product(env, { name: 'T86 flags taxed', company: companyA, price: 100, uom: unitA, tax: vat7 })).ids[0]!;
      const bare = (await product(env, { name: 'T86 flags bare', company: companyA, price: 100, uom: unitA })).ids[0]!;
      const { env: sales, line } = await orderWithLine({ x_product_id: taxed, x_uom_id: unitA, x_qty: 1 });
      const id = line.id as number;
      const lines = sales.model('x_sale_order_line').browse(id);
      expect(await flagsOf(sales, id)).toEqual({ tax: vat7, rate: 7, vat: 7, manual: false, auto: true });
      // another tax: manual
      await lines.write({ x_tax_id: zero });
      expect(await flagsOf(sales, id)).toEqual({ tax: zero, rate: 0, vat: 0, manual: true, auto: false });
      // back to the product tax: automatic again, the money is the product tax either way
      await lines.write({ x_tax_id: vat7 });
      expect(await flagsOf(sales, id)).toEqual({ tax: vat7, rate: 7, vat: 7, manual: false, auto: true });
      // cleared on a taxed product: manual
      await lines.write({ x_tax_id: null });
      expect(await flagsOf(sales, id)).toEqual({ tax: null, rate: 0, vat: 0, manual: true, auto: false });
      await lines.write({ x_tax_id: vat10 });
      expect(await flagsOf(sales, id)).toEqual({ tax: vat10, rate: 10, vat: 10, manual: true, auto: false });
      // an automatic line follows the next product change
      await lines.write({ x_tax_id: vat7 });
      await lines.write({ x_product_id: bare });
      expect(await flagsOf(sales, id)).toEqual({ tax: null, rate: 0, vat: 0, manual: false, auto: true });
      // on a product without a tax, a tax is manual and clearing it is the product tax again
      await lines.write({ x_tax_id: vat10 });
      expect(await flagsOf(sales, id)).toEqual({ tax: vat10, rate: 10, vat: 10, manual: true, auto: false });
      await lines.write({ x_tax_id: null });
      expect(await flagsOf(sales, id)).toEqual({ tax: null, rate: 0, vat: 0, manual: false, auto: true });
      // a tax written together with a product change is compared with the new product
      await lines.write({ x_product_id: taxed, x_tax_id: vat7 });
      expect(await flagsOf(sales, id)).toEqual({ tax: vat7, rate: 7, vat: 7, manual: false, auto: true });
      await lines.write({ x_product_id: bare, x_tax_id: vat10 });
      expect(await flagsOf(sales, id)).toEqual({ tax: vat10, rate: 10, vat: 10, manual: true, auto: false });
      // a line without a product has no product tax to follow
      const { env: free, line: loose } = await orderWithLine({ x_name: 'service', x_uom_id: unitA, x_qty: 1, x_price_unit: 100, x_tax_id: vat7 });
      const looseLines = free.model('x_sale_order_line').browse(loose.id as number);
      expect(await flagsOf(free, loose.id as number)).toEqual({ tax: vat7, rate: 7, vat: 7, manual: true, auto: false });
      await looseLines.write({ x_tax_id: null });
      expect(await flagsOf(free, loose.id as number)).toEqual({ tax: null, rate: 0, vat: 0, manual: true, auto: false });
    });

    it('resets the tax on a product change for lines the 1.7.0 pack saved, and keeps them otherwise', async () => {
      const env = root();
      const a = (await product(env, { name: 'T86 legacy A', company: companyA, price: 100, uom: unitA, tax: vat7 })).ids[0]!;
      const b = (await product(env, { name: 'T86 legacy B', company: companyA, price: 100, uom: unitA, tax: vat10 })).ids[0]!;
      const bare = (await product(env, { name: 'T86 legacy bare', company: companyA, price: 100, uom: unitA })).ids[0]!;
      // 1.7.0 had no x_tax_manual (the column is empty after the upgrade) and kept x_product_tax_auto false when the form had filled the product tax
      const legacy = async (values: Record<string, unknown>) => {
        const { line } = await orderWithLine({ x_product_id: a, x_uom_id: unitA, x_qty: 1, ...values });
        await handle.driver.query({ text: 'UPDATE x_sale_order_line SET x_tax_manual = NULL, x_product_tax_auto = false WHERE id = $1', params: [line.id] });
        // a fresh env: the one that created the line has the old flags cached
        return { sales: handle.env({ uid: 1, companyIds: [companyA, companyB] }), id: line.id as number };
      };
      // the engine does not store false over an empty flag, so a legacy line that follows the product again may keep null: read it as false
      const falsyFlags = async (env: ReturnType<typeof root>, id: number) => {
        const flags = await flagsOf(env, id);
        return { ...flags, manual: !!flags.manual };
      };
      const filled = await legacy({});
      expect(await flagsOf(filled.sales, filled.id)).toMatchObject({ tax: vat7, manual: null, auto: false });
      await filled.sales.model('x_sale_order_line').browse(filled.id).write({ x_qty: 2 });
      expect(await flagsOf(filled.sales, filled.id)).toMatchObject({ tax: vat7, rate: 7, vat: 14 });
      await filled.sales.model('x_sale_order_line').browse(filled.id).write({ x_product_id: b });
      expect(await falsyFlags(filled.sales, filled.id)).toEqual({ tax: vat10, rate: 10, vat: 20, manual: false, auto: true });
      await filled.sales.model('x_sale_order_line').browse(filled.id).write({ x_product_id: bare });
      expect(await falsyFlags(filled.sales, filled.id)).toEqual({ tax: null, rate: 0, vat: 0, manual: false, auto: true });

      // a tax the user cleared in 1.7.0 stays cleared until the product changes
      const cleared = await legacy({ x_tax_manual: true, x_tax_id: null });
      expect(await flagsOf(cleared.sales, cleared.id)).toMatchObject({ tax: null, manual: null, auto: false });
      await cleared.sales.model('x_sale_order_line').browse(cleared.id).write({ x_qty: 3 });
      expect(await flagsOf(cleared.sales, cleared.id)).toMatchObject({ tax: null, rate: 0, vat: 0 });
      await cleared.sales.model('x_sale_order_line').browse(cleared.id).write({ x_product_id: b });
      expect(await falsyFlags(cleared.sales, cleared.id)).toEqual({ tax: vat10, rate: 10, vat: 30, manual: false, auto: true });
    });

    it('applies the product tax when x_tax_id is null on create without x_tax_manual (the documented limit)', async () => {
      const env = root();
      const taxed = (await product(env, { name: 'T86 null create', company: companyA, price: 100, uom: unitA, tax: vat7 })).ids[0]!;
      const { env: sales, line } = await orderWithLine({ x_product_id: taxed, x_uom_id: unitA, x_qty: 1, x_tax_id: null });
      expect(await flagsOf(sales, line.id as number)).toEqual({ tax: vat7, rate: 7, vat: 7, manual: false, auto: true });
      // with x_tax_manual the same value means "no tax"
      const { env: kept, line: none } = await orderWithLine({ x_product_id: taxed, x_uom_id: unitA, x_qty: 1, x_tax_id: null, x_tax_manual: true });
      expect(await flagsOf(kept, none.id as number)).toEqual({ tax: null, rate: 0, vat: 0, manual: true, auto: false });
    });

    it('keeps a cleared tax for a sales user on a sent order, through a reprice, until the product changes', async () => {
      const admin = root([companyA, companyB]);
      const [salesGroup] = (await admin.model('res.groups').search([['code', '=', 'th_sales.user']])).ids;
      const [user] = (await admin.model('res.users').create({
        name: 'T86 seller', login: `t86_seller_${Date.now()}@example.test`, company_id: companyA,
        company_ids: [companyA], group_ids: salesGroup ? [salesGroup] : [],
      })).ids;
      const a = (await product(admin, { name: 'T86 sent A', company: companyA, price: 100, uom: unitA, tax: vat7 })).ids[0]!;
      const b = (await product(admin, { name: 'T86 sent B', company: companyA, price: 100, uom: unitA, tax: vat10 })).ids[0]!;
      const [list] = (await admin.model('x_pricelist').create({ x_name: 'T86 sent list', x_discount_percent: 5, x_company_id: companyA })).ids;
      const sales = handle.env({ uid: user!, companyIds: [companyA] });
      const [orderId] = (await sales.model('x_sale_order').create({
        x_partner_id: partner, x_user_id: user, x_company_id: companyA,
        x_line_ids: [{ op: 'create', values: { x_name: '', x_product_id: a, x_uom_id: unitA, x_qty: 1, x_company_id: companyA } }],
      })).ids;
      const [lineId] = (await sales.model('x_sale_order_line').search([['x_order_id', '=', orderId]])).ids as [number];
      await sales.model('x_sale_order_line').browse(lineId).write({ x_tax_id: null });
      expect(await flagsOf(sales, lineId)).toEqual({ tax: null, rate: 0, vat: 0, manual: true, auto: false });
      // the pack has no transition into 'sent', so the fixture sets it directly
      await handle.driver.query({ text: "UPDATE x_sale_order SET x_state = 'sent' WHERE id = $1", params: [orderId] });
      await sales.model('x_sale_order').browse(orderId!).write({ x_pricelist_id: list });
      expect((await sales.model('x_sale_order_line').browse(lineId).read(['x_discount']))[0]).toMatchObject({ x_discount: 5 });
      expect(await flagsOf(sales, lineId)).toEqual({ tax: null, rate: 0, vat: 0, manual: true, auto: false });
      await sales.model('x_sale_order_line').browse(lineId).write({ x_product_id: b });
      expect(await flagsOf(sales, lineId)).toEqual({ tax: vat10, rate: 10, vat: 9.5, manual: false, auto: true });
    });
  });

  describe('bulk repricing (#80)', () => {
    const rejection = async (promise: Promise<unknown>) => promise.then(() => 'accepted', (err: unknown) => (err as Error).message);
    const idOf = (v: unknown) => (Array.isArray(v) ? v[0] : v) as number;
    let prods: number[];
    let list: number;
    let big: number;
    let bigCount = 0;
    const BIG = 200;
    // line i: product i % 5, quantity 1 + i % 3; every 10th line has a typed price, the next one a typed discount
    const spec = (i: number, products: number[], company = companyA) => ({
      x_name: '', x_product_id: products[i % products.length], x_uom_id: unitA, x_qty: 1 + (i % 3), x_company_id: company,
      ...(i % 10 === 0 ? { x_price_unit: 77 } : {}), ...(i % 10 === 1 ? { x_discount: 12.5 } : {}),
    });
    // the same lines as spec(), for seedLines
    const seed = (i: number, products: number[]): SeedLine => ({
      productId: products[i % products.length]!, qty: 1 + (i % 3),
      ...(i % 10 === 0 ? { price: 77 } : {}), ...(i % 10 === 1 ? { discount: 12.5 } : {}),
    });
    const addLines = async (env: ReturnType<typeof root>, orderId: number, from: number, to: number, products: number[]) => {
      for (let at = from; at < to; at += 20) {
        await env.model('x_sale_order_line').create(Array.from({ length: Math.min(20, to - at) }, (_, j) => ({ ...spec(at + j, products), x_order_id: orderId })));
      }
    };
    const newOrder = async (env = root(), seller = defaultUser) => (await env.model('x_sale_order').create({
      x_partner_id: partner, x_user_id: seller, x_company_id: companyA,
    })).ids[0]!;
    // index = creation order of the line; expectation with the pricelist (rule P0 fixed 50, P1 20%, others the list default 10%)
    const expected = (i: number, withList: boolean) => {
      const p = i % 5;
      const base = 100 + p;
      const manualPrice = i % 10 === 0;
      const manualDiscount = i % 10 === 1;
      if (!withList) return { price: manualPrice ? 77 : base, discount: manualDiscount ? 12.5 : 0 };
      const price = manualPrice ? 77 : p === 0 ? 50 : base;
      const discount = manualDiscount ? 12.5 : p === 0 ? 0 : p === 1 ? 20 : 10;
      return { price, discount };
    };
    const orderLines = async (env: ReturnType<typeof root>, orderId: number) =>
      env.model('x_sale_order_line').searchRead([['x_order_id', '=', orderId]], ['id', 'x_price_unit', 'x_discount', 'x_synced', 'x_price_subtotal', 'x_price_tax'], { order: 'id asc' });

    beforeAll(async () => {
      const env = root();
      prods = [];
      for (let i = 0; i < 5; i++) prods.push((await product(env, { name: 'T80 p' + i, company: companyA, price: 100 + i, uom: unitA, tax: vat7A })).ids[0]!);
      [list] = (await env.model('x_pricelist').create({ x_name: 'T80 list', x_discount_percent: 10, x_company_id: companyA })).ids;
      await env.model('x_pricelist_item').create({ x_pricelist_id: list, x_product_id: prods[0], x_min_qty: 1, x_compute_price: 'fixed', x_fixed_price: 50, x_company_id: companyA });
      await env.model('x_pricelist_item').create({ x_pricelist_id: list, x_product_id: prods[1], x_min_qty: 1, x_compute_price: 'percentage', x_percent_discount: 20, x_company_id: companyA });
      big = await newOrder(env);
      await seedLines(handle.driver, big, companyA, Array.from({ length: BIG }, (_, i) => seed(i, prods)));
      bigCount = BIG;
    }, 300_000);

    it('reprices a 200-line order in one pricelist change and keeps typed prices and discounts', async () => {
      const env = root();
      const before = await orderLines(env, big);
      expect(before).toHaveLength(BIG);
      before.forEach((l, i) => expect(l).toMatchObject({ x_price_unit: expected(i, false).price, x_discount: expected(i, false).discount }));
      await env.model('x_sale_order').browse(big).write({ x_pricelist_id: list });
      const after = await orderLines(env, big);
      after.forEach((l, i) => expect(l, 'line ' + i).toMatchObject({ x_price_unit: expected(i, true).price, x_discount: expected(i, true).discount }));
      expect(after.every((l) => l.x_synced === true)).toBe(true);
      const [order] = await env.model('x_sale_order').browse(big).read(['x_amount_untaxed', 'x_amount_tax', 'x_amount_total']);
      const sum = (key: string) => round2(after.reduce((total, l) => total + (l[key] as number), 0));
      expect(order!.x_amount_untaxed).toBeCloseTo(sum('x_price_subtotal'), 2);
      expect(order!.x_amount_tax).toBeCloseTo(sum('x_price_tax'), 2);
      expect(order!.x_amount_total).toBeCloseTo(round2((order!.x_amount_untaxed as number) + (order!.x_amount_tax as number)), 2);
      const exact = after.reduce((total, l, i) => total + round2((1 + (i % 3)) * expected(i, true).price * (1 - expected(i, true).discount / 100)), 0);
      expect(order!.x_amount_untaxed).toBeCloseTo(round2(exact), 1);
      // and back: the pricelist is cleared, typed values stay
      await env.model('x_sale_order').browse(big).write({ x_pricelist_id: null });
      (await orderLines(env, big)).forEach((l, i) => expect(l, 'back ' + i).toMatchObject({ x_price_unit: expected(i, false).price, x_discount: expected(i, false).discount }));
    });

    it('refuses more lines than the cap with a clear bilingual error and changes nothing', async () => {
      const env = root();
      await seedLines(handle.driver, big, companyA, Array.from({ length: 5 }, (_, j) => seed(bigCount + j, prods)));
      bigCount += 5;
      const snapshot = await orderLines(env, big);
      const message = await rejection(env.model('x_sale_order').browse(big).write({ x_pricelist_id: list }));
      expect(message).toMatch(/Cannot reprice 205 lines/);
      expect(message).toMatch(/maximum 200/);
      expect(message).toMatch(/ไม่สามารถคำนวณราคาใหม่ 205 รายการ/);
      expect(message).toMatch(/สูงสุด 200/);
      expect(message).toMatch(/pricelist, currency or date/);
      expect(message).toMatch(/รายการราคา สกุลเงิน หรือวันที่/);
      const [order] = await env.model('x_sale_order').browse(big).read(['x_pricelist_id']);
      expect(order!.x_pricelist_id).toBeFalsy();
      expect(await orderLines(env, big)).toEqual(snapshot);
    }, 120_000);

    it('refuses lines that use too many different products before writing anything', async () => {
      const env = root();
      // 200 lines is the cap itself, so the line count passes; 4 x 200 + 150 products = 950 rows is over the budget of 940 and only the row guard refuses
      const many = (await env.model('x_product').create(Array.from({ length: 150 }, (_, i) => ({
        x_name: 'T80 many ' + i, x_list_price: 10, x_uom_id: unitA, x_tax_id: vat7A, x_company_id: companyA,
      })))).ids;
      const order = await newOrder(env);
      await seedLines(handle.driver, order, companyA, Array.from({ length: 200 }, (_, i) => ({ productId: many[i % 150]! })));
      const before = await orderLines(env, order);
      expect(before).toHaveLength(200);
      const message = await rejection(env.model('x_sale_order').browse(order).write({ x_pricelist_id: list }));
      expect(message).toMatch(/Cannot reprice 200 lines with 150 different products/);
      expect(message).toMatch(/ไม่สามารถคำนวณราคาใหม่ 200 รายการ/);
      expect((await env.model('x_sale_order').browse(order).read(['x_pricelist_id']))[0]!.x_pricelist_id).toBeFalsy();
      expect(await orderLines(env, order)).toEqual(before);
    });

    it('reprices for a sales user without elevation, with manual lines respected', async () => {
      const admin = root([companyA, companyB]);
      const [salesGroup] = (await admin.model('res.groups').search([['code', '=', 'th_sales.user']])).ids;
      const [user] = (await admin.model('res.users').create({
        name: 'T80 seller', login: `t80_seller_${Date.now()}@example.test`, company_id: companyA,
        company_ids: [companyA], group_ids: salesGroup ? [salesGroup] : [],
      })).ids;
      const sales = handle.env({ uid: user!, companyIds: [companyA] });
      const order = await newOrder(sales, user!);
      await addLines(sales, order, 0, 40, prods);
      await sales.model('x_sale_order').browse(order).write({ x_pricelist_id: list });
      (await orderLines(sales, order)).forEach((l, i) => expect(l, 'line ' + i).toMatchObject({ x_price_unit: expected(i, true).price, x_discount: expected(i, true).discount }));
    }, 120_000);

    it('reprices draft and sent orders in one write and leaves sale and cancelled orders alone', async () => {
      const env = root();
      const ids: Record<string, number> = {};
      for (const state of ['draft', 'sent', 'sale', 'cancel']) {
        ids[state] = await newOrder(env);
        await addLines(env, ids[state]!, 0, 8, prods);
      }
      await handle.driver.query({ text: "UPDATE x_sale_order SET x_state = 'sent' WHERE id = $1", params: [ids.sent] });
      await new ServerActionService(env).run('th_sales.confirm', { model: 'x_sale_order', ids: [ids.sale!] });
      await new ServerActionService(env).run('th_sales.cancel', { model: 'x_sale_order', ids: [ids.cancel!] });
      // a confirmed order is locked by the engine, so the write itself is refused and nothing changes
      expect(await rejection(env.model('x_sale_order').browse(ids.sale!).write({ x_pricelist_id: list }))).toMatch(/locked in state 'sale'/);
      await env.model('x_sale_order').browse([ids.draft!, ids.sent!, ids.cancel!]).write({ x_pricelist_id: list });
      for (const [state, id] of Object.entries(ids)) {
        const repriced = state === 'draft' || state === 'sent';
        (await orderLines(env, id)).forEach((l, i) => expect(l, state + ' ' + i).toMatchObject({ x_price_unit: expected(i, repriced).price, x_discount: expected(i, repriced).discount }));
      }
    }, 120_000);

    it('reprices two orders written together', async () => {
      const env = root();
      const first = await newOrder(env);
      const second = await newOrder(env);
      await addLines(env, first, 0, 20, prods);
      await addLines(env, second, 0, 20, prods);
      await env.model('x_sale_order').browse([first, second]).write({ x_pricelist_id: list });
      for (const id of [first, second]) {
        const rows = await orderLines(env, id);
        rows.forEach((l, i) => expect(l, 'order ' + id + ' line ' + i).toMatchObject({ x_price_unit: expected(i, true).price, x_discount: expected(i, true).discount }));
        expect(rows.every((l) => l.x_synced === true)).toBe(true);
      }
    }, 120_000);

    it('keeps cleared and user-picked taxes and fully typed lines through a reprice', async () => {
      const env = root();
      const [tax3] = (await env.model('x_tax').create({ x_name: 'T80 VAT 3', x_type_tax_use: 'sale', x_amount: 3, x_company_id: companyA })).ids;
      const [taxed] = (await product(env, { name: 'T80 taxed', company: companyA, price: 200, uom: unitA, tax: vat7A })).ids;
      const line = (values: Record<string, unknown>) => ({ op: 'create', values: { x_name: '', x_product_id: taxed, x_uom_id: unitA, x_qty: 1, x_company_id: companyA, ...values } });
      const [id] = (await env.model('x_sale_order').create({
        x_partner_id: partner, x_user_id: defaultUser, x_company_id: companyA,
        x_line_ids: [line({}), line({ x_tax_manual: true, x_tax_id: null }), line({ x_tax_id: tax3 }), line({ x_price_unit: 77, x_discount: 12.5 })],
      })).ids;
      const read = async () => env.model('x_sale_order_line').searchRead([['x_order_id', '=', id]], ['x_tax_id', 'x_tax_manual', 'x_price_unit', 'x_discount', 'x_synced'], { order: 'id asc' });
      const before = await read();
      await env.model('x_sale_order').browse(id!).write({ x_pricelist_id: list });
      const after = await read();
      expect(after.map((l) => idOf(l.x_tax_id) || null)).toEqual([vat7A, null, tax3, vat7A]);
      expect(after.map((l) => l.x_tax_manual)).toEqual([false, true, true, false]);
      expect(after.map((l) => [l.x_price_unit, l.x_discount])).toEqual([[200, 10], [200, 10], [200, 10], [77, 12.5]]);
      expect(after.every((l) => l.x_synced === true)).toBe(true);
      expect(before.map((l) => idOf(l.x_tax_id) || null)).toEqual([vat7A, null, tax3, vat7A]);
    }, 120_000);

    it('seeds lines in the state the engine leaves after line_sync', async () => {
      const env = root();
      const created = await newOrder(env);
      const seeded = await newOrder(env);
      await addLines(env, created, 0, 12, prods);
      await seedLines(handle.driver, seeded, companyA, Array.from({ length: 12 }, (_, i) => seed(i, prods)));
      // a product without a tax (the flag is still automatic) and a non-unit UoM (the price is converted)
      const [bare] = (await product(env, { name: 'T86 parity bare', company: companyA, price: 33, uom: unitA })).ids;
      await env.model('x_sale_order_line').create([
        { x_order_id: created, x_name: '', x_product_id: bare, x_uom_id: unitA, x_qty: 1, x_company_id: companyA },
        { x_order_id: created, x_name: '', x_product_id: prods[2], x_uom_id: dozenA, x_qty: 2, x_company_id: companyA },
      ]);
      await seedLines(handle.driver, seeded, companyA, [{ productId: bare! }, { productId: prods[2]!, uomId: dozenA, qty: 2 }]);
      const dump = async (orderId: number) => (await handle.driver.query<Record<string, unknown>>({
        text: 'SELECT * FROM x_sale_order_line WHERE x_order_id = $1 ORDER BY id', params: [orderId],
      })).map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => !['id', 'x_order_id', 'create_date', 'write_date', 'create_uid', 'write_uid'].includes(key))));
      expect(await dump(seeded)).toEqual(await dump(created));
      const [a] = await env.model('x_sale_order').browse(created).read(['x_amount_untaxed', 'x_amount_tax']);
      await env.model('x_sale_order').browse(seeded).write({ x_pricelist_id: list });
      await env.model('x_sale_order').browse(seeded).write({ x_pricelist_id: null });
      const [b] = await env.model('x_sale_order').browse(seeded).read(['x_amount_untaxed', 'x_amount_tax']);
      expect({ ...b, id: 0 }).toEqual({ ...a, id: 0 });
    });

    it('refuses new lines created together that would need too many different writes (line_create)', async () => {
      const env = root();
      const order = await newOrder(env);
      // 80 typed prices on one product: 80 different snapshots, and 80 lines allow 21 writes
      const message = await rejection(env.model('x_sale_order_line').create(Array.from({ length: 80 }, (_, i) => ({
        x_order_id: order, x_name: '', x_product_id: prods[0], x_uom_id: unitA, x_qty: 1, x_company_id: companyA, x_price_unit: 200 + i,
      }))));
      expect(message).toMatch(/80 different changes, maximum 21/);
      expect(message).toMatch(/แบบ สูงสุด 21/);
      expect(await orderLines(env, order)).toEqual([]);
    });

    it('refuses an edit of many lines that would need too many different writes (line_change), and allows a smaller one', async () => {
      const env = root();
      const items = (await env.model('x_product').create(Array.from({ length: 80 }, (_, i) => ({
        x_name: 'T86 change ' + i, x_list_price: 100 + i, x_uom_id: unitA, x_company_id: companyA,
      })))).ids;
      const order = await newOrder(env);
      await seedLines(handle.driver, order, companyA, items.map((productId) => ({ productId })));
      const before = await orderLines(env, order);
      const ids = before.map((l) => l.id as number);
      // every product has its own price, so the dozen price of each line is a different write
      const message = await rejection(env.model('x_sale_order_line').browse(ids).write({ x_uom_id: dozenA }));
      expect(message).toMatch(/80 different changes, maximum 21/);
      expect(await orderLines(env, order)).toEqual(before);
      await env.model('x_sale_order_line').browse(ids.slice(0, 10)).write({ x_uom_id: dozenA });
      const after = await orderLines(env, order);
      after.slice(0, 10).forEach((l, i) => expect(l.x_price_unit, 'line ' + i).toBe((100 + i) * 12));
      expect(after.slice(10)).toEqual(before.slice(10));
    });

    it('does not count lines with a typed price and discount: 250 of them and 10 automatic lines reprice', async () => {
      const env = root();
      const order = await newOrder(env);
      await seedLines(handle.driver, order, companyA, Array.from({ length: 260 }, (_, i) => (i < 250
        ? { productId: prods[i % 5]!, price: 60 + (i % 7), discount: 2 + (i % 4) }
        : { productId: prods[i % 5]!, qty: 1 + (i % 3) })));
      const before = await orderLines(env, order);
      expect(before).toHaveLength(260);
      await env.model('x_sale_order').browse(order).write({ x_pricelist_id: list });
      const after = await orderLines(env, order);
      expect(after.slice(0, 250)).toEqual(before.slice(0, 250));
      after.slice(250).forEach((l, k) => {
        const p = (250 + k) % 5;
        expect(l, 'line ' + (250 + k)).toMatchObject({ x_price_unit: p === 0 ? 50 : 100 + p, x_discount: p === 0 ? 0 : p === 1 ? 20 : 10 });
      });
      const [row] = await env.model('x_sale_order').browse(order).read(['x_amount_untaxed', 'x_amount_tax']);
      const sum = (key: string) => round2(after.reduce((total, l) => total + (l[key] as number), 0));
      expect(row!.x_amount_untaxed).toBeCloseTo(sum('x_price_subtotal'), 2);
      expect(row!.x_amount_tax).toBeCloseTo(sum('x_price_tax'), 2);
    });

    describe('dense pricelists', () => {
      let denseList: number;
      let denseOrder: number;

      beforeAll(async () => {
        const env = root();
        const many = (await env.model('x_product').create(Array.from({ length: 60 }, (_, i) => ({
          x_name: 'D80 p' + i, x_list_price: 500, x_uom_id: unitA, x_tax_id: vat7A, x_company_id: companyA,
        })))).ids;
        [denseList] = (await env.model('x_pricelist').create({ x_name: 'D80 list', x_company_id: companyA })).ids as [number];
        // 60 products x 10 quantity tiers = 600 rules; tier t costs 200 - 10 t
        await env.model('x_pricelist_item').create(many.flatMap((p) => Array.from({ length: 10 }, (_, k) => ({
          x_pricelist_id: denseList, x_product_id: p, x_min_qty: k + 1, x_compute_price: 'fixed', x_fixed_price: 200 - 10 * (k + 1), x_company_id: companyA,
        }))));
        denseOrder = await newOrder(env);
        await seedLines(handle.driver, denseOrder, companyA, Array.from({ length: 100 }, (_, i) => ({ productId: many[i % 60]!, qty: 1 + (i % 3) })));
      }, 300_000);

      it('reads only the tiers that can apply, so 100 lines on 60 products with 10 tiers each still reprice', async () => {
        const env = root();
        await env.model('x_sale_order').browse(denseOrder).write({ x_pricelist_id: denseList });
        (await orderLines(env, denseOrder)).forEach((l, i) => expect(l.x_price_unit, 'line ' + i).toBe(200 - 10 * (1 + (i % 3))));
      }, 120_000);

      it('says so clearly when the tiers that can apply are still too many for one call', async () => {
        const env = root();
        await env.model('x_sale_order').browse(denseOrder).write({ x_pricelist_id: null });
        const [first] = (await env.model('x_sale_order_line').search([['x_order_id', '=', denseOrder]], { order: 'id asc', limit: 1 })).ids;
        await env.model('x_sale_order_line').browse(first!).write({ x_qty: 10 });
        const before = await orderLines(env, denseOrder);
        const message = await rejection(env.model('x_sale_order').browse(denseOrder).write({ x_pricelist_id: denseList }));
        expect(message).toMatch(/Too many pricelist rules/);
        expect(message).toMatch(/กฎรายการราคา/);
        expect(await orderLines(env, denseOrder)).toEqual(before);
        expect((await env.model('x_sale_order').browse(denseOrder).read(['x_pricelist_id']))[0]!.x_pricelist_id).toBeFalsy();
      }, 120_000);
    });

    it('syncs each line once: no second line_sync after create, edit or reprice', async () => {
      const env = root();
      const order = await newOrder(env);
      const run = vi.spyOn(ServerActionService.prototype, 'run');
      const count = (key: string) => run.mock.calls.filter((call) => call[0] === key).length;
      try {
        const [line] = (await env.model('x_sale_order_line').create({ ...spec(2, prods), x_order_id: order })).ids;
        expect(count('th_sales.line_sync')).toBe(1);
        expect((await env.model('x_sale_order_line').browse(line!).read(['x_price_unit']))[0]).toMatchObject({ x_price_unit: 102 });
        run.mockClear();
        await env.model('x_sale_order_line').browse(line!).write({ x_qty: 4 });
        expect(count('th_sales.line_sync')).toBe(1);
        run.mockClear();
        await env.model('x_sale_order').browse(order).write({ x_pricelist_id: list });
        expect(count('th_sales.order_reprice_lines')).toBe(1);
        expect(count('th_sales.line_sync')).toBe(0);
        expect((await env.model('x_sale_order_line').browse(line!).read(['x_price_unit', 'x_discount']))[0]).toMatchObject({ x_price_unit: 102, x_discount: 10 });
        // a user edit afterwards still re-syncs (the line is flagged synced again)
        run.mockClear();
        await env.model('x_sale_order_line').browse(line!).write({ x_product_id: prods[0] });
        expect(count('th_sales.line_sync')).toBe(1);
        expect((await env.model('x_sale_order_line').browse(line!).read(['x_price_unit', 'x_discount']))[0]).toMatchObject({ x_price_unit: 50, x_discount: 0 });
      } finally {
        run.mockRestore();
      }
    });
  });
});

describe('Thailand sales pack upgrade from 1.8.1 (#82, #86)', { timeout: 60_000 }, () => {
  const upgradeTenant = `th_sales_upgrade_${process.pid}`;
  let upEngine: EngineService;
  let upHandle: TenantHandle;

  beforeAll(async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('SAMUD_DB', 'pglite');
    vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
    vi.stubEnv('SAMUD_TENANTS', upgradeTenant);
    vi.stubEnv('SAMUD_MODULES', 'base');
    upEngine = new EngineService();
    upHandle = await upEngine.tenant(upgradeTenant);
  }, 120_000);

  afterAll(async () => {
    await upEngine?.onApplicationShutdown();
    vi.unstubAllEnvs();
  });

  it('adds the nullable currency column to a tenant at 1.8.1 and keeps its invoices valid', async () => {
    const env = upHandle.env({ uid: 1 });
    const [company] = (await env.model('res.company').search([], { limit: 1, order: 'id' })).ids;
    const packs = new PacksService();
    const fresh = async () => upHandle.env({ uid: 1 });
    for (const name of ['th_accounting', 'th_product', 'th_inventory']) await packs.apply(upHandle, fresh, await packs.load(name), { company: company! });
    // The 1.8.1 pack: same steps, without the invoice currency field.
    const current = await packs.load('th_sales');
    expect(current.version).toBe('1.14.4');
    const old = structuredClone(current) as typeof current;
    const isField = (step: unknown) => {
      const field = (step as { record?: unknown; field?: { model?: string; name?: string } }).field;
      return field?.model === 'x_sale_invoice' && field.name === 'x_currency_id';
    };
    const steps = (old as unknown as { steps: unknown[] }).steps;
    expect(steps.filter(isField)).toHaveLength(1);
    (old as unknown as { steps: unknown[] }).steps = steps.filter((step) => !isField(step));
    // ... and without the field in the two invoice views
    const dropField = (node: { tag?: string; attrs?: { name?: string }; children?: unknown[] }): void => {
      node.children = (node.children ?? []).filter((c) => !((c as { tag?: string; attrs?: { name?: string } }).tag === 'field' && (c as { attrs?: { name?: string } }).attrs?.name === 'x_currency_id'));
      for (const child of node.children) dropField(child as never);
    };
    let strippedViews = 0;
    for (const step of (old as unknown as { steps: { view?: { id: string; model: string; arch: never } }[] }).steps) {
      if (step.view?.model === 'x_sale_invoice') { dropField(step.view.arch); strippedViews += 1; }
    }
    expect(strippedViews).toBe(2);
    // ... and with the 1.8.2 tax code in line_sync (a tax written over the line's tax was always marked manual)
    const syncAction = (old as unknown as { steps: { record?: { id: string; values: { code: string } } }[] }).steps.find((s) => s.record?.id === 'action_line_sync')!.record!;
    const flagged = 'taxManual = !product || taxId !== prodTaxId;\n    auto = !taxManual;';
    expect(syncAction.values.code).toContain(flagged);
    syncAction.values.code = syncAction.values.code.replace(flagged, 'auto = false;\n    taxManual = true;');
    old.version = '1.8.1';
    await packs.apply(upHandle, fresh, old, { company: company! });
    const columns = () => upHandle.driver.query<{ name: string }>({ text: "SELECT name FROM nx_field WHERE model = 'x_sale_invoice' AND name = 'x_currency_id'", params: [] });
    expect(await columns()).toHaveLength(0);

    // An invoice that exists before the upgrade
    const [partner] = (await env.model('res.partner').create({ name: 'Upgrade buyer' })).ids;
    const [user] = (await env.model('res.users').search([], { limit: 1 })).ids;
    const [order] = (await env.model('x_sale_order').create({ x_partner_id: partner, x_user_id: user, x_company_id: company })).ids;
    const [invoice] = (await env.model('x_sale_invoice').create({ x_name: 'INV/OLD', x_order_id: order, x_partner_id: partner, x_company_id: company })).ids;

    // A taxed line saved by the old pack: its tax was set back to the product tax, which the old code flagged as manual
    const [oldUnit] = (await env.model('x_uom').search([['x_company_id', '=', company], ['x_name', '=', 'Units']])).ids;
    const makeTax = async (name: string, amount: number) => (await env.model('x_tax').create({ x_name: name, x_type_tax_use: 'sale', x_amount: amount, x_company_id: company })).ids[0]!;
    const up7 = await makeTax('Upgrade VAT 7', 7);
    const up10 = await makeTax('Upgrade VAT 10', 10);
    const [taxedItem] = (await env.model('x_product').create({ x_name: 'Upgrade taxed', x_list_price: 100, x_uom_id: oldUnit, x_tax_id: up7, x_company_id: company })).ids;
    const [taxOrder] = (await env.model('x_sale_order').create({
      x_partner_id: partner, x_user_id: user, x_company_id: company,
      x_line_ids: [{ op: 'create', values: { x_name: '', x_product_id: taxedItem, x_uom_id: oldUnit, x_qty: 1, x_company_id: company } }],
    })).ids;
    const [taxLineId] = (await env.model('x_sale_order_line').search([['x_order_id', '=', taxOrder]])).ids as [number];
    const taxLine = env.model('x_sale_order_line').browse(taxLineId);
    const taxFlags = async () => {
      const [r] = await taxLine.read(['x_tax_id', 'x_tax_rate', 'x_price_tax', 'x_tax_manual', 'x_product_tax_auto']);
      return { tax: r!.x_tax_id, rate: r!.x_tax_rate, vat: r!.x_price_tax, manual: r!.x_tax_manual, auto: r!.x_product_tax_auto };
    };
    await taxLine.write({ x_tax_id: up10 });
    await taxLine.write({ x_tax_id: up7 });
    const stale = { tax: up7, rate: 7, vat: 7, manual: true, auto: false };
    expect(await taxFlags()).toEqual(stale);

    // Upgrade to the current pack
    await packs.apply(upHandle, fresh, current, { company: company! });
    // the line keeps its values, and the next tax edit flags it accurately (the money is the same)
    expect(await taxFlags()).toEqual(stale);
    await taxLine.write({ x_tax_id: up10 });
    expect(await taxFlags()).toEqual({ tax: up10, rate: 10, vat: 10, manual: true, auto: false });
    await taxLine.write({ x_tax_id: up7 });
    expect(await taxFlags()).toEqual({ tax: up7, rate: 7, vat: 7, manual: false, auto: true });
    expect(await columns()).toHaveLength(1);
    const [field] = await upHandle.driver.query<{ required: boolean }>({ text: "SELECT required FROM nx_field WHERE model = 'x_sale_invoice' AND name = 'x_currency_id'", params: [] });
    expect(field!.required).toBe(false);
    const [row] = await env.model('x_sale_invoice').browse(invoice!).read(['x_name', 'x_currency_id']);
    expect(row).toMatchObject({ x_name: 'INV/OLD' });
    expect(row!.x_currency_id).toBeFalsy();
    // the views show the field again after the upgrade
    const views = await invoiceViewFields(upHandle.driver);
    expect(views.list).toContain('x_currency_id');
    expect(views.form).toContain('x_currency_id');
    // a new order created after the upgrade gets its invoice currency
    const [unit] = (await env.model('x_uom').search([['x_company_id', '=', company], ['x_name', '=', 'Units']])).ids;
    const [item] = (await env.model('x_product').create({ x_name: 'Upgrade item', x_list_price: 50, x_uom_id: unit, x_company_id: company })).ids;
    const [fresh1] = (await env.model('x_sale_order').create({
      x_partner_id: partner, x_user_id: user, x_company_id: company,
      x_line_ids: [{ op: 'create', values: { x_name: '', x_product_id: item, x_uom_id: unit, x_qty: 2, x_company_id: company } }],
    })).ids;
    const actions = new ServerActionService(env);
    await actions.run('th_sales.confirm', { model: 'x_sale_order', ids: [fresh1] });
    await actions.run('th_sales.create_invoice', { model: 'x_sale_order', ids: [fresh1] });
    const [linked] = await env.model('x_sale_order').browse(fresh1!).read(['x_invoice_id']);
    const newInvoice = (Array.isArray(linked!.x_invoice_id) ? linked!.x_invoice_id[0] : linked!.x_invoice_id) as number;
    const [companyRow] = await env.model('res.company').browse(company!).read(['currency_id']);
    const [created] = await env.model('x_sale_invoice').browse(newInvoice).read(['x_currency_id', 'x_amount_total']);
    const asId = (v: unknown) => (Array.isArray(v) ? v[0] : v);
    expect(asId(companyRow!.currency_id)).toBeTruthy();
    expect(asId(created!.x_currency_id)).toBe(asId(companyRow!.currency_id));
    expect(created!.x_amount_total).toBe(100);
    // the old row is still valid: it can still be edited without a currency
    await env.model('x_sale_invoice').browse(invoice!).write({ x_name: 'INV/OLD-2' });
    expect((await env.model('x_sale_invoice').browse(invoice!).read(['x_name']))[0]).toMatchObject({ x_name: 'INV/OLD-2' });
  }, 240_000);
});
