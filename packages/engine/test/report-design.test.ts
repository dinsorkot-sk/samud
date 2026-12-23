import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ModuleCatalog, PgliteTenantManager, ValidationError, baseModule, type Env, type ModuleManifest } from '../src/index.js';
import { mailModule } from '../src/mail/index.js';
import { ReportService, parseReportDesign, reportModule, type ReportDesign, type ReportDesignSource } from '../src/report/index.js';

const access = (model: string) => ({ model, group: 'base.group_user', perms: { read: true, write: true, create: true, unlink: false } });
const fixture: ModuleManifest = {
  name: 'design_test', version: '1.0.0', depends: ['report'],
  models: [
    { name: 'x.design.doc', origin: 'module', fields: {
      name: { type: 'char', required: true }, note: { type: 'char' }, day: { type: 'date' }, pay: { type: 'char' },
      line_ids: { type: 'one2many', comodel: 'x.design.line', inverseName: 'doc_id' },
    } },
    { name: 'x.design.line', origin: 'module', fields: {
      name: { type: 'char', required: true }, amount: { type: 'float' }, doc_id: { type: 'many2one', comodel: 'x.design.doc' },
    } },
  ],
  access: [access('x.design.doc'), access('x.design.line')],
};

const PNG = `data:image/png;base64,${Buffer.from('89504e470d0a1a0a0000', 'hex').toString('base64')}`;
const design = (patch: Partial<ReportDesign> = {}): ReportDesign => ({
  version: 1, size: 'A5', style: 'grid', color: '#18794e', logo: null, page: 'R',
  bands: {
    ph: [[{ key: 'logo', align: 'L' }, { key: 'title', align: 'R' }]],
    head: [[{ key: 'drop', align: 'L', hide: true }]],
    sum: [[{ key: 'qr', align: 'L' }], [{ key: 'note', align: 'C', text: 'Thanks' }]],
  },
  columns: [{ key: 'item', label: 'Item' }, { key: 'sum', label: 'Total' }],
  ...patch,
});
const source = (patch: Partial<ReportDesignSource> = {}): ReportDesignSource => ({
  version: 1, lang: 'th_TH', tz: 'Asia/Bangkok', pageLabel: 'หน้า', lines: 'line_ids',
  pieces: {
    title: { label: 'Title', template: '<div class="rd-title">[[text]]</div>{{ name }} {{ day | longdate }}', text: 'Bill' },
    drop: { label: 'Drop', template: '<b>Drop</b> {{ note }}', when: 'note', example: 'Drop <here>' },
  },
  columns: {
    item: { label: 'Item', template: '{{ line.name }}', example: 'Tea' },
    sum: { label: 'Total', template: '{{ line.amount | money(null) }}', num: true },
  },
  qr: { payload: 'pay', caption: 'Scan', example: 'EXAMPLE' },
  default: design(),
  ...patch,
});

let manager: PgliteTenantManager;
let root: Env;
let full: number;
let bare: number;
const layouts: Record<string, unknown>[] = [];
const fake = { render: async (html: string, layout: unknown) => { layouts.push(layout as Record<string, unknown>); return new TextEncoder().encode(`%PDF-fake:${html}`); } };
const text = (content: string) => Buffer.from(content, 'base64').toString();
const newReport = async (values: Record<string, unknown> = {}) => (await root.model('ir.actions.report').create({
  name: 'Bill', model_name: 'x.design.doc', body_html: '<p>code {{ name }}</p>', design_source: source(), ...values,
})).ids[0]!;

beforeAll(async () => {
  manager = new PgliteTenantManager({ catalog: new ModuleCatalog([baseModule, mailModule, reportModule, fixture]) });
  root = (await manager.create('design', ['design_test'])).env({ uid: 1 });
  [full, bare] = (await root.model('x.design.doc').create([
    { name: '<A & B>', note: 'fridge', day: '2026-12-23', pay: 'PAY-1' }, { name: 'Bare', day: '2026-01-02' },
  ])).ids as [number, number];
  for (let i = 1; i <= 6; i++) await root.model('x.design.line').create({ name: `Item ${i}`, amount: 1000 + i, doc_id: full });
}, 120_000);
afterAll(async () => { await manager.closeAll(); });

