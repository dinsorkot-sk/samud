import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ServerActionService, type Env } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/engine/auth.service';
import { EngineService } from '../src/engine/engine.service';

const TENANT = 'purchaseflow';
const ADMIN_PASS = 'purchase-flow-admin-pass-123';
let app: INestApplication;
let base: URL;
let su: Env;
let companyId: number;
let thbId: number;
let adminToken: string;
let vendorId: number;
let buyerId: number;
let buyerEnv: Env;
let purchGroupId: number;

const oneId = (v: unknown): number => Number(Array.isArray(v) ? v[0] : v);

async function post(path: string, body?: unknown, token?: string) {
  const response = await fetch(new URL(`/api/${path}`, base), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

async function createPo(name: string, qty = 10, price = 500, taxRate = 7) {
  const [poId] = (await su.model('x_purchase_order').create({
    x_name: name,
    x_partner_id: vendorId,
    x_user_id: buyerId,
    x_currency_id: thbId,
    x_company_id: companyId,
    x_line_ids: [{
      op: 'create',
      values: {
        x_name: 'Packaging Boxes',
        x_product_sku: 'BOX-100',
        x_qty: qty,
        x_price_unit: price,
        x_tax_rate: taxRate,
        x_company_id: companyId,
      },
    }],
  })).ids;
  return poId!;
}

beforeAll(async () => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
  vi.stubEnv('SAMUD_TENANTS', TENANT);
  vi.stubEnv('SAMUD_MODULES', 'base');
  app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  await app.listen(0, '127.0.0.1');
  base = new URL(await app.getUrl());

  const engine = app.get(EngineService);
  const auth = app.get(AuthService);
  su = (await engine.tenant(TENANT)).env({ uid: 1 });
  [companyId] = (await su.model('res.company').search([], { limit: 1 })).ids;
  [thbId] = (await su.model('res.currency').search([['name', '=', 'THB']], { limit: 1 })).ids;
  if (thbId) await su.model('res.company').browse(companyId).write({ currency_id: thbId });
  // POs use the company currency (GL is posted in it without conversion)
  const [compRow] = await su.model('res.company').browse(companyId).read(['currency_id']);
  const compCur = compRow?.currency_id;
  thbId = Number(Array.isArray(compCur) ? compCur[0] : compCur);
  await auth.provisionPassword(TENANT, 'admin', ADMIN_PASS);

  const login = await post('auth/login', { tenant: TENANT, login: 'admin', password: ADMIN_PASS });
  expect(login.status).toBe(200);
  adminToken = login.body.accessToken as string;

  // th_purchasing requires th_inventory >= 2.1.0 and th_accounting >= 1.1.0 (plus th_product)
  for (const pack of ['th_accounting', 'th_product', 'th_inventory', 'th_purchasing']) {
    const applyRes = await post(`packs/${pack}/apply`, { params: { company: companyId } }, adminToken);
    if (applyRes.status !== 200) throw new Error(`apply ${pack} failed ${applyRes.status}: ${JSON.stringify(applyRes.body)}`);
    expect(applyRes.status).toBe(200);
  }

  [vendorId] = (await su.model('res.partner').create({ name: 'Lanna Supply Co.', email: 'vendor@lanna.test' })).ids;
  [purchGroupId] = (await su.model('res.groups').search([['code', '=', 'th_purchasing.user']], { limit: 1 })).ids;
  [buyerId] = (await su.model('res.users').create({
    name: 'Buyer One',
    login: 'buyer@lanna.test',
    company_id: companyId,
    company_ids: [companyId],
    group_ids: purchGroupId ? [{ op: 'set', ids: [purchGroupId] }] : undefined,
  })).ids;
  buyerEnv = (await app.get(EngineService).tenant(TENANT)).env({ uid: buyerId, companyIds: [companyId] });
}, 360_000);

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
});

