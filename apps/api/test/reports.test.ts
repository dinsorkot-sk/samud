import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ExternalIdService, writeModuleUi, type Env } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/engine/auth.service';
import { EngineService } from '../src/engine/engine.service';
import { ReportPdfService, REPORT_PDF_CSP, loadEmbeddedFontCss } from '../src/engine/report-pdf.service';

const TENANT = 'reports';
const adminPassword = 'reports-test-admin-password-unique';
const memberPassword = 'reports-test-member-password-unique';
let app: INestApplication;
let base: URL;
let engine: EngineService;
let su: Env;
let partnerId: number;

async function post(path: string, body?: unknown, token?: string) {
  const response = await fetch(new URL(`/api/${path}`, base), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) as Record<string, unknown> : {} };
}

async function postBinary(path: string, body: unknown, token?: string) {
  const response = await fetch(new URL(`/api/${path}`, base), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return {
    status: response.status,
    contentType: response.headers.get('content-type'),
    disposition: response.headers.get('content-disposition'),
    bytes: new Uint8Array(await response.arrayBuffer()),
  };
}

async function session(login: string, password: string): Promise<string> {
  const result = await post('auth/login', { tenant: TENANT, login, password });
  expect(result.status).toBe(200);
  return result.body.accessToken as string;
}

beforeAll(async () => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
  vi.stubEnv('SAMUD_TENANTS', TENANT);
  vi.stubEnv('SAMUD_MODULES', 'base,report');
  app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  await app.listen(0, '127.0.0.1');
  base = new URL(await app.getUrl());
  engine = app.get(EngineService);
  const auth = app.get(AuthService);
  su = (await engine.tenant(TENANT)).env({ uid: 1 });
  const [companyId] = (await su.model('res.company').search([], { limit: 1 })).ids;
  const [groupId] = (await su.model('res.groups').search([['code', '=', 'base.group_user']])).ids;
  await su.model('res.users').create({
    name: 'Report member', login: 'report-member', company_id: companyId, company_ids: [companyId], group_ids: [groupId],
  });
  [partnerId] = (await su.model('res.partner').create({ name: 'Ada & Sons', email: 'ada@example.test' })).ids;
  await auth.provisionPassword(TENANT, 'admin', adminPassword);
  await auth.provisionPassword(TENANT, 'report-member', memberPassword);
  if (process.env.SAMUD_TEST_REAL_PDF !== '1') {
    vi.spyOn(app.get(ReportPdfService), 'render').mockResolvedValue(
      new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n'),
    );
  }
}, 60_000);

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
});

describe('HTML reports through the generic API', () => {
  it('renders a bounded report as the caller and escapes record values', async () => {
    const admin = await session('admin', adminPassword);
    const created = await post('model/ir.actions.report/create', { values: {
      name: 'Partner summary',
      model_name: 'res.partner',
      body_html: '<h1>{{ name }}</h1><p>{{ email }}</p>',
    } }, admin);
    expect(created.status).toBe(200);
    const [reportId] = created.body.ids as number[];

    const result = await post('model/ir.actions.report/call/render_html', {
      ids: [reportId], args: [[partnerId]],
    }, admin);
    expect(result.status).toBe(200);
    expect(result.body.result).toEqual([{
      res_id: partnerId,
      format: 'html',
      contentType: 'text/html',
      content: '<h1>Ada &amp; Sons</h1><p>ada@example.test</p>',
    }]);
  });

  it('checks report and source-record permissions for every caller', async () => {
    const admin = await session('admin', adminPassword);
    const member = await session('report-member', memberPassword);
    const created = await post('model/ir.actions.report/create', { values: {
      name: 'Partner summary',
      model_name: 'res.partner',
      body_html: '<p>{{ name }}</p>',
    } }, admin);
    expect(created.status).toBe(200);
    const [reportId] = created.body.ids as number[];

    const deniedWrite = await post('model/ir.actions.report/write', {
      ids: [reportId], values: { name: 'Changed by member' },
    }, member);
    expect(deniedWrite.status).toBe(403);

    const rendered = await post('model/ir.actions.report/call/render_html', {
      ids: [reportId], args: [[partnerId]],
    }, member);
    expect(rendered.status).toBe(200);
    expect(rendered.body.result).toEqual([expect.objectContaining({ content: '<p>Ada &amp; Sons</p>' })]);

    const missingRecord = await post('model/ir.actions.report/call/render_html', {
      ids: [reportId], args: [[2_000_000_000]],
    }, member);
    expect(missingRecord.status).toBeGreaterThanOrEqual(400);
  });
});

