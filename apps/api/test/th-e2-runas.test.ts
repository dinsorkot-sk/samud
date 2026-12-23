import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ConfigParameterService, ServerActionService, type Env } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/engine/auth.service';
import { EngineService } from '../src/engine/engine.service';

// E2: run-as elevation, automation-only actions, locked link fields and system-only link writes.
// Both packs are installed together from a fresh tenant (freshFrom, no upgrade path).
const TENANT = 'e2runas';
const ADMIN_PASS = 'e2-runas-admin-pass-123';
const LOCK_OR_GROUP = /lock|read-only|frozen|not allowed|access|permission|group/i;
const AUTOMATION_ONLY = /runs only from an automation rule/i;

let app: INestApplication;
let su: Env;
let companyId: number;
let thbId: number;
let currencyId: number;
let uomId: number;
let taxId: number;
let productId: number;
let vendorId: number;
let sequence = 0;

function oneId(value: unknown): number {
  if (Array.isArray(value)) return Number(value[0] ?? 0);
  return Number(value ?? 0);
}

async function makeUser(label: string, groupCode: string): Promise<Env> {
  sequence += 1;
  const [groupId] = (await su.model('res.groups').search([['code', '=', groupCode]], { limit: 1 })).ids;
  expect(groupId).toBeGreaterThan(0);
  const [userId] = (await su.model('res.users').create({
    name: `${label} ${sequence}`,
    login: `${label}-${sequence}@e2.test`,
    company_id: companyId,
    company_ids: [companyId],
    group_ids: [{ op: 'set', ids: [groupId!] }],
  })).ids;
  return (await app.get(EngineService).tenant(TENANT)).env({ uid: userId!, companyIds: [companyId] });
}

async function makeOrder(salesEnv: Env, name: string): Promise<{ orderId: number; lineId: number }> {
  const [partnerId] = (await su.model('res.partner').create({ name: `${name} buyer` })).ids;
  const [orderId] = (await salesEnv.model('x_sale_order').create({
    x_name: name,
    x_partner_id: partnerId,
    x_user_id: salesEnv.uid,
    x_currency_id: currencyId,
    x_company_id: companyId,
    x_line_ids: [{
      op: 'create',
      values: { x_product_id: productId, x_name: 'E2 Scarf', x_qty: 1, x_uom_id: uomId, x_tax_id: taxId, x_price_unit: 1000, x_company_id: companyId },
    }],
  })).ids;
  const [lineId] = (await salesEnv.model('x_sale_order_line').search([['x_order_id', '=', orderId]])).ids;
  return { orderId: orderId!, lineId: lineId! };
}

beforeAll(async () => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
  vi.stubEnv('SAMUD_TENANTS', TENANT);
  vi.stubEnv('SAMUD_MODULES', 'base,report');
  app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  await app.listen(0, '127.0.0.1');
  const base = new URL(await app.getUrl());

  const engine = app.get(EngineService);
  su = (await engine.tenant(TENANT)).env({ uid: 1 });
  [companyId] = (await su.model('res.company').search([], { limit: 1 })).ids;
  [thbId] = (await su.model('res.currency').search([['name', '=', 'THB']], { limit: 1 })).ids;
  if (thbId) await su.model('res.company').browse(companyId!).write({ currency_id: thbId });
  // documents must use the company currency (GL posts without conversion)
  const [compRow] = await su.model('res.company').browse(companyId!).read(['currency_id']);
  currencyId = oneId(compRow?.currency_id);
  await app.get(AuthService).provisionPassword(TENANT, 'admin', ADMIN_PASS);

  const login = await fetch(new URL('/api/auth/login', base), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tenant: TENANT, login: 'admin', password: ADMIN_PASS }),
  });
  const { accessToken } = (await login.json()) as { accessToken: string };

  // Both packs in one tenant, in dependency order.
  for (const pack of ['th_accounting', 'th_product', 'th_inventory', 'th_sales', 'th_purchasing']) {
    const res = await fetch(new URL(`/api/packs/${pack}/apply`, base), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ params: { company: companyId } }),
    });
    if (res.status !== 200) throw new Error(`apply ${pack} failed ${res.status}: ${await res.text()}`);
  }

  [uomId] = (await su.model('x_uom').create({ x_name: 'Unit', x_category: 'unit', x_factor: 1, x_company_id: companyId })).ids as number[];
  [taxId] = (await su.model('x_tax').create({ x_name: 'VAT 7%', x_amount: 7, x_price_include: false, x_company_id: companyId })).ids as number[];
  // storable template: only storable products get a transfer (picking) and stock moves
  const [tmplId] = (await su.model('x_product_template').create({
    x_name: 'E2 Scarf', x_uom_id: uomId, x_tracking: 'none', x_type: 'product', x_company_id: companyId,
  })).ids as number[];
  [productId] = (await su.model('x_product').create({
    x_name: 'E2 Scarf', x_sku: 'E2-SCARF', x_template_id: tmplId, x_uom_id: uomId, x_tax_id: taxId, x_list_price: 1000, x_company_id: companyId,
  })).ids as number[];
  [vendorId] = (await su.model('res.partner').create({ name: 'E2 Vendor Co.' })).ids as number[];
}, 360_000);

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
});

