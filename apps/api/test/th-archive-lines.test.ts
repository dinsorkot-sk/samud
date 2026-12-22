import 'reflect-metadata';
import { ServerActionService, type Env } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ArchiveFixture, bootArchiveTenant, idOf } from './archive-fixture';

/**
 * #52 archive flag: what archived products, taxes, units and pricelists do to existing and new documents of th_sales
 * and th_purchasing. Every expectation is a value (price, tax, ids, messages), never a duration.
 */
const TENANT = `th_archive_lines_${process.pid}`;

let fx: ArchiveFixture;
let cid: number;
let partner: number;
let salesUid: number;
let salesEnv: Env;
let unitId: number;
let usdId: number;
let thbId: number;
let seq = 0;

// a fresh environment per call: a shared one keeps records it read before an automation changed them
const su = () => fx.handle.env({ uid: 1 });
const run = (env: Env, key: string, model: string, ids: number[]) => new ServerActionService(env).run(key, { model, ids });
const archive = (model: string, id: number, active = false) => su().model(model).browse(id).write({ x_active: active });

async function makeTax(rate: number) {
  seq += 1;
  return (await su().model('x_tax').create({ x_name: `Archive VAT ${rate} #${seq}`, x_type_tax_use: 'sale', x_amount: rate, x_company_id: cid })).ids[0]!;
}
async function makeUnit(name: string, factor: number) {
  seq += 1;
  return (await su().model('x_uom').create({ x_name: `${name} #${seq}`, x_category: 'unit', x_factor: factor, x_company_id: cid })).ids[0]!;
}
async function makeProduct(args: { name: string; price?: number; uom?: number; tax?: number | null; type?: 'product' | 'service' }) {
  seq += 1;
  const [template] = (await su().model('x_product_template').create({
    x_name: `${args.name} #${seq}`, x_type: args.type ?? 'service', x_company_id: cid,
  })).ids;
  const [product] = (await su().model('x_product').create({
    x_name: `${args.name} #${seq}`, x_template_id: template, x_list_price: args.price ?? 100, x_uom_id: args.uom ?? unitId,
    x_tax_id: args.tax ?? null, x_company_id: cid,
  })).ids;
  return { template: template!, product: product!, name: `${args.name} #${seq}` };
}
async function makeOrder(env: Env, lines: Record<string, unknown>[], extra: Record<string, unknown> = {}) {
  const [id] = (await env.model('x_sale_order').create({
    x_partner_id: partner, x_user_id: salesUid, x_company_id: cid, ...extra,
    x_line_ids: lines.map((values) => ({ op: 'create', values: { x_name: '', x_company_id: cid, ...values } })),
  })).ids;
  return id!;
}
/** Puts `qty` units of a stock product on hand (validated receipt), so a delivery of it can be validated. */
async function receiveStock(productId: number, qty: number) {
  const locs = await su().model('x_stock_location').searchRead([['x_company_id', '=', cid]], ['id', 'x_usage']);
  const stock = locs.find((l) => l.x_usage === 'internal')!.id as number;
  const vendor = locs.find((l) => l.x_usage === 'supplier')!.id as number;
  const [picking] = (await su().model('x_stock_picking').create({ x_picking_type: 'incoming', x_location_id: vendor, x_location_dest_id: stock, x_company_id: cid })).ids;
  await su().model('x_stock_move').create({
    x_picking_id: picking, x_name: 'Receive', x_product_id: productId, x_uom_id: unitId, x_qty: qty, x_price_unit: 100,
    x_location_id: vendor, x_location_dest_id: stock, x_company_id: cid,
  });
  await run(su(), 'th_inventory.picking_validate', 'x_stock_picking', [picking!]);
}
const LINE_FIELDS = ['id', 'x_name', 'x_product_id', 'x_uom_id', 'x_tax_id', 'x_tax_rate', 'x_qty', 'x_price_unit', 'x_discount', 'x_price_subtotal', 'x_price_tax', 'x_price_total', 'x_synced'];
async function linesOf(orderId: number) {
  return su().model('x_sale_order_line').searchRead([['x_order_id', '=', orderId]], LINE_FIELDS, { order: 'id' });
}

