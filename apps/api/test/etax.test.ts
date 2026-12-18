import 'reflect-metadata';
import { Module, type INestApplication } from '@nestjs/common';
import { APP_FILTER, NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuthController } from '../src/engine/auth.controller';
import { AuthService } from '../src/engine/auth.service';
import { EngineController } from '../src/engine/engine.controller';
import { EngineService } from '../src/engine/engine.service';
import { EngineErrorFilter } from '../src/engine/errors.filter';
import { LicenseService } from '../src/engine/license.service';
import { PacksService } from '../src/engine/packs.service';
import { ReportPdfService } from '../src/engine/report-pdf.service';
import { SmtpMailService } from '../src/engine/smtp-mail.service';
import {
  buildEtaxInvoiceXml,
  escapeXml,
  isValidThaiBranchCode,
  isValidThaiTaxId,
  validateEtaxInvoice,
  type EtaxInvoiceInput,
} from '../src/engine/etax/etax-xml.builder';
import { SandboxEtaxGateway } from '../src/engine/etax/etax-gateway';
import { EtaxController } from '../src/engine/etax/etax.controller';

const VALID_SELLER_TAX_ID = '0105556000017';
const VALID_BUYER_TAX_ID = '0105561000020';

function validTaxInvoiceInput(overrides: Partial<EtaxInvoiceInput> = {}): EtaxInvoiceInput {
  return {
    documentTypeCode: '388',
    documentNumber: 'INV-2026-0001',
    issueDate: '2026-05-15',
    currencyCode: 'THB',
    seller: {
      name: 'บริษัท เน็กซ่า เทคโนโลยี จำกัด',
      taxId: VALID_SELLER_TAX_ID,
      branchCode: '00000',
      street: '123 ถนนสุขุมวิท',
      city: 'กรุงเทพมหานคร',
      postalCode: '10110',
      countryCode: 'TH',
      email: 'billing@nexa.co.th',
    },
    buyer: {
      name: 'บริษัท สยาม คอมเมิร์ซ & ซัพพลาย จำกัด',
      taxId: VALID_BUYER_TAX_ID,
      branchCode: '00001',
      street: '88 ถนนรัชดาภิเษก',
      city: 'กรุงเทพมหานคร',
      postalCode: '10400',
      countryCode: 'TH',
    },
    lines: [
      {
        lineId: '1',
        description: 'ค่าบริการระบบ ERP <Enterprise> "Pro"',
        quantity: 1,
        unitCode: 'C62',
        unitPrice: 10000,
        lineTotal: 10000,
        vatRate: 7,
      },
    ],
    untaxedAmount: 10000,
    vatRate: 7,
    vatAmount: 700,
    grandTotal: 10700,
    creationDateTime: '2026-05-15T09:30:00',
    ...overrides,
  };
}