describe('PDF reports through the API', () => {
  it('renders a Thai multipage PDF through a standard report action', async () => {
    const admin = await session('admin', adminPassword);
    const handle = await engine.tenant(TENANT);
    const [id] = (await su.model('ir.actions.report').create({
      name: 'ใบแจ้งหนี้', model_name: 'res.partner',
      body_html: '<h1>ใบแจ้งหนี้ {{ name }}</h1>' + '<p>รายละเอียดรายการสินค้าและบริการ</p>'.repeat(120),
      paper_format: { size: 'A5', marginsMm: { top: 8, bottom: 8 } },
    })).ids;
    await new ExternalIdService(su).bind('pack_pdf_action', 'thai_template', 'ir.actions.report', id!);
    await writeModuleUi(handle.driver, 'pack_pdf_action', handle.registry.models, [], [{
      xmlId: 'print', type: 'report', model: 'res.partner', name: 'Thai PDF',
      context: { report_xml_id: 'pack_pdf_action.thai_template' },
    }], []);
    const result = await postBinary('ui/action/pack_pdf_action.print/pdf', { recordId: partnerId }, admin);
    expect(result.status).toBe(200);
    expect(result.disposition).toContain('report-pack_pdf_action.print-');
    expect(Buffer.from(result.bytes).toString('ascii', 0, 5)).toBe('%PDF-');
    if (process.env.SAMUD_TEST_REAL_PDF === '1') {
      expect(Buffer.from(result.bytes).toString('latin1').match(/\/Type\s*\/Page\b/g)?.length).toBeGreaterThan(1);
    }
  }, 30_000);

  it('returns a PDF attachment with a valid PDF signature', async () => {
    const admin = await session('admin', adminPassword);
    const created = await post('model/ir.actions.report/create', { values: {
      name: 'Partner PDF',
      model_name: 'res.partner',
      body_html: '<h1>{{ name }}</h1><p>{{ email }}</p>',
    } }, admin);
    expect(created.status).toBe(200);
    const [reportId] = created.body.ids as number[];

    const denied = await postBinary(`reports/${reportId}/pdf`, { recordId: partnerId });
    expect(denied.status).toBe(401);
    const response = await postBinary(`reports/${reportId}/pdf`, { recordId: partnerId }, admin);
    expect(response.status).toBe(200);
    expect(response.contentType).toContain('application/pdf');
    expect(response.disposition).toMatch(/^attachment; filename="report-\d+-\d+\.pdf"$/);
    expect(new TextDecoder().decode(response.bytes.slice(0, 5))).toBe('%PDF-');
    expect(response.bytes.length).toBeGreaterThan(100);
  }, 30_000);

  it('embeds IBM Plex Sans Thai WOFF2 @font-face, enforces data-only font/img CSP, and formats header/footer chrome', () => {
    expect(REPORT_PDF_CSP).toContain("default-src 'none'");
    expect(REPORT_PDF_CSP).toContain('font-src data:');
    expect(REPORT_PDF_CSP).toContain('img-src data:');
    expect(REPORT_PDF_CSP).toContain("connect-src 'none'");

    const fontCss = loadEmbeddedFontCss();
    expect(fontCss).toContain("font-family:'IBM Plex Sans Thai'");
    expect(fontCss).toContain('font-weight:400');
    expect(fontCss).toContain('font-weight:700');
    expect(fontCss).toContain('data:font/woff2;base64,');
    // Thai and Latin, regular and bold: digits must not fall back to a font of the server
    expect(fontCss.match(/@font-face/g)).toHaveLength(4);
    expect(fontCss.match(/unicode-range/g)).toHaveLength(2);

    const pdfService = new ReportPdfService();
    const docHtml = pdfService.buildDocumentHtml('<h1>ใบกำกับภาษี</h1>');
    expect(docHtml).toContain(`content="${REPORT_PDF_CSP}"`);
    expect(docHtml).toContain("font-family:'IBM Plex Sans Thai',Arial,sans-serif");
    expect(docHtml).toContain('data:font/woff2;base64,');
    expect(docHtml).toContain('<h1>ใบกำกับภาษี</h1>');

    const footerChrome = pdfService.buildChromeTemplate(
      '<div>หน้า <span class="pageNumber"></span> / <span class="totalPages"></span></div>',
    );
    expect(footerChrome).toContain('data:font/woff2;base64,');
    expect(footerChrome).toContain('<span class="pageNumber"></span>');
    expect(footerChrome).toContain('<span class="totalPages"></span>');
    expect(pdfService.buildChromeTemplate('')).toBe('<span></span>');
  });

  it('passes sanitized header_html and footer_html through the PDF API endpoint', async () => {
    const admin = await session('admin', adminPassword);
    const created = await post('model/ir.actions.report/create', { values: {
      name: 'Partner PDF with Chrome',
      model_name: 'res.partner',
      body_html: '<h1>{{ name }}</h1>',
      header_html: '<div>{{ name }}<script>alert(1)</script></div>',
      footer_html: '<div>Page <span class="pageNumber"></span> / <span class="totalPages"></span></div>',
    } }, admin);
    expect(created.status).toBe(200);
    const [reportId] = created.body.ids as number[];

    const renderSpy = vi.mocked(app.get(ReportPdfService).render);
    if (process.env.SAMUD_TEST_REAL_PDF !== '1') renderSpy.mockClear();

    const response = await postBinary(`reports/${reportId}/pdf`, { recordId: partnerId }, admin);
    expect(response.status).toBe(200);
    if (process.env.SAMUD_TEST_REAL_PDF !== '1') {
      expect(renderSpy).toHaveBeenCalledTimes(1);
      const [, layout] = renderSpy.mock.calls[0]!;
      expect(layout.headerHtml).toBe('<div>Ada &amp; Sons</div>');
      expect(layout.footerHtml).toBe('<div>Page <span class="pageNumber"></span> / <span class="totalPages"></span></div>');
    }
  }, 30_000);
});

