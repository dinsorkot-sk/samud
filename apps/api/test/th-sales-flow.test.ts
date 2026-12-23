import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ConfigParameterService, ServerActionService, type Env } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/engine/auth.service';
import { EngineService } from '../src/engine/engine.service';
import { PacksService } from '../src/engine/packs.service';
import { ReportPdfService } from '../src/engine/report-pdf.service';
import { printHtml } from './report-print';

const TENANT = 'salesflow';
const GUARD_TENANT = 'salesguard';
const ADMIN_PASS = 'sales-flow-admin-pass-123';
let app: INestApplication;
let base: URL;
let su: Env;
let companyId: number;
let thbId: number;
let adminToken: string;

let partnerId: number;
let uomId: number;
let taxId: number;
let prodId: number;
let salesGroupId: number;
let salesUserId: number;
let salesEnv: Env;
let orderId: number;
let invoiceId: number;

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

function oneId(value: unknown): number {
  return Array.isArray(value) ? (value[0] as number) : (value as number);
}

beforeAll(async () => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
  vi.stubEnv('SAMUD_TENANTS', `${TENANT},${GUARD_TENANT}`);
  vi.stubEnv('SAMUD_MODULES', 'base,report');
  vi.stubEnv('SAMUD_PORTAL_MODELS', 'x_sale_order');
  app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  await app.listen(0, '127.0.0.1');
  base = new URL(await app.getUrl());

  const engine = app.get(EngineService);
  const auth = app.get(AuthService);
  su = (await engine.tenant(TENANT)).env({ uid: 1 });
  [companyId] = (await su.model('res.company').search([], { limit: 1 })).ids;
  [thbId] = (await su.model('res.currency').search([['name', '=', 'THB']], { limit: 1 })).ids;
  if (thbId) await su.model('res.company').browse(companyId).write({ currency_id: thbId });
  await auth.provisionPassword(TENANT, 'admin', ADMIN_PASS);

  if (process.env.SAMUD_TEST_REAL_PDF !== '1') {
    vi.spyOn(app.get(ReportPdfService), 'render').mockResolvedValue(
      new TextEncoder().encode('%PDF-1.7\n%mock\n%%EOF\n'),
    );
  }

  const login = await post('auth/login', { tenant: TENANT, login: 'admin', password: ADMIN_PASS });
  expect(login.status).toBe(200);
  adminToken = login.body.accessToken as string;

  for (const dep of ['th_accounting', 'th_product', 'th_inventory']) {
    const depRes = await post(`packs/${dep}/apply`, { params: { company: companyId } }, adminToken);
    if (depRes.status !== 200) throw new Error(`apply ${dep} failed ${depRes.status}: ${JSON.stringify(depRes.body)}`);
    expect(depRes.status).toBe(200);
  }

  const applyRes = await post('packs/th_sales/apply', { params: { company: companyId } }, adminToken);
  if (applyRes.status !== 200) throw new Error(`apply failed ${applyRes.status}: ${JSON.stringify(applyRes.body)}`);
  expect(applyRes.status).toBe(200);

  [partnerId] = (await su.model('res.partner').create({ name: 'Siam Buyer Co.', email: 'buyer@siam.test' })).ids;
  [uomId] = (await su.model('x_uom').create({ x_name: 'Unit', x_category: 'unit', x_factor: 1, x_company_id: companyId })).ids;
  [taxId] = (await su.model('x_tax').create({ x_name: 'VAT 7%', x_amount: 7, x_price_include: false, x_company_id: companyId })).ids;
  [prodId] = (await su.model('x_product').create({
    x_name: 'Thai Silk Scarf',
    x_sku: 'SILK-01',
    x_uom_id: uomId,
    x_tax_id: taxId,
    x_list_price: 1000,
    x_company_id: companyId,
  })).ids;
  [salesGroupId] = (await su.model('res.groups').search([['code', '=', 'th_sales.user']], { limit: 1 })).ids;
  expect(salesGroupId).toBeGreaterThan(0);
  [salesUserId] = (await su.model('res.users').create({
    name: 'Sales Rep',
    login: 'salesrep@siam.test',
    company_id: companyId,
    company_ids: [companyId],
    group_ids: [{ op: 'set', ids: [salesGroupId!] }],
  })).ids;
  salesEnv = (await engine.tenant(TENANT)).env({ uid: salesUserId, companyIds: [companyId] });

  [orderId] = (await su.model('x_sale_order').create({
    x_name: 'QT-2026-001',
    x_partner_id: partnerId,
    x_user_id: salesUserId,
    x_currency_id: thbId,
    x_company_id: companyId,
    x_line_ids: [{
      op: 'create',
      values: {
        x_product_id: prodId,
        x_name: 'Thai Silk Scarf',
        x_qty: 2,
        x_uom_id: uomId,
        x_tax_id: taxId,
        x_price_unit: 1000,
        x_company_id: companyId,
      },
    }],
  })).ids;
}, 360_000);

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
});