describe('drag-and-drop report designs', () => {
  it('prints with the standard layout until the shop has its own, and with the code template only without a catalog', async () => {
    const id = await newReport();
    const service = new ReportService(root, fake);
    const [standard] = await service.render(id, [full]);
    expect(standard!.content).toContain('<div class="rd-title">Bill</div>&lt;A &amp; B&gt;');
    expect(standard!.content).not.toContain('code');
    await root.model('ir.actions.report').browse(id).write({ design: design({ color: '#112233' }) });
    expect((await service.render(id, [full]))[0]!.css).toContain('--rd-c:#112233');
    await root.model('ir.actions.report').browse(id).write({ design: design() });
    const [html] = await service.render(id, [full]);
    expect(html!.content).toContain('&lt;A &amp; B&gt; 23 ธ.ค. 2569');
    expect(html!.content.match(/<tr><td>Item \d<\/td><td class="rd-num">/g)).toHaveLength(6);
    expect(html!.content).toContain('1,006.00');
    expect(html!.css).toContain('--rd-c:#18794e');
    expect(html!.css).toContain('--rd-qr:url(data:image/svg+xml;base64,');
    await root.model('ir.actions.report').browse(id).write({ design: null });
    expect(await service.render(id, [full])).toEqual([standard]);
    await root.model('ir.actions.report').browse(id).write({ design: design(), design_source: null });
    expect((await service.render(id, [full]))[0]).toEqual({ res_id: full, format: 'html', contentType: 'text/html', content: '<p>code &lt;A &amp; B&gt;</p>' });
  });

  it('prints and shows only the lines that belong on the document', async () => {
    const id = await newReport({ design_source: source({ lineWhen: 'line.amount > 1004' }) });
    const service = new ReportService(root, fake);
    const [html] = await service.render(id, [full]);
    expect(html!.content.match(/<td>Item \d<\/td>/g)).toEqual(['<td>Item 5</td>', '<td>Item 6</td>']);
    expect(await service.designSample(id, full)).toMatchObject({ rowCount: 2, rows: [['Item 5', '1,005.00'], ['Item 6', '1,006.00']] });
    await expect(newReport({ design_source: source({ lineWhen: 'line.amount >' }) })).rejects.toBeInstanceOf(ValidationError);
  });

  it('prints a document without an item table', async () => {
    const rest = { ...source({ default: design({ columns: [] }) }) } as Record<string, unknown>;
    delete rest.lines;
    delete rest.columns;
    const id = await newReport({ design_source: rest });
    const service = new ReportService(root, fake);
    const [html] = await service.render(id, [full]);
    expect(html!.content).toContain('&lt;A &amp; B&gt;');
    expect(html!.content).not.toContain('rd-items');
    expect(await service.designSample(id)).toMatchObject({ columns: [], rows: [], rowCount: 0 });
    await root.model('ir.actions.report').browse(id).write({ design: design({ columns: [] }) });
    // a document that has lines keeps its table
    await expect(new ReportService(root, fake).previewDesign(await newReport(), full, design({ columns: [] }))).rejects.toThrow(/at least one column/);
    await expect(newReport({ design_source: source({ default: design({ columns: [] }) }) })).rejects.toThrow(/at least one column/);
    await expect(newReport({ design_source: { ...rest, columns: { item: { label: 'a', template: 'a' } } } })).rejects.toThrow(/need lines/);
    await expect(newReport({ design_source: { ...rest, lineWhen: 'name' } })).rejects.toThrow(/lineWhen/);
  });

  it('never prints without a required part', async () => {
    const required = source({ pieces: { ...source().pieces, must: { label: 'Must', template: 'MUST', required: true } } });
    const bands = required.default.bands as Record<string, unknown[]>;
    required.default = { ...required.default, bands: { ...bands, sum: [...(bands.sum ?? []), [{ key: 'must', align: 'L' }]] } } as never;
    // a layout saved before the part became required: the upgrade works, and the standard layout prints
    const id = await newReport({ design: design() });
    await root.model('ir.actions.report').browse(id).write({ design_source: required });
    const service = new ReportService(root, fake);
    expect((await service.render(id, [full]))[0]!.content).toContain('MUST');
    expect((await service.designSample(id)).current).toBeNull();
    await expect(service.previewDesign(id, full, design())).rejects.toThrow(/'Must' cannot be left out/);
    await expect(newReport({ design_source: { ...required, default: design() } })).rejects.toThrow(/cannot be left out/);
  });

  it('shows the examples when no suitable document exists', async () => {
    const id = await newReport({ design_source: source({ sampleDomain: [['id', '=', -1]] }) });
    expect((await new ReportService(root, fake).designSample(id)).record).toBeNull();
  });

  it('hides pieces without content and unknown pieces, and gives the PDF its own layout', async () => {
    const id = await newReport({ design: design({ bands: {
      ph: [[{ key: 'logo', align: 'L' }, { key: 'gone', align: 'L' }]], head: [[{ key: 'drop', align: 'L', hide: true }]], sum: [[{ key: 'qr', align: 'L' }]],
    }, columns: [{ key: 'item', label: 'Item' }, { key: 'gone', label: 'Gone' }] }) });
    layouts.length = 0;
    const files = await new ReportService(root, fake).render(id, [bare, full], 'pdf');
    expect(text(files[0]!.content)).not.toMatch(/Drop|rd-qr|rd-logo|Gone|thead><tr><td/);
    expect(text(files[1]!.content)).toMatch(/Drop.*rd-qr/);
    expect(layouts[0]).toMatchObject({ size: 'A5', landscape: false, marginsMm: { top: 10, right: 10, bottom: 14, left: 10 } });
    expect(layouts[0]!.footerHtml).toBe('<div align="right">หน้า <span class="pageNumber"></span> / <span class="totalPages"></span></div>');
    // each document gets its own QR
    expect(layouts[0]!.css).not.toContain('--rd-qr:url(data');
    expect(layouts[1]!.css).toContain('--rd-qr:url(data');
  });

  it('never runs or renders markup typed into a design', async () => {
    const id = await newReport();
    const typed = '{{ name }} {% if %} <img src=x onerror=1>\nline 2 [[text]] $&';
    const file = await new ReportService(root, fake).previewDesign(id, full, design({
      bands: { ph: [[{ key: 'title', align: 'L', text: typed }]], head: [], sum: [[{ key: 'note', align: 'L', text: typed }]] },
      columns: [{ key: 'item', label: '{{ day }}<b>' }],
    }));
    const html = text(file.content);
    expect(html).toContain('&#123;&#123; name }} &#123;% if %}');
    expect(html).toContain('&lt;img src=x onerror=1&gt;<br>line 2 [[text]] $&amp;');
    expect(html).not.toContain('<img');
    expect(html).toContain('&#123;&#123; day }}&lt;b&gt;');
    expect((await root.model('ir.actions.report').browse(id).read(['design']))[0]!.design).toBeNull();
  });

  it('gives the designer ready pieces, the first lines and the QR of a document', async () => {
    const id = await newReport({ design_source: source({
      sampleDomain: [['pay', '!=', null]], columns: { ...source().columns, item: { ...source().columns.item!, required: true } },
    }) });
    const service = new ReportService(root, fake);
    const sample = await service.designSample(id);
    expect(sample.record).toEqual({ id: full, name: '<A & B>' });
    expect(sample.current).toBeNull();
    expect(sample.domain).toEqual([['pay', '!=', null]]);
    expect(sample.columns).toEqual([{ key: 'item', label: 'Item', num: false, required: true }, { key: 'sum', label: 'Total', num: true, required: false }]);
    expect(sample.rowCount).toBe(6);
    expect(sample.rows).toEqual([1, 2, 3, 4].map((i) => [`Item ${i}`, `1,00${i}.00`]));
    expect(sample.pieces.map((piece) => piece.key)).toEqual(['logo', 'title', 'drop', 'qr', 'note', 'line']);
    expect(sample.pieces[1]).toMatchObject({ html: '<div class="rd-title">[[text]]</div>&lt;A &amp; B&gt; 23 ธ.ค. 2569', text: 'Bill', empty: false });
    expect(sample.pieces[2]).toMatchObject({ html: '<b>Drop</b> fridge', empty: false, canHide: true });
    expect(sample.qr).toMatch(/^data:image\/svg/);
    const other = await service.designSample(id, bare);
    expect(other).toMatchObject({ rowCount: 0, rows: [], qr: null });
    expect(other.pieces.find((piece) => piece.key === 'drop')!.empty).toBe(true);
    await expect(service.designSample(id, 999_999)).rejects.toThrow();
  });

  it('shows examples when there is no document yet', async () => {
    const tenant = await manager.create('designempty', ['design_test']);
    const env = tenant.env({ uid: 1 });
    const [id] = (await env.model('ir.actions.report').create({ name: 'Bill', model_name: 'x.design.doc', body_html: '<p>x</p>', design_source: source() })).ids;
    const sample = await new ReportService(env).designSample(id!);
    expect(sample.record).toBeNull();
    expect(sample.pieces.find((piece) => piece.key === 'drop')!.html).toBe('Drop &lt;here&gt;');
    expect(sample.rows).toEqual([['Tea', '']]);
  }, 60_000);

  it('rejects malformed designs and catalogs', async () => {
    expect(parseReportDesign(design({ logo: PNG })).logo).toBe(PNG);
    const bad: unknown[] = [
      design({ bands: { ph: [[{ key: 'title', align: 'L' }]], head: [[{ key: 'title', align: 'L' }]], sum: [] } }),
      { ...design(), version: 2 }, { ...design(), extra: 1 }, design({ color: 'red;}' }), design({ logo: 'https://example.test/a.png' }),
      design({ logo: PNG.replace('png', 'svg+xml') }), design({ logo: PNG.replace('png', 'jpeg') }),
      design({ columns: [{ key: 'item', label: 'a' }, { key: 'item', label: 'b' }] }), design({ size: 'A3' as 'A4' }),
      design({ bands: { ph: [[]], head: [], sum: [] } }),
      design({ bands: { ph: [Array.from({ length: 4 }, () => ({ key: 'note', align: 'L' as const }))], head: [], sum: [] } }),
      design({ bands: { ph: [[{ key: 'constructor!', align: 'L' }]], head: [], sum: [] } }),
      design({ bands: { ph: [[{ key: 'note', align: 'L', text: 'x'.repeat(501) }]], head: [], sum: [] } }), 'text', [], null,
    ];
    for (const value of bad) expect(() => parseReportDesign(value)).toThrow(ValidationError);
    await expect(newReport({ design: { version: 1 } })).rejects.toBeInstanceOf(ValidationError);
    await expect(newReport({ design_source: source({ lines: 'a b' }) })).rejects.toThrow(/field path/);
    await expect(newReport({ design_source: source({ pieces: { logo: { label: 'x', template: 'x' } } }) })).rejects.toThrow(/built-in/);
    await expect(newReport({ design_source: source({ pieces: { broken: { label: 'x', template: '{% if name %}' } } }) })).rejects.toThrow();
  });

  const free = (patch: Partial<ReportDesign> = {}): ReportDesign => design({
    mode: 'free', heights: { ph: 20, head: 0, sum: 30 },
    bands: {
      ph: [[{ key: 'title', align: 'R', box: { x: 60, y: 2, w: 68, h: 14 }, scale: 120, bold: true }], [{ key: 'gone', align: 'L', box: { x: 0, y: 0, w: 20, h: 10 } }]],
      head: [[{ key: 'drop', align: 'L', hide: true, box: { x: 0.04, y: 0, w: 128, h: 12 }, frame: true }]],
      sum: [[{ key: 'qr', align: 'L', box: { x: 0, y: 0, w: 38, h: 40 } }], [{ key: 'line', align: 'L', box: { x: 64, y: 0, w: 1, h: 30 } }]],
    },
    columns: [{ key: 'item', label: 'Item', width: 60 }, { key: 'gone', label: 'Gone', width: 90 }, { key: 'sum', label: 'Total', width: 20 }],
    ...patch,
  });

  it('places the pieces of a free layout in millimetres and shares the table between the known columns', async () => {
    const id = await newReport({ design: free() });
    const service = new ReportService(root, fake);
    const [html] = await service.render(id, [full]);
    expect(html!.content).toContain('<div class="rd-free rd-f-ph"><div class="rd-fb rd-R rd-ph0"><div class="rd-title">Bill</div>');
    expect(html!.content).toContain('<div class="rd-fb rd-L rd-frame rd-head0"><b>Drop</b> fridge</div>');
    expect(html!.content).toContain('<div class="rd-fb rd-L rd-up rd-sum1">');
    expect(html!.content).not.toContain('Gone');
    // edges at 0, 20, 60 and 128 mm across, 0, 2, 10, 16 and 20 mm down; only the end of a piece may grow
    expect(html!.css).toContain('.rd .rd-f-ph{grid-template-columns:20mm 40mm 68mm;grid-template-rows:2mm minmax(8mm,auto) minmax(6mm,auto) 4mm}');
    expect(html!.css).toContain('.rd .rd-ph0{grid-column:3/4;grid-row:2/4;font-size:120%;font-weight:700}');
    expect(html!.css).toContain('--rd-side:35mm');
    expect(html!.css).toContain('.rd .rd-fixed th:nth-child(1){width:75%}.rd .rd-fixed th:nth-child(2){width:25%}');
    const [none] = await service.render(id, [bare]);
    expect(none!.content).not.toMatch(/Drop|rd-qr/);
    // a part is as tall as its pieces, also when a smaller height was sent
    const [saved] = await root.model('ir.actions.report').browse(id).read(['design']);
    expect(parseReportDesign(saved!.design).heights).toEqual({ ph: 20, head: 12, sum: 40 });
  });

  it('accepts only sane places and sizes', () => {
    const box = { x: 0, y: 0, w: 20, h: 10 };
    const one = (block: object, patch: object = {}) => ({ ...free(patch), bands: { ph: [[{ key: 'title', align: 'L', box, ...block }]] } });
    expect(parseReportDesign(one({ scale: 119.6, bold: false })).bands.ph).toEqual([[{ key: 'title', align: 'L', box, scale: 120 }]]);
    const bad: unknown[] = [
      one({ box: undefined }), one({ box: { ...box, x: -1 } }), one({ box: { ...box, x: '1mm;}' } }), one({ box: { ...box, w: NaN } }), one({ box: { ...box, z: 1 } }),
      one({ box: { ...box, x: 110 } }), one({ box: { ...box, y: 175 } }), one({ scale: 10 }), one({ scale: '100%' }), one({ bold: 1 }), one({ frame: 'x' }),
      one({}, { heights: { ph: 1, head: 1 } }), one({}, { heights: { ph: 999, head: 1, sum: 1 } }), one({}, { heights: undefined }), one({}, { mode: 'grid' }),
      { ...free(), bands: { ph: [[{ key: 'note', align: 'L', box }, { key: 'note', align: 'L', box }]] } },
      design({ heights: { ph: 1, head: 1, sum: 1 } }), design({ bands: { ph: [[{ key: 'title', align: 'L', box }]], head: [], sum: [] } }),
      design({ columns: [{ key: 'item', label: 'a', width: 0 }] }), design({ columns: [{ key: 'item', label: 'a', width: '5' as unknown as number }] }),
    ];
    for (const value of bad) expect(() => parseReportDesign(value), JSON.stringify(value)).toThrow(ValidationError);
  });
});