describe('Thai e-Tax Invoice XML builder & validator', () => {
  it('validates 13-digit Thai Tax ID check digits and 5-digit branch codes', () => {
    expect(isValidThaiTaxId(VALID_SELLER_TAX_ID)).toBe(true);
    expect(isValidThaiTaxId(VALID_BUYER_TAX_ID)).toBe(true);
    expect(isValidThaiTaxId('0105556000018')).toBe(false); // wrong check digit
    expect(isValidThaiTaxId('010555600001')).toBe(false); // 12 digits
    expect(isValidThaiTaxId('010555600001A')).toBe(false); // non-digit

    expect(isValidThaiBranchCode('00000')).toBe(true);
    expect(isValidThaiBranchCode('00012')).toBe(true);
    expect(isValidThaiBranchCode('0001')).toBe(false);
    expect(isValidThaiBranchCode('ABCDE')).toBe(false);
  });

  it('validates valid Tax Invoice (388), Credit Note (81), and Debit Note (80)', () => {
    expect(validateEtaxInvoice(validTaxInvoiceInput())).toEqual({ valid: true, errors: [], warnings: [] });

    const cn = validateEtaxInvoice(validTaxInvoiceInput({
      documentTypeCode: '81',
      documentNumber: 'CN-2026-0001',
      originalDocumentNumber: 'INV-2026-0001',
      originalDocumentDate: '2026-05-10',
      purpose: 'Goods returned',
    }));
    expect(cn.valid).toBe(true);
    expect(cn.errors).toEqual([]);

    const dn = validateEtaxInvoice(validTaxInvoiceInput({
      documentTypeCode: '80',
      documentNumber: 'DN-2026-0001',
      originalDocumentNumber: 'INV-2026-0001',
      purpose: 'Price adjustment',
    }));
    expect(dn.valid).toBe(true);
  });

  it('reports validation errors for invalid RD fields and totals', () => {
    const res = validateEtaxInvoice(validTaxInvoiceInput({
      documentTypeCode: '81',
      currencyCode: 'USD',
      issueDate: '2026-02-30',
      seller: { name: 'Seller', taxId: '1234567890123', branchCode: '001' },
      buyer: { name: '', taxId: 'bad', branchCode: '00000' },
      lines: [],
      vatAmount: 500,
      grandTotal: 10999,
    }));
    expect(res.valid).toBe(false);
    const codes = res.errors.map((e) => e.code);
    expect(codes).toContain('ETAX_CURRENCY');
    expect(codes).toContain('ETAX_ISSUE_DATE');
    expect(codes).toContain('ETAX_SELLER_TAX_ID');
    expect(codes).toContain('ETAX_SELLER_BRANCH');
    expect(codes).toContain('ETAX_BUYER_NAME');
    expect(codes).toContain('ETAX_BUYER_TAX_ID');
    expect(codes).toContain('ETAX_ORIGIN_DOC');
    expect(codes).toContain('ETAX_LINES_EMPTY');
    expect(codes).toContain('ETAX_VAT_MISMATCH');
    expect(codes).toContain('ETAX_TOTAL_MISMATCH');
  });

  it('builds well-formed XML-escaped ETDA TaxInvoice_CrossIndustryInvoice v2.0 XML', () => {
    expect(escapeXml(`a & b < c > "d" 'e'`)).toBe('a &amp; b &lt; c &gt; &quot;d&quot; &apos;e&apos;');

    const xml = buildEtaxInvoiceXml(validTaxInvoiceInput());
    expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(xml).toContain('xmlns:rsm="urn:etda:uncefact:data:standard:TaxInvoice_CrossIndustryInvoice:2"');
    expect(xml).toContain('<ram:ID schemeAgencyID="ETDA" schemeVersionID="v2.0">ER3-2560</ram:ID>');
    expect(xml).toContain('<ram:ID>INV-2026-0001</ram:ID>');
    expect(xml).toContain('<ram:Name>ใบกำกับภาษี</ram:Name>');
    expect(xml).toContain('<ram:TypeCode>388</ram:TypeCode>');
    expect(xml).toContain(`<ram:ID schemeID="TXID">${VALID_SELLER_TAX_ID}00000</ram:ID>`);
    expect(xml).toContain(`<ram:ID schemeID="TXID">${VALID_BUYER_TAX_ID}00001</ram:ID>`);
    expect(xml).toContain('บริษัท สยาม คอมเมิร์ซ &amp; ซัพพลาย จำกัด');
    expect(xml).toContain('ค่าบริการระบบ ERP &lt;Enterprise&gt; &quot;Pro&quot;');
    expect(xml).toContain('<ram:InvoiceCurrencyCode>THB</ram:InvoiceCurrencyCode>');
    expect(xml).toContain('<ram:CalculatedRate>7.00</ram:CalculatedRate>');
    expect(xml).toContain('<ram:BasisAmount currencyID="THB">10000.00</ram:BasisAmount>');
    expect(xml).toContain('<ram:CalculatedAmount currencyID="THB">700.00</ram:CalculatedAmount>');
    expect(xml).toContain('<ram:GrandTotalAmount currencyID="THB">10700.00</ram:GrandTotalAmount>');
  });

  it('submits valid XML through SandboxEtaxGateway and rejects non-XML', async () => {
    const gateway = new SandboxEtaxGateway();
    const xml = buildEtaxInvoiceXml(validTaxInvoiceInput());
    const ok = await gateway.submit(xml, {
      documentNumber: 'INV-2026-0001',
      documentTypeCode: '388',
      sellerTaxId: VALID_SELLER_TAX_ID,
    });
    expect(ok.accepted).toBe(true);
    expect(ok.mode).toBe('sandbox');
    expect(ok.referenceId).toMatch(/^SANDBOX-ETAX-[A-F0-9]{12}$/);

    const bad = await gateway.submit('not-xml', {
      documentNumber: 'INV-2026-0001',
      documentTypeCode: '388',
      sellerTaxId: VALID_SELLER_TAX_ID,
    });
    expect(bad.accepted).toBe(false);
  });
});

@Module({
  controllers: [AuthController, EngineController, EtaxController],
  providers: [
    EngineService,
    AuthService,
    PacksService,
    ReportPdfService,
    SmtpMailService,
    LicenseService,
    { provide: APP_FILTER, useClass: EngineErrorFilter },
  ],
})
class EtaxTestModule {}