describe('drag-and-drop report designer API', () => {
  it('shows a sample and previews an unsaved layout to administrators only', async () => {
    const admin = await session('admin', adminPassword);
    const member = await session('report-member', memberPassword);
    const layout = {
      version: 1, size: 'A5', style: 'plain', color: '#1d5fd1', logo: null, page: 'off',
      bands: { ph: [[{ key: 'title', align: 'L' }]], head: [], sum: [[{ key: 'note', align: 'L', text: 'See <you>' }]] },
      columns: [{ key: 'item', label: 'Item' }],
    };
    const created = await post('model/ir.actions.report/create', { values: {
      name: 'Arranged', model_name: 'res.partner', body_html: '<p>code</p>',
      design_source: {
        version: 1, lang: 'en_US', pageLabel: 'Page', lines: 'child_ids',
        pieces: { title: { label: 'Title', template: '<b>{{ name }}</b>' } },
        columns: { item: { label: 'Item', template: '{{ line.name }}' } },
        default: layout,
      },
    } }, admin);
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const [reportId] = created.body.ids as number[];

    const sample = await post(`reports/${reportId}/design-sample`, { recordId: partnerId }, admin);
    expect(sample.status).toBe(200);
    expect(sample.body).toMatchObject({ record: { id: partnerId }, current: null });
    expect(sample.body.fontCss).toContain('@font-face');
    for (const [token, status] of [[undefined, 401], [member, 403]] as const) {
      expect((await post(`reports/${reportId}/design-sample`, {}, token)).status).toBe(status);
      expect((await post(`reports/${reportId}/design-preview`, { recordId: partnerId, design: layout }, token)).status).toBe(status);
    }

    const pdf = await postBinary(`reports/${reportId}/design-preview`, { recordId: partnerId, design: layout }, admin);
    expect(pdf.status).toBe(200);
    expect(pdf.contentType).toContain('application/pdf');
    if (process.env.SAMUD_TEST_REAL_PDF !== '1') {
      expect(vi.mocked(app.get(ReportPdfService).render).mock.lastCall![0]).toContain('See &lt;you&gt;');
    }
    const bad = await post(`reports/${reportId}/design-preview`, { recordId: partnerId, design: { ...layout, color: 'red;}' } }, admin);
    expect(bad.status).toBeGreaterThanOrEqual(400);
    expect(bad.status).toBeLessThan(500);
    const [stored] = await su.model('ir.actions.report').browse(reportId!).read(['design', 'body_html']);
    expect(stored).toMatchObject({ design: null, body_html: '<p>code</p>' });
  }, 30_000);
});
