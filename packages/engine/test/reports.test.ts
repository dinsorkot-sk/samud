import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AccessError, ModuleCatalog, PgliteTenantManager, ValidationError, baseModule, type Env, type ModuleManifest } from '../src/index.js';
import { mailModule } from '../src/mail/index.js';
import { ReportService, reportModule, type PdfRenderer } from '../src/report/index.js';

const reportFixture: ModuleManifest = {
  name: 'report_test',
  version: '1.0.0',
  depends: ['report'],
  models: [{
    name: 'x.report.document',
    origin: 'module',
    fields: { name: { type: 'char', required: true }, secret: { type: 'char', groups: ['base.group_system'] } },
  }],
  access: [{ model: 'x.report.document', group: 'base.group_user', perms: { read: true, write: true, create: true, unlink: false } }],
  rules: [{ name: 'x_report_document_visible', model: 'x.report.document', groups: ['base.group_user'], perms: { read: true, write: false, create: false, unlink: false }, domain: [['name', '!=', 'Private']] }],
  data: [{ xmlId: 'thai_template', model: 'ir.actions.report', values: {
    name: 'Thai report', model_name: 'x.report.document', body_html: '<h1>ใบแจ้งหนี้ {{ name }}</h1>',
    paper_format: { size: 'Letter', landscape: true, marginsMm: { top: 12 } },
  } }],
  actions: [
    { xmlId: 'thai_print', type: 'report', name: 'Print summary', model: 'x.report.document',
      context: { report_xml_id: 'report_test.thai_template' } },
    { xmlId: 'wrong_model', type: 'report', name: 'Wrong model', model: 'res.partner',
      context: { report_xml_id: 'report_test.thai_template' } },
  ],
};

let manager: PgliteTenantManager;
let root: Env;
let user: Env;
let reportId: number;
let readableId: number;
let restrictedId: number;

beforeAll(async () => {
  manager = new PgliteTenantManager({ catalog: new ModuleCatalog([baseModule, mailModule, reportModule, reportFixture]) });
  const tenant = await manager.create('reports', ['report_test']);
  root = tenant.env({ uid: 1 });
  const companyId = (await root.model('res.company').search([])).ids[0]!;
  const groupId = (await root.model('res.groups').search([['code', '=', 'base.group_user']])).ids[0]!;
  const [uid] = (await root.model('res.users').create({
    name: 'Report reader', login: 'report-reader', company_id: companyId, company_ids: [{ op: 'set', ids: [companyId] }],
    group_ids: [{ op: 'set', ids: [groupId] }],
  })).ids;
  user = tenant.env({ uid: uid! });
  [readableId, restrictedId] = (await root.model('x.report.document').create([
    { name: '<Account & Co>', secret: 'classified' },
    { name: 'Private' },
  ])).ids;
  [reportId] = (await root.model('ir.actions.report').create({
    name: 'Document summary', model_name: 'x.report.document', body_html: '<h1>{{ name }}</h1><img src="https://example.test/pixel">',
  })).ids;
}, 120_000);

afterAll(async () => { await manager.closeAll(); });