describe('th_sales + th_purchasing E2 run-as and locked links', () => {
  it('both packs are installed at the freshFrom versions', async () => {
    const config = new ConfigParameterService(su);
    expect(await config.get('pack.th_sales.version')).toBe('1.14.4');
    expect(await config.get('pack.th_purchasing.version')).toBe('1.6.2');
    expect(await config.get('pack.th_inventory.version')).toBe('2.4.1');
  });

  it('sales and purchasing user groups no longer imply th_inventory or th_accounting', async () => {
    const groups = await su.model('res.groups').searchRead(
      [['code', 'in', ['th_sales.user', 'th_purchasing.user']]],
      ['code', 'implied_ids'],
    );
    expect(groups.length).toBe(2);
    const impliedIds = groups.flatMap((g) => (g.implied_ids as number[] | undefined) ?? []);
    const implied = impliedIds.length ? await su.model('res.groups').browse(impliedIds).read(['code']) : [];
    const codes = implied.map((r) => r.code);
    expect(codes).not.toContain('th_inventory.user');
    expect(codes).not.toContain('th_accounting.user');
  });

  it('sales-only user: confirm builds the delivery through the elevated rule and leaves an audit row', async () => {
    const salesEnv = await makeUser('sales-only', 'th_sales.user');
    const { orderId, lineId } = await makeOrder(salesEnv, 'E2-SO-1');
    await new ServerActionService(salesEnv).run('th_sales.confirm', { model: 'x_sale_order', ids: [orderId] });

    const deliveries = await su.model('x_sale_delivery').search([['x_order_id', '=', orderId]]);
    expect(deliveries.ids.length).toBeGreaterThan(0);

    // automation_only: a sales user cannot start the rule's action by hand
    await expect(new ServerActionService(salesEnv).run('th_sales.create_delivery', { model: 'x_sale_order', ids: [orderId] }))
      .rejects.toThrow(AUTOMATION_ONLY);
    await expect(new ServerActionService(salesEnv).run('th_sales.order_cancel_picking', { model: 'x_sale_order', ids: [orderId] }))
      .rejects.toThrow(AUTOMATION_ONLY);

    // audit row: one per elevated run, uid is the triggering user
    const rows = await (await app.get(EngineService).tenant(TENANT)).driver.query<{ uid: number; model: string }>({
      text: `SELECT uid, model FROM nx_audit_log WHERE event = 'automation_elevated' AND payload->>'action' = 'th_sales.create_delivery' AND payload->'ids' @> $1::jsonb`,
      params: [JSON.stringify([orderId])],
    });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]?.uid).toBe(salesEnv.uid);

    // locked user-created link: sales users cannot repoint the order line to another order
    const other = await makeOrder(salesEnv, 'E2-SO-2');
    await expect(salesEnv.model('x_sale_order_line').browse(lineId).write({ x_order_id: other.orderId })).rejects.toThrow(LOCK_OR_GROUP);

    // system-only automation link: the delivery's picking link is not writable by the sales user
    const [deliveryId] = deliveries.ids;
    await expect(salesEnv.model('x_sale_delivery').browse(deliveryId!).write({ x_picking_id: false })).rejects.toThrow(LOCK_OR_GROUP);
    await expect(salesEnv.model('x_sale_delivery').browse(deliveryId!).write({ x_order_id: other.orderId })).rejects.toThrow(LOCK_OR_GROUP);
  }, 120_000);

  it('purchasing-only user: confirm builds the receipt and the receipt link is system-only', async () => {
    const buyerEnv = await makeUser('buyer-only', 'th_purchasing.user');
    const [poId] = (await buyerEnv.model('x_purchase_order').create({
      x_name: 'E2-PO-1',
      x_partner_id: vendorId,
      x_user_id: buyerEnv.uid,
      x_currency_id: currencyId,
      x_company_id: companyId,
      x_line_ids: [{
        op: 'create',
        values: { x_product_id: productId, x_name: 'E2 Scarf', x_product_sku: 'E2-SCARF', x_qty: 2, x_price_unit: 100, x_tax_rate: 0, x_company_id: companyId },
      }],
    })).ids;
    await new ServerActionService(buyerEnv).run('th_purchasing.po_send', { model: 'x_purchase_order', ids: [poId!] });
    await new ServerActionService(buyerEnv).run('th_purchasing.po_confirm', { model: 'x_purchase_order', ids: [poId!] });

    const receipts = await su.model('x_purchase_receipt').search([['x_order_id', '=', poId!]]);
    expect(receipts.ids.length).toBeGreaterThan(0);
    const receiptId = receipts.ids[0]!;

    await expect(new ServerActionService(buyerEnv).run('th_purchasing.receipt_post', { model: 'x_purchase_receipt', ids: [receiptId] }))
      .rejects.toThrow(AUTOMATION_ONLY);
    await expect(new ServerActionService(buyerEnv).run('th_purchasing.create_receipt', { model: 'x_purchase_order', ids: [poId!] }))
      .rejects.toThrow(AUTOMATION_ONLY);

    // locked user-created link: receipt cannot be repointed to another order
    const [otherPo] = (await buyerEnv.model('x_purchase_order').create({
      x_name: 'E2-PO-2', x_partner_id: vendorId, x_user_id: buyerEnv.uid, x_currency_id: currencyId, x_company_id: companyId,
    })).ids;
    await expect(buyerEnv.model('x_purchase_receipt').browse(receiptId).write({ x_order_id: otherPo! })).rejects.toThrow(LOCK_OR_GROUP);

    // system-only automation link
    await expect(buyerEnv.model('x_purchase_receipt').browse(receiptId).write({ x_gl_move_id: false })).rejects.toThrow(LOCK_OR_GROUP);
    await expect(buyerEnv.model('x_purchase_receipt').browse(receiptId).write({ x_picking_id: false })).rejects.toThrow(LOCK_OR_GROUP);
  }, 120_000);

  it('inventory-only user: automation-only adjustment rule and system-only GL link are refused', async () => {
    const invEnv = await makeUser('inv-only', 'th_inventory.user');
    // a plain incoming transfer as system fixture (the sales/purchasing flows create no stock lines here)
    const [vendLoc] = (await su.model('x_stock_location').search([['x_company_id', '=', companyId], ['x_usage', '=', 'supplier']], { limit: 1 })).ids;
    const [stockLoc] = (await su.model('x_stock_location').search([['x_company_id', '=', companyId], ['x_usage', '=', 'internal']], { limit: 1 })).ids;
    expect(vendLoc).toBeGreaterThan(0);
    expect(stockLoc).toBeGreaterThan(0);
    const [pickingId] = (await su.model('x_stock_picking').create({
      x_picking_type: 'incoming', x_location_id: vendLoc, x_location_dest_id: stockLoc, x_partner_id: vendorId, x_company_id: companyId,
    })).ids;
    expect(pickingId).toBeGreaterThan(0);
    await expect(new ServerActionService(invEnv).run('th_inventory.adjustment_post_gl', { model: 'x_stock_picking', ids: [pickingId] }))
      .rejects.toThrow(AUTOMATION_ONLY);
    await expect(invEnv.model('x_stock_picking').browse(pickingId).write({ x_gl_move_id: false })).rejects.toThrow(LOCK_OR_GROUP);
  }, 120_000);

  it('sales-only full flow: confirm, deliver, invoice and post; a delivered order cannot be cancelled', async () => {
    const salesEnv = await makeUser('sales-flow', 'th_sales.user');
    const sa = new ServerActionService(salesEnv);
    // stock on hand for the delivery: 10 units received and validated by a system fixture
    const [vendLoc] = (await su.model('x_stock_location').search([['x_company_id', '=', companyId], ['x_usage', '=', 'supplier']], { limit: 1 })).ids;
    const [stockLoc] = (await su.model('x_stock_location').search([['x_company_id', '=', companyId], ['x_usage', '=', 'internal']], { limit: 1 })).ids;
    const [rcptId] = (await su.model('x_stock_picking').create({
      x_picking_type: 'incoming', x_location_id: vendLoc, x_location_dest_id: stockLoc, x_partner_id: vendorId, x_company_id: companyId,
    })).ids;
    await su.model('x_stock_move').create({
      x_picking_id: rcptId, x_name: 'E2 stock in', x_product_id: productId, x_uom_id: uomId, x_qty: 10, x_price_unit: 100,
      x_location_id: vendLoc, x_location_dest_id: stockLoc, x_company_id: companyId,
    });
    await new ServerActionService(su).run('th_inventory.picking_validate', { model: 'x_stock_picking', ids: [rcptId!] });
    const { orderId } = await makeOrder(salesEnv, 'E2-SO-FLOW');
    await sa.run('th_sales.confirm', { model: 'x_sale_order', ids: [orderId] });

    // delivery is built by the elevated confirm rule; the sales user validates it
    const [deliveryId] = (await su.model('x_sale_delivery').search([['x_order_id', '=', orderId]])).ids;
    expect(deliveryId).toBeGreaterThan(0);
    await sa.run('th_sales.delivery_validate', { model: 'x_sale_delivery', ids: [deliveryId!] });
    const [doneDeliv] = await salesEnv.model('x_sale_delivery').browse(deliveryId!).read(['x_state']);
    expect(doneDeliv?.x_state).toBe('done');

    // invoice from the confirmed order, then post it
    await sa.run('th_sales.create_invoice', { model: 'x_sale_order', ids: [orderId] });
    const [soInv] = await salesEnv.model('x_sale_order').browse(orderId).read(['x_invoice_id']);
    const invoiceId = oneId(soInv?.x_invoice_id);
    expect(invoiceId).toBeGreaterThan(0);
    await sa.run('th_sales.invoice_post', { model: 'x_sale_invoice', ids: [invoiceId] });
    const [postedInv] = await salesEnv.model('x_sale_invoice').browse(invoiceId).read(['x_state']);
    expect(postedInv?.x_state).toBe('posted');

    // the delivered order keeps its business rule: cancel is refused, a return is needed instead
    await expect(sa.run('th_sales.cancel', { model: 'x_sale_order', ids: [orderId] })).rejects.toThrow(/already done|return/i);
    const [stillSale] = await salesEnv.model('x_sale_order').browse(orderId).read(['x_state']);
    expect(stillSale?.x_state).toBe('sale');
  }, 120_000);

  it('sales-only cancel before delivery: the draft transfer is cancelled by the system rule and invoice links stay locked', async () => {
    const salesEnv = await makeUser('sales-cancel', 'th_sales.user');
    const sa = new ServerActionService(salesEnv);
    const first = await makeOrder(salesEnv, 'E2-SO-CANCEL');
    const second = await makeOrder(salesEnv, 'E2-SO-CANCEL-2');
    await sa.run('th_sales.confirm', { model: 'x_sale_order', ids: [first.orderId] });
    const [deliveryId] = (await su.model('x_sale_delivery').search([['x_order_id', '=', first.orderId]])).ids;
    const [pickingLink] = await su.model('x_sale_delivery').browse(deliveryId!).read(['x_picking_id']);
    const pickingId = oneId(pickingLink?.x_picking_id);
    expect(pickingId).toBeGreaterThan(0);

    await sa.run('th_sales.create_invoice', { model: 'x_sale_order', ids: [first.orderId] });
    const [soInv] = await salesEnv.model('x_sale_order').browse(first.orderId).read(['x_invoice_id']);
    const invoiceId = oneId(soInv?.x_invoice_id);
    expect(invoiceId).toBeGreaterThan(0);

    // draft invoice: the order link is locked after create (lockAfterCreate, not the posted freeze)
    await expect(salesEnv.model('x_sale_invoice').browse(invoiceId).write({ x_order_id: second.orderId })).rejects.toThrow(LOCK_OR_GROUP);

    // stock move link to the sales line is locked after create
    const [moveId] = (await su.model('x_stock_move').search([['x_sale_line_id', '=', first.lineId]])).ids;
    expect(moveId).toBeGreaterThan(0);
    await expect(salesEnv.model('x_stock_move').browse(moveId!).write({ x_sale_line_id: second.lineId })).rejects.toThrow(LOCK_OR_GROUP);

    // cancel the order before delivery: the elevated cancel rule cancels the draft transfer
    await sa.run('th_sales.cancel', { model: 'x_sale_order', ids: [first.orderId] });
    // the checked transition is only reachable from the cancel rule
    await expect(sa.run('th_sales.cancel_transition', { model: 'x_sale_order', ids: [first.orderId] })).rejects.toThrow(AUTOMATION_ONLY);
    const [cancelled] = await salesEnv.model('x_sale_order').browse(first.orderId).read(['x_state']);
    expect(cancelled?.x_state).toBe('cancel');
    const [picking] = await su.model('x_stock_picking').browse(pickingId).read(['x_state']);
    expect(picking?.x_state).toBe('cancel');
  }, 120_000);

  it('purchasing-only full flow: confirm, receive, bill and post; a received PO cannot be cancelled', async () => {
    const buyerEnv = await makeUser('buyer-flow', 'th_purchasing.user');
    const pa = new ServerActionService(buyerEnv);
    const [poId] = (await buyerEnv.model('x_purchase_order').create({
      x_name: 'E2-PO-FLOW',
      x_partner_id: vendorId,
      x_user_id: buyerEnv.uid,
      x_currency_id: currencyId,
      x_company_id: companyId,
      x_line_ids: [{
        op: 'create',
        values: { x_product_id: productId, x_name: 'E2 Scarf', x_product_sku: 'E2-SCARF', x_qty: 2, x_price_unit: 100, x_tax_rate: 0, x_company_id: companyId },
      }],
    })).ids;
    await pa.run('th_purchasing.po_send', { model: 'x_purchase_order', ids: [poId!] });
    await pa.run('th_purchasing.po_confirm', { model: 'x_purchase_order', ids: [poId!] });
    const [poRec] = await buyerEnv.model('x_purchase_order').browse(poId!).read(['x_receipt_id']);
    const receiptId = oneId(poRec?.x_receipt_id);
    expect(receiptId).toBeGreaterThan(0);

    // receive the full quantity, then the elevated receipt rule posts it
    const [recLineId] = (await buyerEnv.model('x_purchase_receipt_line').search([['x_receipt_id', '=', receiptId]])).ids;
    await buyerEnv.model('x_purchase_receipt_line').browse(recLineId!).write({ x_qty_received: 2 });
    // the checks and the transition are only reachable from the validate rule
    await expect(pa.run('th_purchasing.receipt_validate_check', { model: 'x_purchase_receipt', ids: [receiptId] })).rejects.toThrow(AUTOMATION_ONLY);
    await expect(pa.run('th_purchasing.receipt_validate_run', { model: 'x_purchase_receipt', ids: [receiptId] })).rejects.toThrow(AUTOMATION_ONLY);
    await pa.run('th_purchasing.receipt_validate', { model: 'x_purchase_receipt', ids: [receiptId] });
    const [doneRec] = await buyerEnv.model('x_purchase_receipt').browse(receiptId).read(['x_state']);
    expect(doneRec?.x_state).toBe('done');

    // bill from the PO, 3-way match, then post
    await pa.run('th_purchasing.create_bill', { model: 'x_purchase_order', ids: [poId!] });
    const [poBill] = await buyerEnv.model('x_purchase_order').browse(poId!).read(['x_bill_id']);
    const billId = oneId(poBill?.x_bill_id);
    expect(billId).toBeGreaterThan(0);
    await pa.run('th_purchasing.bill_check_match', { model: 'x_purchase_bill', ids: [billId] });
    await pa.run('th_purchasing.bill_post', { model: 'x_purchase_bill', ids: [billId] });
    const [postedBill] = await buyerEnv.model('x_purchase_bill').browse(billId).read(['x_state']);
    expect(postedBill?.x_state).toBe('posted');

    // the received order keeps its business rule: cancel is refused
    await expect(pa.run('th_purchasing.po_cancel', { model: 'x_purchase_order', ids: [poId!] })).rejects.toThrow(/already done|cannot cancel/i);

    // elevated receipt post left an audit row, uid is the buyer
    const rows = await (await app.get(EngineService).tenant(TENANT)).driver.query<{ uid: number }>({
      text: `SELECT uid FROM nx_audit_log WHERE event = 'automation_elevated' AND payload->>'action' = 'th_purchasing.receipt_post' AND payload->'ids' @> $1::jsonb`,
      params: [JSON.stringify([receiptId])],
    });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]?.uid).toBe(buyerEnv.uid);
  }, 180_000);

  it('purchasing-only cancel before receipt: the order cancels and bill links stay locked', async () => {
    const buyerEnv = await makeUser('buyer-cancel', 'th_purchasing.user');
    const pa = new ServerActionService(buyerEnv);
    const mk = async (name: string) => {
      const [id] = (await buyerEnv.model('x_purchase_order').create({
        x_name: name, x_partner_id: vendorId, x_user_id: buyerEnv.uid, x_currency_id: currencyId, x_company_id: companyId,
        x_line_ids: [{ op: 'create', values: { x_product_id: productId, x_name: 'E2 Scarf', x_product_sku: 'E2-SCARF', x_qty: 1, x_price_unit: 100, x_tax_rate: 0, x_company_id: companyId } }],
      })).ids;
      await pa.run('th_purchasing.po_send', { model: 'x_purchase_order', ids: [id!] });
      await pa.run('th_purchasing.po_confirm', { model: 'x_purchase_order', ids: [id!] });
      return id!;
    };
    const poA = await mk('E2-PO-CANCEL');
    const poB = await mk('E2-PO-CANCEL-2');
    const [recA] = await buyerEnv.model('x_purchase_order').browse(poA).read(['x_receipt_id']);
    const [recB] = await buyerEnv.model('x_purchase_order').browse(poB).read(['x_receipt_id']);
    const receiptB = oneId(recB?.x_receipt_id);
    expect(oneId(recA?.x_receipt_id)).toBeGreaterThan(0);

    await pa.run('th_purchasing.create_bill', { model: 'x_purchase_order', ids: [poA] });
    const [billLink] = await buyerEnv.model('x_purchase_order').browse(poA).read(['x_bill_id']);
    const billId = oneId(billLink?.x_bill_id);
    expect(billId).toBeGreaterThan(0);

    // draft bill: order and receipt links are locked after create
    await expect(buyerEnv.model('x_purchase_bill').browse(billId).write({ x_order_id: poB })).rejects.toThrow(LOCK_OR_GROUP);
    await expect(buyerEnv.model('x_purchase_bill').browse(billId).write({ x_receipt_id: receiptB })).rejects.toThrow(LOCK_OR_GROUP);

    // nothing received yet: the order can be cancelled
    await pa.run('th_purchasing.po_cancel', { model: 'x_purchase_order', ids: [poA] });
    await expect(pa.run('th_purchasing.po_cancel_transition', { model: 'x_purchase_order', ids: [poA] })).rejects.toThrow(AUTOMATION_ONLY);
    const [cancelled] = await buyerEnv.model('x_purchase_order').browse(poA).read(['x_state']);
    expect(cancelled?.x_state).toBe('cancel');
  }, 180_000);
});