beforeAll(async () => {
  fx = await bootArchiveTenant(TENANT, ['th_accounting', 'th_product', 'th_inventory', 'th_sales', 'th_purchasing']);
  cid = fx.companies[0]!;
  const base = su();
  [partner] = (await base.model('res.partner').create({ name: 'Archive buyer' })).ids as [number];
  salesUid = await fx.makeUser('sales', ['th_sales.user']);
  salesEnv = fx.envOf(salesUid, [cid]);
  [unitId] = (await base.model('x_uom').search([['x_company_id', '=', cid], ['x_name', '=', 'Units']])).ids as [number];
  // USD is quoted at 0.04 per THB (1 USD = 25 THB) for the company
  const cur: Record<string, number> = {};
  for (const code of ['THB', 'USD']) {
    const [row] = await base.withContext({ activeTest: false }).model('res.currency').searchRead([['name', '=', code]], ['id']);
    cur[code] = row!.id as number;
    await base.model('res.currency').browse(cur[code]!).write({ active: true });
  }
  usdId = cur.USD!;
  thbId = cur.THB!;
  await base.model('res.currency.rate').create({ currency_id: cur.THB, name: '2026-01-01', rate: 1, company_id: cid });
  await base.model('res.currency.rate').create({ currency_id: usdId, name: '2026-01-01', rate: 0.04, company_id: cid });
}, 600_000);

afterAll(async () => {
  await fx?.close();
});