describe('EtaxController HTTP integration', () => {
  const adminPassword = 'etax-admin-password-unique';
  const restrictedPassword = 'etax-restricted-password-unique';
  let app: INestApplication;
  let base: URL;
  let adminToken: string;
  let restrictedToken: string;
  let draftInvoiceId: number;
  let postedInvoiceId: number;
  let invalidInvoiceId: number;

  async function post(path: string, body?: unknown, token?: string) {
    const response = await fetch(new URL(`/api/${path}`, base), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) as Record<string, unknown> : {} };
  }

  beforeAll(async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('NEXA_DB', 'pglite');
    vi.stubEnv('NEXA_DATA_DIR', ':memory:');
    vi.stubEnv('NEXA_TENANTS', 'etax_t1');
    vi.stubEnv('NEXA_MODULES', 'base');

    app = await NestFactory.create(EtaxTestModule, { logger: false, abortOnError: false });
    await app.listen(0, '127.0.0.1');
    base = new URL(await app.getUrl());

    const engine = app.get(EngineService);
    const auth = app.get(AuthService);
    const su = (await engine.tenant('etax_t1')).env({ uid: 1 });
    const [companyId] = (await su.model('res.company').search([], { limit: 1 })).ids;
    const [userGroupId] = (await su.model('res.groups').search([['code', '=', 'base.group_user']])).ids;

    // Provision users
    await su.model('res.users').create({
      name: 'Restricted User',
      login: 'restricted_user',
      company_id: companyId,
      company_ids: [companyId],
      group_ids: [userGroupId],
    });
    await auth.provisionPassword('etax_t1', 'admin', adminPassword);
    await auth.provisionPassword('etax_t1', 'restricted_user', restrictedPassword);

    const adminLogin = await post('auth/login', { tenant: 'etax_t1', login: 'admin', password: adminPassword });
    expect(adminLogin.status).toBe(200);
    adminToken = adminLogin.body.accessToken as string;

    const restrictedLogin = await post('auth/login', { tenant: 'etax_t1', login: 'restricted_user', password: restrictedPassword });
    expect(restrictedLogin.status).toBe(200);
    restrictedToken = restrictedLogin.body.accessToken as string;

    // Create minimal x_move and x_move_line models via Studio API
    expect((await post('studio/model', { name: 'x_move', description: 'Journal Entries & Invoices' }, adminToken)).status).toBe(200);
    for (const field of [
      { model: 'x_move', name: 'x_name', type: 'char' },
      { model: 'x_move', name: 'x_move_type', type: 'char' },
      { model: 'x_move', name: 'x_state', type: 'char' },
      { model: 'x_move', name: 'x_date', type: 'date' },
      { model: 'x_move', name: 'x_company_id', type: 'many2one', comodel: 'res.company' },
      { model: 'x_move', name: 'x_partner_id', type: 'many2one', comodel: 'res.partner' },
      { model: 'x_move', name: 'x_currency_id', type: 'many2one', comodel: 'res.currency' },
      { model: 'x_move', name: 'x_vat_rate', type: 'float' },
      { model: 'x_move', name: 'x_amount_untaxed', type: 'float' },
      { model: 'x_move', name: 'x_amount_vat', type: 'float' },
      { model: 'x_move', name: 'x_amount_total', type: 'float' },
    ]) {
      expect((await post('studio/field', field, adminToken)).status).toBe(200);
    }

    expect((await post('studio/model', { name: 'x_move_line', description: 'Journal Items' }, adminToken)).status).toBe(200);
    for (const field of [
      { model: 'x_move_line', name: 'x_move_id', type: 'many2one', comodel: 'x_move' },
      { model: 'x_move_line', name: 'x_name', type: 'char' },
      { model: 'x_move_line', name: 'x_role', type: 'char' },
      { model: 'x_move_line', name: 'x_debit', type: 'float' },
      { model: 'x_move_line', name: 'x_credit', type: 'float' },
    ]) {
      expect((await post('studio/field', field, adminToken)).status).toBe(200);
    }

    // Configure seller company partner Tax ID, THB currency, and buyer partners
    const freshSu = (await engine.tenant('etax_t1')).env({ uid: 1 });
    const [company] = await freshSu.model('res.company').browse([companyId!]).read(['partner_id']);
    await freshSu.model('res.company').browse([companyId!]).write({ name: 'บริษัท เน็กซ่า จำกัด' });
    await freshSu.model('res.partner').browse([company!.partner_id as number]).write({
      vat: VALID_SELLER_TAX_ID,
      street: '100 Sukhumvit Rd',
      city: 'Bangkok',
      zip: '10110',
    });

    const [thbId] = (await freshSu.model('res.currency').search([['name', '=', 'THB']], { limit: 1 })).ids;
    const validBuyer = await freshSu.model('res.partner').create({
      name: 'Siam Customer Co., Ltd.',
      vat: VALID_BUYER_TAX_ID,
      street: '99 Rama 9 Rd',
      city: 'Bangkok',
      zip: '10310',
    });
    const invalidBuyer = await freshSu.model('res.partner').create({
      name: 'Invalid TaxID Customer',
      vat: '0000000000000',
    });

    const draft = await freshSu.model('x_move').create({
      x_name: 'INV-DRAFT-1',
      x_move_type: 'out_invoice',
      x_state: 'draft',
      x_date: '2026-05-15',
      x_company_id: companyId,
      x_partner_id: validBuyer.ids[0],
      x_currency_id: thbId,
      x_vat_rate: 7,
      x_amount_untaxed: 1000,
      x_amount_vat: 70,
      x_amount_total: 1070,
    });
    draftInvoiceId = draft.ids[0]!;

    const posted = await freshSu.model('x_move').create({
      x_name: 'INV-2026-0100',
      x_move_type: 'out_invoice',
      x_state: 'posted',
      x_date: '2026-05-15',
      x_company_id: companyId,
      x_partner_id: validBuyer.ids[0],
      x_currency_id: thbId,
      x_vat_rate: 7,
      x_amount_untaxed: 5000,
      x_amount_vat: 350,
      x_amount_total: 5350,
    });
    postedInvoiceId = posted.ids[0]!;
    await freshSu.model('x_move_line').create({
      x_move_id: postedInvoiceId,
      x_name: 'ERP Subscription (Annual)',
      x_role: 'base',
      x_debit: 0,
      x_credit: 5000,
    });

    const invalidPosted = await freshSu.model('x_move').create({
      x_name: 'INV-2026-0101',
      x_move_type: 'out_invoice',
      x_state: 'posted',
      x_date: '2026-05-15',
      x_company_id: companyId,
      x_partner_id: invalidBuyer.ids[0],
      x_currency_id: thbId,
      x_vat_rate: 7,
      x_amount_untaxed: 2000,
      x_amount_vat: 140,
      x_amount_total: 2140,
    });
    invalidInvoiceId = invalidPosted.ids[0]!;
    await freshSu.model('x_move_line').create({
      x_move_id: invalidInvoiceId,
      x_name: 'Consulting',
      x_role: 'base',
      x_debit: 0,
      x_credit: 2000,
    });
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    vi.unstubAllEnvs();
  });

  it('requires authentication and enforces caller ACLs on x_move', async () => {
    expect((await post(`connectors/etax/invoice/${postedInvoiceId}/xml`)).status).toBe(401);
    expect((await post(`connectors/etax/invoice/${postedInvoiceId}/validate`)).status).toBe(401);
    expect((await post(`connectors/etax/invoice/${postedInvoiceId}/xml`, {}, restrictedToken)).status).toBe(403);
  });

  it('rejects draft invoices and returns validation errors for invalid RD data', async () => {
    const draftRes = await post(`connectors/etax/invoice/${draftInvoiceId}/xml`, {}, adminToken);
    expect(draftRes.status).toBe(422);

    const invalidVal = await post(`connectors/etax/invoice/${invalidInvoiceId}/validate`, {}, adminToken);
    expect(invalidVal.status).toBe(200);
    expect(invalidVal.body.valid).toBe(false);
    expect(Array.isArray(invalidVal.body.errors)).toBe(true);

    const invalidXml = await post(`connectors/etax/invoice/${invalidInvoiceId}/xml`, {}, adminToken);
    expect(invalidXml.status).toBe(422);
  });

  it('validates and generates ETDA CII XML for a posted invoice', async () => {
    const val = await post(`connectors/etax/invoice/${postedInvoiceId}/validate`, {}, adminToken);
    expect(val.status).toBe(200);
    expect(val.body).toMatchObject({
      valid: true,
      errors: [],
      documentTypeCode: '388',
      documentNumber: 'INV-2026-0100',
    });

    const xmlRes = await post(`connectors/etax/invoice/${postedInvoiceId}/xml`, {}, adminToken);
    expect(xmlRes.status).toBe(200);
    expect(xmlRes.body.filename).toBe('etax_388_INV-2026-0100.xml');
    expect(String(xmlRes.body.xml)).toContain('<ram:ID>INV-2026-0100</ram:ID>');
    expect(String(xmlRes.body.xml)).toContain(`<ram:ID schemeID="TXID">${VALID_SELLER_TAX_ID}00000</ram:ID>`);
    expect(String(xmlRes.body.xml)).toContain(`<ram:ID schemeID="TXID">${VALID_BUYER_TAX_ID}00000</ram:ID>`);
    expect(String(xmlRes.body.xml)).toContain('<ram:GrandTotalAmount currencyID="THB">5350.00</ram:GrandTotalAmount>');
  });
});