describe('report definitions and rendering', () => {
  it('runs a named report action only for its model and passes its paper format to PDF', async () => {
    const layouts: unknown[] = [];
    const service = new ReportService(user, { render: async (html, layout) => {
      layouts.push(layout);
      return new TextEncoder().encode(`%PDF-fake:${html}`);
    } });
    const [rendered] = await service.renderAction('report_test.thai_print', [readableId], 'pdf');
    expect(Buffer.from(rendered!.content, 'base64').toString()).toContain('ใบแจ้งหนี้');
    expect(layouts).toEqual([{ size: 'Letter', landscape: true, marginsMm: { top: 12, right: 16, bottom: 16, left: 16 } }]);
    await expect(service.renderAction('report_test.thai_print', [restrictedId])).rejects.toBeInstanceOf(AccessError);
    await expect(service.renderAction('report_test.wrong_model', [readableId])).rejects.toThrow(/same model/);
    await expect(root.model('ir.actions.report').browse(reportId).write({ paper_format: { marginsMm: { left: -1 } } }))
      .rejects.toThrow(/margins/);
  });

  it('registers a report module with readable internal definitions and admin-only writes', async () => {
    expect(reportModule.depends).toContain('base');
    await expect(user.model('ir.actions.report').browse(reportId!).write({ name: 'Changed' })).rejects.toThrow(AccessError);
    expect(await user.model('ir.actions.report').browse(reportId!).read(['name'])).toMatchObject([{ name: 'Document summary' }]);
  });

  it('renders escaped HTML through caller document permissions and removes external images', async () => {
    const output = await new ReportService(user).render(reportId!, [readableId!]);
    expect(output).toEqual([{
      res_id: readableId,
      format: 'html',
      contentType: 'text/html',
      content: '<h1>&lt;Account &amp; Co&gt;</h1>',
    }]);
    await expect(new ReportService(user).render(reportId!, [restrictedId!])).rejects.toThrow(AccessError);
  });

  it('validates templates on write and caps record batches', async () => {
    await expect(root.model('ir.actions.report').browse(reportId!).write({ body_html: '{{ name' })).rejects.toThrow(ValidationError);
    await expect(new ReportService(root).render(reportId!, Array(101).fill(readableId))).rejects.toThrow(ValidationError);
    await expect(new ReportService(root).render(reportId!, [readableId!, readableId!])).rejects.toThrow(ValidationError);
    await expect(new ReportService(root).render(reportId!, [, readableId!] as number[])).rejects.toThrow(ValidationError);
  });

  it('requires and uses an explicitly injected PDF renderer', async () => {
    await expect(new ReportService(root).render(reportId!, [readableId!], 'pdf')).rejects.toThrow(ValidationError);
    const renderer: PdfRenderer = { render: async (html) => new TextEncoder().encode(`%PDF-fake:${html}`) };
    const [result] = await new ReportService(root, renderer).render(reportId!, [readableId!], 'pdf');
    expect(result).toMatchObject({ res_id: readableId, format: 'pdf', contentType: 'application/pdf' });
    expect(Buffer.from(result!.content, 'base64').toString()).toContain('%PDF-fake:<h1>');
    await expect(new ReportService(root, { render: async () => new Uint8Array([1, 2, 3, 4, 5]) })
      .render(reportId!, [readableId!], 'pdf')).rejects.toThrow(ValidationError);
  });

  it('provides mail.template and ir.actions.report when booting with base module only', async () => {
    const baseOnlyMgr = new PgliteTenantManager({ catalog: new ModuleCatalog([baseModule]) });
    try {
      const baseTenant = await baseOnlyMgr.create('base-only-reports', ['base']);
      const baseRoot = baseTenant.env({ uid: 1 });
      expect(baseTenant.registry.models.has('mail.template')).toBe(true);
      expect(baseTenant.registry.models.has('ir.actions.report')).toBe(true);
      const [partnerId] = (await baseRoot.model('res.partner').create({ name: 'Base Only Co', email: 'base@example.test' })).ids;
      const [repId] = (await baseRoot.model('ir.actions.report').create({
        name: 'Partner Card', model_name: 'res.partner', body_html: '<p>{{ name }}</p>',
      })).ids;
      const [rendered] = await new ReportService(baseRoot).render(repId!, [partnerId!]);
      expect(rendered).toMatchObject({ res_id: partnerId, format: 'html', content: '<p>Base Only Co</p>' });
    } finally {
      await baseOnlyMgr.closeAll();
    }
  });

  it('renders and sanitizes optional header_html and footer_html while preserving page-number spans', async () => {
    const [chromeReportId] = (await root.model('ir.actions.report').create({
      name: 'Report with Header & Footer',
      model_name: 'x.report.document',
      body_html: '<h1>{{ name }}</h1>',
      header_html: '<div>Header: {{ name }}<script>alert(1)</script><img src="https://example.test/x.png"></div>',
      footer_html: '<div>Page <span class="pageNumber"></span> / <span class="totalPages"></span></div>',
      paper_format: { size: 'A4', marginsMm: { top: 20, bottom: 20 } },
    })).ids;

    const capturedLayouts: unknown[] = [];
    const renderer: PdfRenderer = {
      render: async (html, layout) => {
        capturedLayouts.push(layout);
        return new TextEncoder().encode(`%PDF-fake:${html}`);
      },
    };
    const [rendered] = await new ReportService(user, renderer).render(chromeReportId!, [readableId!], 'pdf');
    expect(rendered?.format).toBe('pdf');
    expect(capturedLayouts).toEqual([{
      size: 'A4',
      landscape: false,
      marginsMm: { top: 20, right: 16, bottom: 20, left: 16 },
      headerHtml: '<div>Header: &lt;Account &amp; Co&gt;</div>',
      footerHtml: '<div>Page <span class="pageNumber"></span> / <span class="totalPages"></span></div>',
    }]);

    await expect(root.model('ir.actions.report').browse(chromeReportId!).write({
      header_html: '{{ unclosed',
    })).rejects.toThrow(ValidationError);

    await expect(root.model('ir.actions.report').browse(chromeReportId!).write({
      footer_html: '{% if true %}missing endif',
    })).rejects.toThrow(ValidationError);
  });
});