describe('archived records and existing documents (#52)', { timeout: 120_000 }, () => {
  it('1. a synced line keeps price, discount, tax, unit and totals after its pricelist, tax, unit and product are archived', async () => {
    const tax = await makeTax(7);
    const dozen = await makeUnit('Dozen', 12);
    const item = await makeProduct({ name: 'Retained', price: 100, tax });
    const [list] = (await su().model('x_pricelist').create({ x_name: `Retention ${seq}`, x_discount_percent: 10, x_company_id: cid })).ids;
    const orderId = await makeOrder(salesEnv, [{ x_product_id: item.product, x_uom_id: dozen, x_qty: 2 }], { x_pricelist_id: list });
    const [before] = await linesOf(orderId);
    // 100 per unit, 12 units in a dozen, 10 % off, 7 % tax
    expect(before).toMatchObject({ x_synced: true, x_price_unit: 1200, x_discount: 10, x_tax_rate: 7, x_qty: 2 });
    expect(before!.x_price_subtotal).toBeCloseTo(2160, 2);
    expect(before!.x_price_tax).toBeCloseTo(151.2, 2);

    await archive('x_pricelist', list!);
    await archive('x_tax', tax);
    await archive('x_uom', dozen);
    await archive('x_product_template', item.template); // archives the variant too

    await salesEnv.model('x_sale_order_line').browse(before!.id as number).write({ x_qty: 3 });
    const [after] = await linesOf(orderId);
    expect(idOf(after!.x_product_id)).toBe(item.product);
    expect(idOf(after!.x_uom_id)).toBe(dozen);
    expect(idOf(after!.x_tax_id)).toBe(tax);
    expect(after).toMatchObject({ x_price_unit: 1200, x_discount: 10, x_tax_rate: 7, x_qty: 3, x_name: item.name });
    expect(after!.x_price_subtotal).toBeCloseTo(3240, 2);
    expect(after!.x_price_tax).toBeCloseTo(226.8, 2);
    expect(after!.x_price_total).toBeCloseTo(3466.8, 2);
  });

  it('2. a line whose product is archived (made by an administrator) is still filled from the product, on create, qty edit and confirm', async () => {
    const tax = await makeTax(7);
    const dozen = await makeUnit('Dozen', 12);
    const item = await makeProduct({ name: 'Archived first', price: 50, uom: dozen, tax });
    await archive('x_product_template', item.template);
    // as administrator: the archived-link guard does not apply, the first sync still has to read the archived product
    const orderId = await makeOrder(su(), [{ x_product_id: item.product, x_qty: 1 }]);
    const [created] = await linesOf(orderId);
    expect(created).toMatchObject({ x_name: item.name, x_price_unit: 50, x_tax_rate: 7, x_synced: true });
    expect(idOf(created!.x_uom_id)).toBe(dozen);
    expect(idOf(created!.x_tax_id)).toBe(tax);
    await su().model('x_sale_order_line').browse(created!.id as number).write({ x_qty: 4 });
    const [edited] = await linesOf(orderId);
    expect(edited).toMatchObject({ x_name: item.name, x_price_unit: 50, x_tax_rate: 7, x_qty: 4 });
    expect(idOf(edited!.x_uom_id)).toBe(dozen);
    expect(edited!.x_price_subtotal).toBeCloseTo(200, 2);
    await run(su(), 'th_sales.confirm', 'x_sale_order', [orderId]);
    const [state] = await su().model('x_sale_order').browse(orderId).read(['x_state']);
    expect(state!.x_state).toBe('sale');
    const [confirmed] = await linesOf(orderId);
    expect(confirmed).toMatchObject({ x_name: item.name, x_price_unit: 50, x_tax_rate: 7 });
    expect(idOf(confirmed!.x_uom_id)).toBe(dozen);
  });

  it('3. a user cannot link a new or changed product that is archived, keeps an archived one already on the line, and an administrator can', async () => {
    const live = await makeProduct({ name: 'Live', price: 10 });
    const gone = await makeProduct({ name: 'Gone', price: 20 });
    const held = await makeProduct({ name: 'Held', price: 30 });
    await archive('x_product_template', gone.template);

    const refused = /is archived; choose an active record or unarchive it/;
    await expect(makeOrder(salesEnv, [{ x_product_id: gone.product, x_qty: 1 }])).rejects.toThrow(refused);

    const orderId = await makeOrder(salesEnv, [{ x_product_id: live.product, x_qty: 1 }, { x_product_id: held.product, x_qty: 1 }]);
    const [liveLine, heldLine] = await linesOf(orderId);
    await expect(salesEnv.model('x_sale_order_line').browse(liveLine!.id as number).write({ x_product_id: gone.product })).rejects.toThrow(refused);
    await expect(salesEnv.model('x_sale_order').browse(orderId).write({
      x_line_ids: [{ op: 'create', values: { x_name: '', x_company_id: cid, x_product_id: gone.product, x_qty: 1 } }],
    })).rejects.toThrow(refused);
    expect(idOf((await linesOf(orderId))[0]!.x_product_id)).toBe(live.product);
    expect(await linesOf(orderId)).toHaveLength(2);

    // the product on the second line is archived after the line was made: editing the line, even writing the same product, is allowed
    await archive('x_product_template', held.template);
    await salesEnv.model('x_sale_order_line').browse(heldLine!.id as number).write({ x_qty: 5 });
    await salesEnv.model('x_sale_order_line').browse(heldLine!.id as number).write({ x_product_id: held.product, x_qty: 6 });
    expect((await linesOf(orderId))[1]).toMatchObject({ x_qty: 6, x_price_unit: 30 });

    // an administrator may link it (scripts and administrators copy links between existing records)
    await su().model('x_sale_order_line').browse(liveLine!.id as number).write({ x_product_id: gone.product });
    expect(idOf((await linesOf(orderId))[0]!.x_product_id)).toBe(gone.product);
    expect((await linesOf(orderId))[0]).toMatchObject({ x_name: gone.name, x_price_unit: 20 });
    await makeOrder(su(), [{ x_product_id: gone.product, x_qty: 1 }]);
  });

  it('4. an archived default tax or unit of a product gives a bilingual error; an active choice is accepted and an archived choice is refused', async () => {
    const oldTax = await makeTax(7);
    const newTax = await makeTax(10);
    const oldUnit = await makeUnit('Old unit', 1);
    const newUnit = await makeUnit('New unit', 1);
    const taxed = await makeProduct({ name: 'Taxed default', price: 100, tax: oldTax });
    const unitProduct = await makeProduct({ name: 'Unit default', price: 100, uom: oldUnit });
    const [oldTaxRow] = await su().model('x_tax').browse(oldTax).read(['x_name']);
    const [oldUnitRow] = await su().model('x_uom').browse(oldUnit).read(['x_name']);
    await archive('x_tax', oldTax);
    await archive('x_uom', oldUnit);

    // default tax
    await expect(makeOrder(salesEnv, [{ x_product_id: taxed.product, x_qty: 1 }])).rejects.toThrow(
      `Default tax ${oldTaxRow!.x_name} of product ${taxed.name} is archived. Choose another tax or unarchive it. / `
      + `ภาษีเริ่มต้น ${oldTaxRow!.x_name} ของสินค้า ${taxed.name} ถูกเก็บถาวร กรุณาเลือกภาษีอื่นหรือยกเลิกการเก็บถาวร`,
    );
    const withNewTax = await makeOrder(salesEnv, [{ x_product_id: taxed.product, x_qty: 1, x_tax_id: newTax }]);
    expect((await linesOf(withNewTax))[0]).toMatchObject({ x_tax_rate: 10 });
    expect(idOf((await linesOf(withNewTax))[0]!.x_tax_id)).toBe(newTax);
    await expect(makeOrder(salesEnv, [{ x_product_id: taxed.product, x_qty: 1, x_tax_id: oldTax }])).rejects.toThrow(/is archived; choose an active record or unarchive it/);

    // default unit
    await expect(makeOrder(salesEnv, [{ x_product_id: unitProduct.product, x_qty: 1 }])).rejects.toThrow(
      `Default unit ${oldUnitRow!.x_name} of product ${unitProduct.name} is archived. Choose another unit or unarchive it. / `
      + `หน่วยเริ่มต้น ${oldUnitRow!.x_name} ของสินค้า ${unitProduct.name} ถูกเก็บถาวร กรุณาเลือกหน่วยอื่นหรือยกเลิกการเก็บถาวร`,
    );
    const withNewUnit = await makeOrder(salesEnv, [{ x_product_id: unitProduct.product, x_qty: 1, x_uom_id: newUnit }]);
    expect(idOf((await linesOf(withNewUnit))[0]!.x_uom_id)).toBe(newUnit);
    await expect(makeOrder(salesEnv, [{ x_product_id: unitProduct.product, x_qty: 1, x_uom_id: oldUnit }])).rejects.toThrow(/is archived; choose an active record or unarchive it/);
  });

  it('5. confirming with an archived stock product and template still makes a stock delivery that can be validated, invoiced and posted', async () => {
    const tax = await makeTax(7);
    const item = await makeProduct({ name: 'Stocked', price: 200, tax, type: 'product' });
    await receiveStock(item.product, 10);
    const orderId = await makeOrder(salesEnv, [{ x_product_id: item.product, x_qty: 3 }]);
    await archive('x_product_template', item.template);
    const [variant] = await su().withContext({ activeTest: false }).model('x_product').browse(item.product).read(['x_active']);
    expect(variant!.x_active).toBe(false);

    await run(salesEnv, 'th_sales.confirm', 'x_sale_order', [orderId]);
    const [order] = await su().model('x_sale_order').browse(orderId).read(['x_state', 'x_delivery_id']);
    expect(order!.x_state).toBe('sale');
    const deliveryId = idOf(order!.x_delivery_id);
    expect(deliveryId).toBeGreaterThan(0);
    const [line] = await linesOf(orderId);
    const [dLine] = await su().model('x_sale_delivery_line').searchRead([['x_delivery_id', '=', deliveryId]], ['x_is_service', 'x_move_id', 'x_product_id', 'x_qty']);
    expect(dLine).toMatchObject({ x_is_service: false, x_qty: 3 });
    expect(idOf(dLine!.x_product_id)).toBe(item.product);
    const moveId = idOf(dLine!.x_move_id);
    expect(moveId).toBeGreaterThan(0);
    const [move] = await su().model('x_stock_move').browse(moveId).read(['x_sale_line_id', 'x_product_id', 'x_qty']);
    expect(idOf(move!.x_sale_line_id)).toBe(line!.id);
    expect(idOf(move!.x_product_id)).toBe(item.product);
    expect(move!.x_qty).toBe(3);

    await run(salesEnv, 'th_sales.delivery_validate', 'x_sale_delivery', [deliveryId]);
    expect((await su().model('x_sale_delivery').browse(deliveryId).read(['x_state']))[0]!.x_state).toBe('done');
    await run(salesEnv, 'th_sales.create_invoice', 'x_sale_order', [orderId]);
    const invoiceId = idOf((await su().model('x_sale_order').browse(orderId).read(['x_invoice_id']))[0]!.x_invoice_id);
    expect(invoiceId).toBeGreaterThan(0);
    const [invLine] = await su().model('x_sale_invoice_line').searchRead([['x_invoice_id', '=', invoiceId]], ['x_product_id', 'x_qty', 'x_price_unit', 'x_tax_rate']);
    expect(invLine).toMatchObject({ x_qty: 3, x_price_unit: 200, x_tax_rate: 7 });
    await run(salesEnv, 'th_sales.invoice_post', 'x_sale_invoice', [invoiceId]);
    const [posted] = await su().model('x_sale_invoice').browse(invoiceId).read(['x_state', 'x_amount_total']);
    expect(posted).toMatchObject({ x_state: 'posted' });
    expect(posted!.x_amount_total).toBeCloseTo(642, 2);
  });

  it('6. an invoice of an order without currency takes the currency of its archived pricelist, and the line prices stay converted', async () => {
    const item = await makeProduct({ name: 'Foreign', price: 100 });
    const [list] = (await su().model('x_pricelist').create({ x_name: `USD list ${seq}`, x_currency_id: usdId, x_company_id: cid })).ids;
    const orderId = await makeOrder(salesEnv, [{ x_product_id: item.product, x_qty: 10 }], { x_pricelist_id: list });
    expect((await su().model('x_sale_order').browse(orderId).read(['x_currency_id']))[0]!.x_currency_id).toBeFalsy();
    // 100 THB at 0.04 USD per THB
    expect((await linesOf(orderId))[0]).toMatchObject({ x_price_unit: 4 });
    await archive('x_pricelist', list!);

    await salesEnv.model('x_sale_order_line').browse((await linesOf(orderId))[0]!.id as number).write({ x_qty: 20 });
    expect((await linesOf(orderId))[0]).toMatchObject({ x_price_unit: 4, x_qty: 20 });
    await run(salesEnv, 'th_sales.confirm', 'x_sale_order', [orderId]);
    await run(salesEnv, 'th_sales.create_invoice', 'x_sale_order', [orderId]);
    const invoiceId = idOf((await su().model('x_sale_order').browse(orderId).read(['x_invoice_id']))[0]!.x_invoice_id);
    const [invoice] = await su().model('x_sale_invoice').browse(invoiceId).read(['x_currency_id', 'x_amount_total']);
    expect(idOf(invoice!.x_currency_id)).toBe(usdId);
    expect(invoice!.x_amount_total).toBeCloseTo(80, 2);
    const [invLine] = await su().model('x_sale_invoice_line').searchRead([['x_invoice_id', '=', invoiceId]], ['x_price_unit', 'x_qty']);
    expect(invLine).toMatchObject({ x_price_unit: 4, x_qty: 20 });
  });

  it('7. confirming a purchase order with an archived stock product and template still makes a receipt line and a stock move', async () => {
    const item = await makeProduct({ name: 'Bought', price: 10, type: 'product' });
    const [vendor] = (await su().model('res.partner').create({ name: 'Archive vendor' })).ids;
    const [purchaseUser] = [await fx.makeUser('buyer', ['th_purchasing.user'])];
    const buyer = fx.envOf(purchaseUser, [cid]);
    const [poId] = (await buyer.model('x_purchase_order').create({
      x_partner_id: vendor, x_user_id: purchaseUser, x_company_id: cid, x_currency_id: thbId,
      x_line_ids: [{ op: 'create', values: { x_name: item.name, x_product_id: item.product, x_qty: 5, x_price_unit: 10, x_company_id: cid } }],
    })).ids;
    await archive('x_product_template', item.template);
    await run(buyer, 'th_purchasing.po_confirm', 'x_purchase_order', [poId!]);
    const [po] = await su().model('x_purchase_order').browse(poId!).read(['x_state', 'x_receipt_id']);
    expect(po!.x_state).toBe('purchase');
    const receiptId = idOf(po!.x_receipt_id);
    expect(receiptId).toBeGreaterThan(0);
    const [rLine] = await su().model('x_purchase_receipt_line').searchRead([['x_receipt_id', '=', receiptId]], ['x_product_id', 'x_move_id', 'x_qty_ordered']);
    expect(idOf(rLine!.x_product_id)).toBe(item.product);
    expect(rLine!.x_qty_ordered).toBe(5);
    const moveId = idOf(rLine!.x_move_id);
    expect(moveId).toBeGreaterThan(0);
    const [move] = await su().model('x_stock_move').browse(moveId).read(['x_product_id', 'x_qty']);
    expect(idOf(move!.x_product_id)).toBe(item.product);
    expect(move!.x_qty).toBe(5);
  });
});