describe('th_sales V06-T2 E2E sales flow', { timeout: 60_000 }, () => {
  it('computes quotation totals and renders the PDF quotation report', async () => {
    const [sentOrder] = await su.model('x_sale_order').browse(orderId).read(['x_state', 'x_amount_total']);
    expect(sentOrder?.x_state).toBe('draft');
    expect(sentOrder?.x_amount_total).toBeCloseTo(2140, 2);

    const [reportId] = (await su.model('ir.actions.report').search([
      ['model_name', '=', 'x_sale_order'],
      ['name', '=', 'Quotation / Sales Order'],
    ], { limit: 1 })).ids;
    expect(reportId).toBeGreaterThan(0);
    const pdfRes = await post('model/ir.actions.report/call/render_html', {
      ids: [reportId],
      args: [[orderId]],
    }, adminToken);
    expect(pdfRes.status).toBe(200);

    const quotation = await printHtml(salesEnv, [['id', '=', reportId!]], orderId, 'quotation');
    for (const text of ['ใบเสนอราคา', 'QT-2026-001', 'Siam Buyer Co.', 'Thai Silk Scarf', '2 Unit', '2,000.00', '140.00', '2,140.00']) expect(quotation).toContain(text);
    expect(quotation).not.toContain('ใบสั่งขาย');
  });

  it('validates portal link permissions and executes single-use portal sign/accept', async () => {
    const badFieldLink = await post('portal/links', {
      model: 'x_sale_order',
      recordId: orderId,
      fields: ['x_name'],
      writableFields: ['x_state'],
    }, adminToken);
    expect(badFieldLink.status).toBe(422);

    const badActionLink = await post('portal/links', {
      model: 'x_sale_order',
      recordId: orderId,
      fields: ['x_name'],
      actionKey: 'th_sales.invoice_post',
    }, adminToken);
    expect(badActionLink.status).toBe(422);

    const linkRes = await post('portal/links', {
      model: 'x_sale_order',
      recordId: orderId,
      fields: ['x_name', 'x_state', 'x_signed_by', 'x_signed_at'],
      writableFields: ['x_signed_by', 'x_signature'],
      actionKey: 'th_sales.portal_accept',
    }, adminToken);
    expect(linkRes.status).toBe(201);
    const portalToken = linkRes.body.token as string;

    const readRes = await post('portal/read', undefined, portalToken);
    expect(readRes.status).toBe(200);
    expect((readRes.body.values as Record<string, unknown>).x_state).toBe('draft');

    // Empty body / missing signature must fail without consuming the token
    const emptyActRes = await post('portal/act', {}, portalToken);
    expect(emptyActRes.status).toBeGreaterThanOrEqual(400);

    const actRes = await post('portal/act', {
      values: { x_signed_by: 'Somchai K.', x_signature: 'signed-ok' },
    }, portalToken);
    if (actRes.status !== 200) throw new Error(`actRes ${actRes.status}: ${JSON.stringify(actRes.body)}`);
    expect(actRes.status).toBe(200);
    expect((actRes.body.values as Record<string, unknown>).x_state).toBe('sale');
    expect((actRes.body.values as Record<string, unknown>).x_signed_by).toBe('Somchai K.');
    expect((actRes.body.values as Record<string, unknown>).x_signed_at).toBeTruthy();

    // Accepting twice must return 404 (single-use token consumed)
    const secondActRes = await post('portal/act', {
      values: { x_signed_by: 'Somchai K.', x_signature: 'signed-ok' },
    }, portalToken);
    expect(secondActRes.status).toBe(404);
  });

  it('creates and validates the delivery for a confirmed sales order', async () => {
    const [soWithDeliv] = await salesEnv.model('x_sale_order').browse(orderId).read(['x_delivery_id']);
    const deliveryId = oneId(soWithDeliv?.x_delivery_id);
    expect(deliveryId).toBeGreaterThan(0);

    await expect(salesEnv.model('x_sale_delivery').browse(deliveryId).write({ x_state: 'done' })).rejects.toThrow(/transition/i);
    await new ServerActionService(salesEnv).run('th_sales.delivery_validate', { model: 'x_sale_delivery', ids: [deliveryId] });
    const [doneDeliv] = await salesEnv.model('x_sale_delivery').browse(deliveryId).read(['x_state']);
    expect(doneDeliv?.x_state).toBe('done');
  });

  it('creates, updates, posts, and freezes the sales invoice', async () => {
    await new ServerActionService(salesEnv).run('th_sales.create_invoice', { model: 'x_sale_order', ids: [orderId] });
    const [soWithInv] = await salesEnv.model('x_sale_order').browse(orderId).read(['x_invoice_id']);
    invoiceId = oneId(soWithInv?.x_invoice_id);
    expect(invoiceId).toBeGreaterThan(0);

    const [draftInv] = await salesEnv.model('x_sale_invoice').browse(invoiceId).read(['x_name', 'x_state', 'x_date']);
    expect(draftInv?.x_state).toBe('draft');
    // create_invoice dates the invoice today (UTC), so it can be posted (#141)
    expect(String(draftInv?.x_date).slice(0, 10)).toBe(new Date().toISOString().slice(0, 10));
    expect(draftInv?.x_name).toMatch(/^INV\//);

    // Editing qty on a draft invoice line must recompute line & header totals
    const [draftInvLineId] = (await salesEnv.model('x_sale_invoice_line').search([['x_invoice_id', '=', invoiceId]])).ids;
    expect(draftInvLineId).toBeGreaterThan(0);
    await salesEnv.model('x_sale_invoice_line').browse(draftInvLineId!).write({ x_qty: 3 });
    const [updatedLine] = await salesEnv.model('x_sale_invoice_line').browse(draftInvLineId!).read(['x_subtotal', 'x_tax_amount', 'x_total']);
    expect(updatedLine?.x_subtotal).toBeCloseTo(3000, 2);
    expect(updatedLine?.x_tax_amount).toBeCloseTo(210, 2);
    expect(updatedLine?.x_total).toBeCloseTo(3210, 2);
    const [updatedInv] = await salesEnv.model('x_sale_invoice').browse(invoiceId).read(['x_amount_total']);
    expect(updatedInv?.x_amount_total).toBeCloseTo(3210, 2);

    await expect(salesEnv.model('x_sale_invoice').browse(invoiceId).write({ x_state: 'posted' })).rejects.toThrow(/transition/i);
    await new ServerActionService(salesEnv).run('th_sales.invoice_post', { model: 'x_sale_invoice', ids: [invoiceId] });
    const [postedInv] = await salesEnv.model('x_sale_invoice').browse(invoiceId).read(['x_name', 'x_state', 'x_amount_total']);
    expect(postedInv?.x_state).toBe('posted');
    expect(postedInv?.x_name).toMatch(/^INV\//);
    expect(postedInv?.x_amount_total).toBeCloseTo(3210, 2);

    // Posted invoice and its lines must be frozen
    await expect(salesEnv.model('x_sale_invoice').browse(invoiceId).write({ x_date: '2026-01-01' })).rejects.toThrow(/lock|read-only|frozen/i);
    const [invLineId] = (await salesEnv.model('x_sale_invoice_line').search([['x_invoice_id', '=', invoiceId]])).ids;
    await expect(salesEnv.model('x_sale_invoice_line').browse(invLineId!).write({ x_qty: 99 })).rejects.toThrow(/lock|frozen|read-only/i);
  });

  it('computes price-included VAT accurately on sales order and invoice lines', async () => {
    const [incTaxId] = (await su.model('x_tax').create({
      x_name: 'VAT 7% Included',
      x_amount: 7,
      x_price_include: true,
      x_company_id: companyId,
    })).ids;
    const [incOrderId] = (await su.model('x_sale_order').create({
      x_name: 'QT-INC-001',
      x_partner_id: partnerId,
      x_user_id: salesUserId,
      x_currency_id: thbId,
      x_company_id: companyId,
      x_line_ids: [{
        op: 'create',
        values: {
          x_product_id: prodId,
          x_name: 'Scarf VAT Included',
          x_qty: 2,
          x_uom_id: uomId,
          x_tax_id: incTaxId,
          x_price_unit: 1070,
          x_company_id: companyId,
        },
      }],
    })).ids;

    await new ServerActionService(salesEnv).run('th_sales.confirm', { model: 'x_sale_order', ids: [incOrderId!] });
    await new ServerActionService(salesEnv).run('th_sales.create_invoice', { model: 'x_sale_order', ids: [incOrderId!] });
    const [soRow] = await salesEnv.model('x_sale_order').browse(incOrderId!).read(['x_invoice_id']);
    const incInvId = oneId(soRow?.x_invoice_id);
    await new ServerActionService(salesEnv).run('th_sales.invoice_post', { model: 'x_sale_invoice', ids: [incInvId] });

    const [incInvLine] = await salesEnv.model('x_sale_invoice_line').searchRead(
      [['x_invoice_id', '=', incInvId]],
      ['x_price_include', 'x_subtotal', 'x_tax_amount', 'x_total'],
    );
    expect(incInvLine?.x_price_include).toBe(true);
    expect(incInvLine?.x_subtotal).toBeCloseTo(2000, 2);
    expect(incInvLine?.x_tax_amount).toBeCloseTo(140, 2);
    expect(incInvLine?.x_total).toBeCloseTo(2140, 2);

    const [incInv] = await salesEnv.model('x_sale_invoice').browse(incInvId).read(['x_name', 'x_amount_total']);
    expect(incInv?.x_amount_total).toBeCloseTo(2140, 2);
    expect(incInv?.x_name).toMatch(/^INV\//);
  });

  it('blocks cancelling a sales order when a posted invoice exists, and allows cancel when invoice is draft', async () => {
    const [soId] = (await su.model('x_sale_order').create({
      x_name: 'QT-INV-GUARD',
      x_partner_id: partnerId,
      x_user_id: salesUserId,
      x_currency_id: thbId,
      x_company_id: companyId,
      x_line_ids: [{
        op: 'create',
        values: {
          x_product_id: prodId,
          x_name: 'Thai Silk Scarf',
          x_qty: 1,
          x_uom_id: uomId,
          x_tax_id: taxId,
          x_price_unit: 1000,
          x_company_id: companyId,
        },
      }],
    })).ids;
    await new ServerActionService(salesEnv).run('th_sales.confirm', { model: 'x_sale_order', ids: [soId!] });
    await new ServerActionService(salesEnv).run('th_sales.create_invoice', { model: 'x_sale_order', ids: [soId!] });
    const [soRow] = await salesEnv.model('x_sale_order').browse(soId!).read(['x_invoice_id']);
    const invId = oneId(soRow?.x_invoice_id);
    await new ServerActionService(salesEnv).run('th_sales.invoice_post', { model: 'x_sale_invoice', ids: [invId] });

    await expect(
      new ServerActionService(salesEnv).run('th_sales.cancel', { model: 'x_sale_order', ids: [soId!] }),
    ).rejects.toThrow(/posted invoice already exists/i);
    expect((await salesEnv.model('x_sale_order').browse(soId!).read(['x_state']))[0]?.x_state).toBe('sale');

    const [soDraftInvId] = (await su.model('x_sale_order').create({
      x_name: 'QT-INV-DRAFT-CANCEL',
      x_partner_id: partnerId,
      x_user_id: salesUserId,
      x_currency_id: thbId,
      x_company_id: companyId,
      x_line_ids: [{
        op: 'create',
        values: {
          x_product_id: prodId,
          x_name: 'Thai Silk Scarf',
          x_qty: 1,
          x_uom_id: uomId,
          x_tax_id: taxId,
          x_price_unit: 1000,
          x_company_id: companyId,
        },
      }],
    })).ids;
    await new ServerActionService(salesEnv).run('th_sales.confirm', { model: 'x_sale_order', ids: [soDraftInvId!] });
    await new ServerActionService(salesEnv).run('th_sales.create_invoice', { model: 'x_sale_order', ids: [soDraftInvId!] });
    await new ServerActionService(salesEnv).run('th_sales.cancel', { model: 'x_sale_order', ids: [soDraftInvId!] });
    expect((await salesEnv.model('x_sale_order').browse(soDraftInvId!).read(['x_state']))[0]?.x_state).toBe('cancel');
    expect(await printHtml(salesEnv, [['model_name', '=', 'x_sale_order'], ['name', '=', 'Quotation / Sales Order']], soDraftInvId!)).toContain('ยกเลิกแล้ว');
    // The draft invoice of a cancelled order cannot be posted: no revenue and no invoice number for it
    const [cancelledSo] = await salesEnv.model('x_sale_order').browse(soDraftInvId!).read(['x_invoice_id']);
    const orphanInvId = oneId(cancelledSo?.x_invoice_id);
    await expect(
      new ServerActionService(salesEnv).run('th_sales.invoice_post', { model: 'x_sale_invoice', ids: [orphanInvId] }),
    ).rejects.toThrow(/sales order is cancelled/i);
    const [orphan] = await salesEnv.model('x_sale_invoice').browse(orphanInvId).read(['x_state', 'x_name']);
    expect(orphan?.x_state).toBe('draft');
  });

  it('lets a sales order be invoiced again after its draft invoice is cancelled', async () => {
    const [soId] = (await su.model('x_sale_order').create({
      x_name: 'QT-REINVOICE',
      x_partner_id: partnerId,
      x_user_id: salesUserId,
      x_currency_id: thbId,
      x_company_id: companyId,
      x_line_ids: [{
        op: 'create',
        values: { x_product_id: prodId, x_name: 'Thai Silk Scarf', x_qty: 1, x_uom_id: uomId, x_tax_id: taxId, x_price_unit: 1000, x_company_id: companyId },
      }],
    })).ids;
    const actions = new ServerActionService(salesEnv);
    await actions.run('th_sales.confirm', { model: 'x_sale_order', ids: [soId!] });
    await actions.run('th_sales.create_invoice', { model: 'x_sale_order', ids: [soId!] });
    const first = oneId((await salesEnv.model('x_sale_order').browse(soId!).read(['x_invoice_id']))[0]?.x_invoice_id);
    // a live draft still blocks a second invoice
    await expect(actions.run('th_sales.create_invoice', { model: 'x_sale_order', ids: [soId!] })).rejects.toThrow(/Invoice already created/);
    await actions.run('th_sales.invoice_cancel', { model: 'x_sale_invoice', ids: [first] });
    expect((await salesEnv.model('x_sale_invoice').browse(first).read(['x_state']))[0]?.x_state).toBe('cancel');
    await actions.run('th_sales.create_invoice', { model: 'x_sale_order', ids: [soId!] });
    const second = oneId((await salesEnv.model('x_sale_order').browse(soId!).read(['x_invoice_id']))[0]?.x_invoice_id);
    expect(second).not.toBe(first);
    await actions.run('th_sales.invoice_post', { model: 'x_sale_invoice', ids: [second] });
    const [posted] = await salesEnv.model('x_sale_invoice').browse(second).read(['x_state', 'x_name', 'x_order_id']);
    expect(posted?.x_state).toBe('posted');
    expect(posted?.x_name).toMatch(/^INV\//);
    expect(oneId(posted?.x_order_id)).toBe(soId);
    // once posted, the order cannot be invoiced again
    await expect(actions.run('th_sales.create_invoice', { model: 'x_sale_order', ids: [soId!] })).rejects.toThrow(/Invoice already created/);
  });

  it('finds invoices by order even when the x_invoice_id link is cleared by hand', async () => {
    const [soId] = (await su.model('x_sale_order').create({
      x_name: 'QT-UNLINKED',
      x_partner_id: partnerId,
      x_user_id: salesUserId,
      x_currency_id: thbId,
      x_company_id: companyId,
      x_line_ids: [{
        op: 'create',
        values: { x_product_id: prodId, x_name: 'Thai Silk Scarf', x_qty: 1, x_uom_id: uomId, x_tax_id: taxId, x_price_unit: 1000, x_company_id: companyId },
      }],
    })).ids;
    const actions = new ServerActionService(salesEnv);
    const clearLink = () => su.model('x_sale_order').browse(soId!).write({ x_invoice_id: false });
    await actions.run('th_sales.confirm', { model: 'x_sale_order', ids: [soId!] });
    await actions.run('th_sales.create_invoice', { model: 'x_sale_order', ids: [soId!] });
    const draft = oneId((await salesEnv.model('x_sale_order').browse(soId!).read(['x_invoice_id']))[0]?.x_invoice_id);

    // a draft invoice still blocks a new one after the link is cleared
    await clearLink();
    await expect(actions.run('th_sales.create_invoice', { model: 'x_sale_order', ids: [soId!] })).rejects.toThrow(/Invoice already created/);

    // a second invoice for the same order cannot be posted once one is posted
    const [extra] = (await su.model('x_sale_invoice').create({ x_date: '2026-07-10', x_order_id: soId, x_partner_id: partnerId, x_currency_id: thbId, x_company_id: companyId })).ids;
    await actions.run('th_sales.invoice_post', { model: 'x_sale_invoice', ids: [draft] });
    await expect(actions.run('th_sales.invoice_post', { model: 'x_sale_invoice', ids: [extra!] })).rejects.toThrow(/already posted/i);
    expect((await su.model('x_sale_invoice').browse(extra!).read(['x_state']))[0]?.x_state).toBe('draft');

    // a posted invoice blocks a new invoice and the order cancel, even without the link
    await clearLink();
    await actions.run('th_sales.invoice_cancel', { model: 'x_sale_invoice', ids: [extra!] });
    await expect(actions.run('th_sales.create_invoice', { model: 'x_sale_order', ids: [soId!] })).rejects.toThrow(/Invoice already created/);
    await expect(actions.run('th_sales.cancel', { model: 'x_sale_order', ids: [soId!] })).rejects.toThrow(/posted invoice already exists/i);
    expect((await salesEnv.model('x_sale_order').browse(soId!).read(['x_state']))[0]?.x_state).toBe('sale');
  });

  it('denies sales order and invoice access to a user without th_sales group or from another company', async () => {
    const engine = app.get(EngineService);
    const tenantHandle = await engine.tenant(TENANT);
    const [baseGroupId] = (await su.model('res.groups').search([['code', '=', 'base.group_user']], { limit: 1 })).ids;
    const [noGroupUid] = (await su.model('res.users').create({
      name: 'No Sales Group',
      login: 'nogroup@siam.test',
      company_id: companyId,
      company_ids: [companyId],
      group_ids: [{ op: 'set', ids: [baseGroupId!] }],
    })).ids;
    const noGroupEnv = tenantHandle.env({ uid: noGroupUid!, companyIds: [companyId] });

    await expect(noGroupEnv.model('x_sale_order').search([])).rejects.toThrow(/not allowed|access/i);
    await expect(noGroupEnv.model('x_sale_invoice').search([])).rejects.toThrow(/not allowed|access/i);

    const [otherCompanyId] = (await su.model('res.company').create({ name: 'Other Co.' })).ids;
    const [otherCoUid] = (await su.model('res.users').create({
      name: 'Other Co Sales',
      login: 'otherco@siam.test',
      company_id: otherCompanyId,
      company_ids: [otherCompanyId!],
      group_ids: [{ op: 'set', ids: [salesGroupId] }],
    })).ids;
    const otherCoEnv = tenantHandle.env({ uid: otherCoUid!, companyIds: [otherCompanyId!] });

    expect((await otherCoEnv.model('x_sale_order').search([['id', '=', orderId]])).ids).toEqual([]);
    expect((await otherCoEnv.model('x_sale_invoice').search([['id', '=', invoiceId]])).ids).toEqual([]);
    await expect(otherCoEnv.model('x_sale_order').browse(orderId).write({ x_name: 'CROSS-CO' })).rejects.toThrow(/access|rule|company/i);
    await expect(otherCoEnv.model('x_sale_invoice').browse(invoiceId).write({ x_name: 'CROSS-CO' })).rejects.toThrow(/access|rule|company|lock/i);
  });

  it('rejects th_sales until th_product, th_accounting, th_inventory are applied, and rejects an install older than freshFrom 1.5.0 (1.3.0)', async () => {
    const engine = app.get(EngineService);
    const packs = app.get(PacksService);
    const guardHandle = await engine.tenant(GUARD_TENANT);
    const guardEnv = guardHandle.env({ uid: 1 });
    const [guardCompanyId] = (await guardEnv.model('res.company').search([], { limit: 1 })).ids;
    if (thbId) await guardEnv.model('res.company').browse(guardCompanyId!).write({ currency_id: thbId });

    const salesPack = await packs.load('th_sales');
    await expect(
      packs.apply(guardHandle, async () => guardHandle.env({ uid: 1 }), salesPack, { company: guardCompanyId! }),
    ).rejects.toThrow(/requires th_product >= 1\.1\.0, th_accounting >= 1\.13\.0, th_inventory >= 2\.1\.0; apply th_product, th_accounting, th_inventory first/i);

    const productPack = await packs.load('th_product');
    await packs.apply(guardHandle, async () => guardHandle.env({ uid: 1 }), productPack, { company: guardCompanyId! });

    await expect(
      packs.apply(guardHandle, async () => guardHandle.env({ uid: 1 }), salesPack, { company: guardCompanyId! }),
    ).rejects.toThrow(/requires th_accounting >= 1\.13\.0, th_inventory >= 2\.1\.0; apply th_accounting, th_inventory first/i);

    const accountingPack = await packs.load('th_accounting');
    await packs.apply(guardHandle, async () => guardHandle.env({ uid: 1 }), accountingPack, { company: guardCompanyId! });
    await expect(
      packs.apply(guardHandle, async () => guardHandle.env({ uid: 1 }), salesPack, { company: guardCompanyId! }),
    ).rejects.toThrow(/requires th_inventory >= 2\.1\.0; apply th_inventory first/i);

    const inventoryPack = await packs.load('th_inventory');
    await packs.apply(guardHandle, async () => guardHandle.env({ uid: 1 }), inventoryPack, { company: guardCompanyId! });

    await new ConfigParameterService(guardEnv).set('pack.th_sales.version', '1.3.0');
    await expect(
      packs.apply(guardHandle, async () => guardHandle.env({ uid: 1 }), salesPack, { company: guardCompanyId! }),
    ).rejects.toThrow(/cannot be applied over an older install \(1\.3\.0\)/i);
  }, 240_000);
});

describe('form preview (server totals without saving)', { timeout: 60_000 }, () => {
  it('previews a new order and an edit with the same totals as saving, and saves nothing', async () => {
    const before = await su.model('x_sale_order').searchCount([]);
    const lines = await su.model('x_sale_order_line').searchCount([]);
    const line = { op: 'create', values: { x_product_id: prodId, x_name: 'Thai Silk Scarf', x_qty: 3, x_uom_id: uomId, x_tax_id: taxId, x_price_unit: 1000, x_company_id: companyId } };
    const fields = ['x_amount_untaxed', 'x_amount_tax', 'x_amount_total'];
    const created = await post('model/x_sale_order/preview', {
      values: { x_partner_id: partnerId, x_user_id: salesUserId, x_currency_id: thbId, x_company_id: companyId, x_line_ids: [line] }, fields,
    }, adminToken);
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.body.values).toEqual({ x_amount_untaxed: 3000, x_amount_tax: 210, x_amount_total: 3210 });

    // earlier tests confirm the shared order: edit a fresh draft one
    const [draftId] = (await su.model('x_sale_order').create({
      x_name: 'QT-PREVIEW', x_partner_id: partnerId, x_user_id: salesUserId, x_currency_id: thbId, x_company_id: companyId,
      x_line_ids: [{ op: 'create', values: { ...line.values, x_qty: 2 } }],
    })).ids;
    const savedBefore = await su.model('x_sale_order').searchCount([]);
    const linesBefore = await su.model('x_sale_order_line').searchCount([]);
    const edited = await post('model/x_sale_order/preview', { id: draftId, values: { x_line_ids: [line] }, fields }, adminToken);
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect((edited.body.values as Record<string, number>).x_amount_total).toBeCloseTo(5350, 2);

    expect(savedBefore).toBe(before + 1);
    expect(linesBefore).toBe(lines + 1);
    expect(await su.model('x_sale_order').searchCount([])).toBe(savedBefore);
    expect(await su.model('x_sale_order_line').searchCount([])).toBe(linesBefore);
    const [order] = await su.model('x_sale_order').browse(draftId!).read(['x_amount_total']);
    expect(order?.x_amount_total).toBeCloseTo(2140, 2);
  });

  it('reports validation errors like a save would', async () => {
    const res = await post('model/x_sale_order/preview', { values: { x_company_id: companyId }, fields: ['x_amount_total'] }, adminToken);
    expect(res.status, JSON.stringify(res.body)).toBe(422);
  });
});