describe('th_purchasing V06-T3 E2E purchase flow', () => {
  it('computes PO VAT 7% totals and transitions RFQ -> sent -> confirmed PO', async () => {
    const poId = await createPo('PO-2026-001', 10, 500, 7);
    const [draftPo] = await su.model('x_purchase_order').browse(poId).read(['x_state', 'x_amount_untaxed', 'x_amount_tax', 'x_amount_total']);
    expect(draftPo?.x_state).toBe('draft');
    expect(draftPo?.x_amount_untaxed).toBeCloseTo(5000, 2);
    expect(draftPo?.x_amount_tax).toBeCloseTo(350, 2);
    expect(draftPo?.x_amount_total).toBeCloseTo(5350, 2);

    const actions = new ServerActionService(buyerEnv);
    await actions.run('th_purchasing.po_send', { model: 'x_purchase_order', ids: [poId] });
    const [sentPo] = await buyerEnv.model('x_purchase_order').browse(poId).read(['x_state']);
    expect(sentPo?.x_state).toBe('sent');

    await actions.run('th_purchasing.po_confirm', { model: 'x_purchase_order', ids: [poId] });
    const [confirmedPo] = await buyerEnv.model('x_purchase_order').browse(poId).read(['x_state', 'x_receipt_id']);
    expect(confirmedPo?.x_state).toBe('purchase');
    expect(oneId(confirmedPo?.x_receipt_id)).toBeGreaterThan(0);
  }, 60_000);

  it('rejects direct state writes and blocks bill posting before receipt validation', async () => {
    const poId = await createPo('PO-2026-002', 10, 500, 7);
    const actions = new ServerActionService(buyerEnv);
    await actions.run('th_purchasing.po_confirm', { model: 'x_purchase_order', ids: [poId] });

    const [poWithRec] = await buyerEnv.model('x_purchase_order').browse(poId).read(['x_receipt_id']);
    const receiptId = oneId(poWithRec?.x_receipt_id);
    expect(receiptId).toBeGreaterThan(0);
    await expect(buyerEnv.model('x_purchase_receipt').browse(receiptId).write({ x_state: 'done' })).rejects.toThrow(/transition/i);

    await actions.run('th_purchasing.create_bill', { model: 'x_purchase_order', ids: [poId] });
    const [poWithBill] = await buyerEnv.model('x_purchase_order').browse(poId).read(['x_bill_id']);
    const billId = oneId(poWithBill?.x_bill_id);
    expect(billId).toBeGreaterThan(0);

    await expect(buyerEnv.model('x_purchase_bill').browse(billId).write({ x_state: 'posted' })).rejects.toThrow(/transition/i);
    await expect(actions.run('th_purchasing.bill_post', { model: 'x_purchase_bill', ids: [billId] })).rejects.toThrow(/validated/i);
  }, 60_000);

  it('rejects over-receipt, validates receipt, and freezes done receipt lines', async () => {
    const poId = await createPo('PO-2026-003', 10, 500, 7);
    const actions = new ServerActionService(buyerEnv);
    await actions.run('th_purchasing.po_confirm', { model: 'x_purchase_order', ids: [poId] });
    const [poWithRec] = await buyerEnv.model('x_purchase_order').browse(poId).read(['x_receipt_id']);
    const receiptId = oneId(poWithRec?.x_receipt_id);

    const [recLineId] = (await buyerEnv.model('x_purchase_receipt_line').search([['x_receipt_id', '=', receiptId]])).ids;
    await buyerEnv.model('x_purchase_receipt_line').browse(recLineId!).write({ x_qty_received: 15 });
    await expect(actions.run('th_purchasing.receipt_validate', { model: 'x_purchase_receipt', ids: [receiptId] })).rejects.toThrow(/over-receipt/i);

    await buyerEnv.model('x_purchase_receipt_line').browse(recLineId!).write({ x_qty_received: 10 });
    await actions.run('th_purchasing.receipt_validate', { model: 'x_purchase_receipt', ids: [receiptId] });
    const [doneRec] = await buyerEnv.model('x_purchase_receipt').browse(receiptId).read(['x_state']);
    expect(doneRec?.x_state).toBe('done');
    await expect(buyerEnv.model('x_purchase_receipt_line').browse(recLineId!).write({ x_qty_received: 99 })).rejects.toThrow(/lock|frozen|read-only/i);
  }, 60_000);

  it('enforces 3-way match on qty, price (with float rounding tolerance), and VAT rate, then freezes posted bill', async () => {
    const poId = await createPo('PO-2026-004', 10, 0.3, 7);
    const actions = new ServerActionService(buyerEnv);
    await actions.run('th_purchasing.po_confirm', { model: 'x_purchase_order', ids: [poId] });
    const [poWithRec] = await buyerEnv.model('x_purchase_order').browse(poId).read(['x_receipt_id']);
    const receiptId = oneId(poWithRec?.x_receipt_id);
    await actions.run('th_purchasing.receipt_validate', { model: 'x_purchase_receipt', ids: [receiptId] });

    await actions.run('th_purchasing.create_bill', { model: 'x_purchase_order', ids: [poId] });
    const [poWithBill] = await buyerEnv.model('x_purchase_order').browse(poId).read(['x_bill_id']);
    const billId = oneId(poWithBill?.x_bill_id);
    const [billLineId] = (await buyerEnv.model('x_purchase_bill_line').search([['x_bill_id', '=', billId]])).ids;

    // Over-billed qty
    await buyerEnv.model('x_purchase_bill_line').browse(billLineId!).write({ x_qty: 12 });
    await actions.run('th_purchasing.bill_check_match', { model: 'x_purchase_bill', ids: [billId] });
    const [qtyMismatch] = await buyerEnv.model('x_purchase_bill').browse(billId).read(['x_match_status', 'x_match_note']);
    expect(qtyMismatch?.x_match_status).toBe('mismatch');
    expect(String(qtyMismatch?.x_match_note ?? '')).toMatch(/qty/i);
    await expect(actions.run('th_purchasing.bill_post', { model: 'x_purchase_bill', ids: [billId] })).rejects.toThrow(/3-way match/i);

    // Price mismatch
    await buyerEnv.model('x_purchase_bill_line').browse(billLineId!).write({ x_qty: 10, x_price_unit: 0.5 });
    await actions.run('th_purchasing.bill_check_match', { model: 'x_purchase_bill', ids: [billId] });
    const [priceMismatch] = await buyerEnv.model('x_purchase_bill').browse(billId).read(['x_match_status', 'x_match_note']);
    expect(priceMismatch?.x_match_status).toBe('mismatch');
    expect(String(priceMismatch?.x_match_note ?? '')).toMatch(/price/i);
    await expect(actions.run('th_purchasing.bill_post', { model: 'x_purchase_bill', ids: [billId] })).rejects.toThrow(/3-way match/i);

    // VAT rate mismatch
    await buyerEnv.model('x_purchase_bill_line').browse(billLineId!).write({ x_price_unit: 0.3, x_tax_rate: 10 });
    await actions.run('th_purchasing.bill_check_match', { model: 'x_purchase_bill', ids: [billId] });
    const [vatMismatch] = await buyerEnv.model('x_purchase_bill').browse(billId).read(['x_match_status', 'x_match_note']);
    expect(vatMismatch?.x_match_status).toBe('mismatch');
    expect(String(vatMismatch?.x_match_note ?? '')).toMatch(/vat/i);
    await expect(actions.run('th_purchasing.bill_post', { model: 'x_purchase_bill', ids: [billId] })).rejects.toThrow(/3-way match/i);

    // Float precision edge case: 0.1 + 0.2 === 0.30000000000000004 should match PO 0.3 at 2-decimal precision
    await buyerEnv.model('x_purchase_bill_line').browse(billLineId!).write({ x_price_unit: 0.1 + 0.2, x_tax_rate: 7 });
    await actions.run('th_purchasing.bill_post', { model: 'x_purchase_bill', ids: [billId] });
    const [postedBill] = await buyerEnv.model('x_purchase_bill').browse(billId).read(['x_state', 'x_match_status', 'x_amount_total']);
    expect(postedBill?.x_state).toBe('posted');
    expect(postedBill?.x_match_status).toBe('matched');
    expect(postedBill?.x_amount_total).toBeCloseTo(3.21, 2);

    await expect(buyerEnv.model('x_purchase_bill').browse(billId).write({ x_name: 'TAMPERED' })).rejects.toThrow(/lock|frozen|read-only/i);
    await expect(buyerEnv.model('x_purchase_bill_line').browse(billLineId!).write({ x_qty: 99 })).rejects.toThrow(/lock|frozen|read-only/i);
    await expect(buyerEnv.model('x_purchase_bill_line').browse(billLineId!).unlink()).rejects.toThrow(/lock|frozen|read-only/i);
  }, 60_000);

  it('copies received qty for partial receipts and supports multiple receipts and bills per PO', async () => {
    const poId = await createPo('PO-2026-005', 10, 100, 7);
    const actions = new ServerActionService(buyerEnv);
    await actions.run('th_purchasing.po_confirm', { model: 'x_purchase_order', ids: [poId] });

    // Receipt 1: partial receipt of 6 out of 10
    const [po1] = await buyerEnv.model('x_purchase_order').browse(poId).read(['x_receipt_id']);
    const rec1Id = oneId(po1?.x_receipt_id);
    const [rec1LineId] = (await buyerEnv.model('x_purchase_receipt_line').search([['x_receipt_id', '=', rec1Id]])).ids;
    await buyerEnv.model('x_purchase_receipt_line').browse(rec1LineId!).write({ x_qty_received: 6 });
    await actions.run('th_purchasing.receipt_validate', { model: 'x_purchase_receipt', ids: [rec1Id] });

    // Bill 1 should copy received qty (6), not ordered qty (10)
    await actions.run('th_purchasing.create_bill', { model: 'x_purchase_order', ids: [poId] });
    const [poBill1] = await buyerEnv.model('x_purchase_order').browse(poId).read(['x_bill_id']);
    const bill1Id = oneId(poBill1?.x_bill_id);
    const [bill1Line] = await buyerEnv.model('x_purchase_bill_line').searchRead([['x_bill_id', '=', bill1Id]], ['x_qty']);
    expect(Number(bill1Line?.x_qty)).toBeCloseTo(6, 4);
    await actions.run('th_purchasing.bill_post', { model: 'x_purchase_bill', ids: [bill1Id] });

    // Request Receipt 2 for the remaining 4
    await actions.run('th_purchasing.request_receipt', { model: 'x_purchase_order', ids: [poId] });
    const [po2] = await buyerEnv.model('x_purchase_order').browse(poId).read(['x_receipt_id']);
    const rec2Id = oneId(po2?.x_receipt_id);
    expect(rec2Id).not.toBe(rec1Id);
    const [rec2Line] = await buyerEnv.model('x_purchase_receipt_line').searchRead([['x_receipt_id', '=', rec2Id]], ['id', 'x_qty_received']);
    expect(Number(rec2Line?.x_qty_received)).toBeCloseTo(4, 4);

    // Over-receipt across multiple receipts (6 + 5 = 11 > 10) must be rejected
    await buyerEnv.model('x_purchase_receipt_line').browse(Number(rec2Line!.id)).write({ x_qty_received: 5 });
    await expect(actions.run('th_purchasing.receipt_validate', { model: 'x_purchase_receipt', ids: [rec2Id] })).rejects.toThrow(/over-receipt/i);

    await buyerEnv.model('x_purchase_receipt_line').browse(Number(rec2Line!.id)).write({ x_qty_received: 4 });
    await actions.run('th_purchasing.receipt_validate', { model: 'x_purchase_receipt', ids: [rec2Id] });

    // Bill 2 should copy remaining unbilled received qty (4)
    await actions.run('th_purchasing.create_bill', { model: 'x_purchase_order', ids: [poId] });
    const [poBill2] = await buyerEnv.model('x_purchase_order').browse(poId).read(['x_bill_id']);
    const bill2Id = oneId(poBill2?.x_bill_id);
    expect(bill2Id).not.toBe(bill1Id);
    const [bill2Line] = await buyerEnv.model('x_purchase_bill_line').searchRead([['x_bill_id', '=', bill2Id]], ['x_qty']);
    expect(Number(bill2Line?.x_qty)).toBeCloseTo(4, 4);
    await actions.run('th_purchasing.bill_post', { model: 'x_purchase_bill', ids: [bill2Id] });

    const allReceipts = await buyerEnv.model('x_purchase_receipt').search([['x_order_id', '=', poId]]);
    const allBills = await buyerEnv.model('x_purchase_bill').search([['x_order_id', '=', poId]]);
    expect(allReceipts.ids.length).toBe(2);
    expect(allBills.ids.length).toBe(2);
  }, 60_000);

  it('blocks PO cancel when a done receipt or posted bill exists, but allows cancelling with draft receipt/bill', async () => {
    const actions = new ServerActionService(buyerEnv);

    // Case 1: Draft receipt and draft bill only -> cancel allowed
    const draftRecPo = await createPo('PO-2026-006A', 5, 100, 7);
    await actions.run('th_purchasing.po_confirm', { model: 'x_purchase_order', ids: [draftRecPo] });
    await actions.run('th_purchasing.create_bill', { model: 'x_purchase_order', ids: [draftRecPo] });
    await actions.run('th_purchasing.po_cancel', { model: 'x_purchase_order', ids: [draftRecPo] });
    const [cancelledPo] = await buyerEnv.model('x_purchase_order').browse(draftRecPo).read(['x_state']);
    expect(cancelledPo?.x_state).toBe('cancel');

    // Case 2: Posted vendor bill exists -> cancel blocked
    const billedPo = await createPo('PO-2026-006B', 5, 100, 7);
    await actions.run('th_purchasing.po_confirm', { model: 'x_purchase_order', ids: [billedPo] });
    const [billedPoRec] = await buyerEnv.model('x_purchase_order').browse(billedPo).read(['x_receipt_id']);
    await actions.run('th_purchasing.receipt_validate', { model: 'x_purchase_receipt', ids: [oneId(billedPoRec?.x_receipt_id)] });
    await actions.run('th_purchasing.create_bill', { model: 'x_purchase_order', ids: [billedPo] });
    const [billedPoBill] = await buyerEnv.model('x_purchase_order').browse(billedPo).read(['x_bill_id']);
    await actions.run('th_purchasing.bill_post', { model: 'x_purchase_bill', ids: [oneId(billedPoBill?.x_bill_id)] });
    await expect(actions.run('th_purchasing.po_cancel', { model: 'x_purchase_order', ids: [billedPo] })).rejects.toThrow(/vendor bill/i);

    // Case 3: Done receipt exists -> cancel blocked
    const doneRecPo = await createPo('PO-2026-006C', 5, 100, 7);
    await actions.run('th_purchasing.po_confirm', { model: 'x_purchase_order', ids: [doneRecPo] });
    const [poWithRec] = await buyerEnv.model('x_purchase_order').browse(doneRecPo).read(['x_receipt_id']);
    await actions.run('th_purchasing.receipt_validate', { model: 'x_purchase_receipt', ids: [oneId(poWithRec?.x_receipt_id)] });
    await expect(actions.run('th_purchasing.po_cancel', { model: 'x_purchase_order', ids: [doneRecPo] })).rejects.toThrow(/already done/i);
  }, 60_000);

  it('denies access to users without th_purchasing group and users from another company', async () => {
    const poId = await createPo('PO-2026-007', 2, 100, 7);
    const engine = app.get(EngineService);
    const tenant = await engine.tenant(TENANT);

    // 1. User without th_purchasing group (only base.group_user)
    const [baseGroupId] = (await su.model('res.groups').search([['code', '=', 'base.group_user']], { limit: 1 })).ids;
    const [noGroupUserId] = (await su.model('res.users').create({
      name: 'No Group User',
      login: 'nogroup@lanna.test',
      company_id: companyId,
      company_ids: [companyId],
      group_ids: baseGroupId ? [{ op: 'set', ids: [baseGroupId] }] : undefined,
    })).ids;
    const noGroupEnv = tenant.env({ uid: noGroupUserId!, companyIds: [companyId] });

    await expect(noGroupEnv.model('x_purchase_order').search([])).rejects.toThrow(/not allowed|access|permission|denied/i);
    await expect(noGroupEnv.model('x_purchase_order').create({
      x_name: 'PO-DENIED',
      x_partner_id: vendorId,
      x_company_id: companyId,
    })).rejects.toThrow(/not allowed|access|permission|denied/i);
    await expect(noGroupEnv.model('x_purchase_receipt').search([])).rejects.toThrow(/not allowed|access|permission|denied/i);
    await expect(noGroupEnv.model('x_purchase_bill').search([])).rejects.toThrow(/not allowed|access|permission|denied/i);
    await expect(new ServerActionService(noGroupEnv).run('th_purchasing.po_confirm', { model: 'x_purchase_order', ids: [poId] })).rejects.toThrow(/not allowed|access|permission|denied|unavailable/i);

    // 2. User in another company (has th_purchasing.user group, but different company)
    const [otherCompanyId] = (await su.model('res.company').create({ name: 'Other Co.' })).ids;
    const [otherBuyerId] = (await su.model('res.users').create({
      name: 'Other Company Buyer',
      login: 'otherco@lanna.test',
      company_id: otherCompanyId,
      company_ids: [otherCompanyId!],
      group_ids: purchGroupId ? [{ op: 'set', ids: [purchGroupId] }] : undefined,
    })).ids;
    const otherCoEnv = tenant.env({ uid: otherBuyerId!, companyIds: [otherCompanyId!] });

    const visiblePos = await otherCoEnv.model('x_purchase_order').search([['id', '=', poId]]);
    expect(visiblePos.ids).toHaveLength(0);
    await expect(otherCoEnv.model('x_purchase_order').browse(poId).write({ x_note: 'TAMPER' })).rejects.toThrow();
    await expect(new ServerActionService(otherCoEnv).run('th_purchasing.po_confirm', { model: 'x_purchase_order', ids: [poId] })).rejects.toThrow(/forbid|record rules|access|unavailable|denied/i);
  }, 60_000);
});
