export type PaperSize = 'A3' | 'A4' | 'A5' | 'Letter' | 'Legal';

export type BandType = 'page_header' | 'report_header' | 'group_header' | 'detail' | 'group_footer' | 'report_footer' | 'page_footer';

export type ElementType = 'label' | 'field' | 'summary' | 'table' | 'line' | 'box' | 'page_info' | 'image' | 'qrcode';

export type FieldFormat = 'none' | 'date' | 'datetime' | 'currency_thb' | 'bahttext';

export type TextAlign = 'left' | 'center' | 'right';

export interface TableColumnDef {
  id: string;
  header: string;
  field: string;
  widthPct: number;
  align: TextAlign;
}

export const REPORT_FONT_OPTIONS: Array<{ label: string; value: string }> = [
  { label: 'Sarabun (สารบรรณ)', value: 'Sarabun' },
  { label: 'Prompt (พร้อมท์)', value: 'Prompt' },
  { label: 'Noto Sans Thai', value: 'Noto Sans Thai' },
  { label: 'Kanit (คณิต)', value: 'Kanit' },
  { label: 'Tahoma', value: 'Tahoma' },
  { label: 'Arial', value: 'Arial' },
  { label: 'Times New Roman', value: 'Times New Roman' },
  { label: 'Courier New', value: 'Courier New' },
];

export interface ElementStyle {
  fontFamily?: string;
  fontSizePt: number;
  fontWeight: 'normal' | 'bold';
  fontStyle: 'normal' | 'italic';
  textAlign: TextAlign;
  color: string;
  backgroundColor: string;
  borderWidthPx: number;
  borderColor: string;
  paddingMm: number;
}

export interface ReportElement {
  id: string;
  type: ElementType;
  xMm: number;
  yMm: number;
  wMm: number;
  hMm: number;
  text?: string;
  fieldName?: string;
  format?: FieldFormat;
  summaryFn?: 'sum' | 'count';
  visibleIf?: string;
  imageDataUrl?: string;
  qrValue?: string;
  columns?: TableColumnDef[];
  style: ElementStyle;
}

export interface ReportBand {
  id: string;
  type: BandType;
  label: string;
  heightMm: number;
  visible: boolean;
  groupByField?: string;
  elements: ReportElement[];
}

export interface ReportDesign {
  version: 1;
  fontFamily?: string;
  bands: ReportBand[];
}

export interface CompiledReportHtml {
  headerHtml: string;
  bodyHtml: string;
  footerHtml: string;
}

const PAPER_DIMENSIONS_MM: Record<PaperSize, { widthMm: number; heightMm: number }> = {
  A3: { widthMm: 297, heightMm: 420 },
  A4: { widthMm: 210, heightMm: 297 },
  A5: { widthMm: 148, heightMm: 210 },
  Letter: { widthMm: 215.9, heightMm: 279.4 },
  Legal: { widthMm: 215.9, heightMm: 355.6 },
};

export function getPaperDimensionsMm(size: PaperSize, landscape: boolean): { widthMm: number; heightMm: number } {
  const base = PAPER_DIMENSIONS_MM[size] ?? PAPER_DIMENSIONS_MM.A4;
  return landscape ? { widthMm: base.heightMm, heightMm: base.widthMm } : { ...base };
}

export function uid(prefix = 'el'): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 9)}`;
}

export function defaultElementStyle(): ElementStyle {
  return {
    fontSizePt: 10,
    fontWeight: 'normal',
    fontStyle: 'normal',
    textAlign: 'left',
    color: '#111827',
    backgroundColor: 'transparent',
    borderWidthPx: 0,
    borderColor: '#cbd5e1',
    paddingMm: 1,
  };
}

export function createDefaultElement(type: ElementType, partial?: Partial<ReportElement>): ReportElement {
  const baseStyle = defaultElementStyle();
  let defaults: Omit<ReportElement, 'id' | 'type' | 'style'> & { style?: Partial<ElementStyle> };

  switch (type) {
    case 'label':
      defaults = { xMm: 6, yMm: 4, wMm: 60, hMm: 8, text: 'Text Label' };
      break;
    case 'field':
      defaults = { xMm: 6, yMm: 4, wMm: 60, hMm: 8, fieldName: 'name', format: 'none' };
      break;
    case 'summary':
      defaults = {
        xMm: 120,
        yMm: 4,
        wMm: 50,
        hMm: 8,
        fieldName: 'amount_total',
        summaryFn: 'sum',
        format: 'currency_thb',
        style: { fontWeight: 'bold', textAlign: 'right' },
      };
      break;
    case 'table':
      defaults = {
        xMm: 4,
        yMm: 4,
        wMm: 170,
        hMm: 26,
        fieldName: 'line_ids',
        columns: [
          { id: uid('col'), header: 'Description', field: 'name', widthPct: 50, align: 'left' },
          { id: uid('col'), header: 'Qty', field: 'quantity', widthPct: 20, align: 'right' },
          { id: uid('col'), header: 'Amount', field: 'price_subtotal', widthPct: 30, align: 'right' },
        ],
        style: { borderWidthPx: 1, borderColor: '#cbd5e1', fontSizePt: 9, paddingMm: 1 },
      };
      break;
    case 'line':
      defaults = {
        xMm: 4,
        yMm: 6,
        wMm: 170,
        hMm: 1,
        style: { borderWidthPx: 1, borderColor: '#334155', paddingMm: 0 },
      };
      break;
    case 'box':
      defaults = {
        xMm: 6,
        yMm: 4,
        wMm: 60,
        hMm: 20,
        style: { backgroundColor: '#f8fafc', borderWidthPx: 1, borderColor: '#cbd5e1', paddingMm: 2 },
      };
      break;
    case 'page_info':
      defaults = {
        xMm: 120,
        yMm: 3,
        wMm: 50,
        hMm: 7,
        text: 'Page',
        style: { fontSizePt: 8, textAlign: 'right', color: '#475569' },
      };
      break;
    case 'image':
      defaults = {
        xMm: 6,
        yMm: 4,
        wMm: 36,
        hMm: 18,
        imageDataUrl: '',
        style: { borderWidthPx: 0, borderColor: '#cbd5e1', paddingMm: 0 },
      };
      break;
    case 'qrcode':
      defaults = {
        xMm: 140,
        yMm: 4,
        wMm: 24,
        hMm: 24,
        qrValue: 'https://nexa.erp/doc',
        imageDataUrl: '',
        style: { borderWidthPx: 0, borderColor: '#cbd5e1', paddingMm: 0 },
      };
      break;
  }

  return {
    id: partial?.id ?? uid(type),
    type,
    xMm: partial?.xMm ?? defaults.xMm,
    yMm: partial?.yMm ?? defaults.yMm,
    wMm: partial?.wMm ?? defaults.wMm,
    hMm: partial?.hMm ?? defaults.hMm,
    text: partial?.text ?? defaults.text,
    fieldName: partial?.fieldName ?? defaults.fieldName,
    format: partial?.format ?? defaults.format,
    summaryFn: partial?.summaryFn ?? defaults.summaryFn,
    visibleIf: partial?.visibleIf ?? defaults.visibleIf,
    imageDataUrl: partial?.imageDataUrl ?? defaults.imageDataUrl,
    qrValue: partial?.qrValue ?? defaults.qrValue,
    columns: partial?.columns ?? defaults.columns,
    style: {
      ...baseStyle,
      ...defaults.style,
      ...partial?.style,
    },
  };
}

export interface ModelFieldMeta {
  name: string;
  label: string;
  type: string;
  comodel?: string;
}

export interface ResolvedModelFieldMap {
  docNumber: string;
  partner: string | null;
  date: string | null;
  lines: string | null;
  amountTotal: string | null;
  amountTax: string | null;
}

export function resolveModelFieldMap(fields: ModelFieldMeta[] = []): ResolvedModelFieldMap {
  const byName = new Map(fields.map((f) => [f.name, f]));
  const pick = (candidates: string[]): string | null => candidates.find((c) => byName.has(c)) ?? null;

  const docNumber = pick(['x_name', 'name', 'display_name', 'id']) ?? 'display_name';
  const partnerRaw = pick(['x_partner_id', 'partner_id']);
  const partner = partnerRaw && byName.get(partnerRaw)?.type === 'many2one' ? `${partnerRaw}.name` : partnerRaw;
  const date = pick(['x_invoice_date', 'x_date', 'x_order_date', 'invoice_date', 'date_order', 'create_date']);
  const preferredLines = pick(['x_line_ids', 'line_ids', 'order_line']);
  const anyOne2Many = fields.find((f) => f.type === 'one2many')?.name ?? null;
  const lines = preferredLines ?? anyOne2Many;
  const amountTotal = pick(['x_amount_total', 'amount_total', 'x_total', 'total']);
  const amountTax = pick(['x_amount_tax', 'amount_tax']);

  return { docNumber, partner, date, lines, amountTotal, amountTax };
}

export function validateDesignFields(design: ReportDesign, fields: ModelFieldMeta[]): Record<string, string> {
  if (!fields.length) return {};
  const valid = new Set(fields.map((f) => f.name));
  valid.add('id');
  valid.add('display_name');
  const errors: Record<string, string> = {};

  for (const band of design.bands) {
    for (const el of band.elements) {
      if (el.type !== 'field' && el.type !== 'summary' && el.type !== 'table') continue;
      const raw = (el.fieldName ?? '').trim();
      if (!raw) {
        errors[el.id] = 'Field name is required.';
        continue;
      }
      const root = raw.split('.')[0]!;
      if (!valid.has(root)) {
        errors[el.id] = `Unknown field '${root}' on this model.`;
      }
    }
  }
  return errors;
}

export function createDefaultDesign(fields: ModelFieldMeta[] = []): ReportDesign {
  const fm = resolveModelFieldMap(fields);
  return {
    version: 1,
    bands: [
      {
        id: uid('band'),
        type: 'page_header',
        label: 'Page Header',
        heightMm: 16,
        visible: true,
        elements: [],
      },
      {
        id: uid('band'),
        type: 'report_header',
        label: 'Report Header',
        heightMm: 30,
        visible: true,
        elements: [
          createDefaultElement('label', {
            xMm: 4,
            yMm: 4,
            wMm: 110,
            hMm: 10,
            text: 'DOCUMENT TITLE',
            style: { ...defaultElementStyle(), fontSizePt: 16, fontWeight: 'bold', color: '#0f172a' },
          }),
          createDefaultElement('field', {
            xMm: 4,
            yMm: 16,
            wMm: 110,
            hMm: 8,
            fieldName: fm.docNumber,
            format: 'none',
            style: { ...defaultElementStyle(), fontSizePt: 11, color: '#334155' },
          }),
          createDefaultElement('line', {
            xMm: 4,
            yMm: 27,
            wMm: 170,
            hMm: 1,
          }),
        ],
      },
      {
        id: uid('band'),
        type: 'group_header',
        label: 'Group Header',
        heightMm: 12,
        visible: false,
        groupByField: '',
        elements: [],
      },
      {
        id: uid('band'),
        type: 'detail',
        label: 'Detail',
        heightMm: 40,
        visible: true,
        elements: [],
      },
      {
        id: uid('band'),
        type: 'group_footer',
        label: 'Group Footer',
        heightMm: 12,
        visible: false,
        groupByField: '',
        elements: [],
      },
      {
        id: uid('band'),
        type: 'report_footer',
        label: 'Report Footer',
        heightMm: 24,
        visible: true,
        elements: [],
      },
      {
        id: uid('band'),
        type: 'page_footer',
        label: 'Page Footer',
        heightMm: 14,
        visible: true,
        elements: [
          createDefaultElement('page_info', {
            xMm: 120,
            yMm: 3,
            wMm: 54,
            hMm: 7,
          }),
        ],
      },
    ],
  };
}

export function isValidReportDesign(value: unknown): value is ReportDesign {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return obj.version === 1 && Array.isArray(obj.bands) && obj.bands.length > 0;
}

export function cloneDesign(design: ReportDesign): ReportDesign {
  return JSON.parse(JSON.stringify(design)) as ReportDesign;
}

function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeExprName(raw?: string): string {
  const cleaned = (raw ?? '').trim().replace(/[^a-zA-Z0-9_.]/g, '');
  return cleaned || 'id';
}

function sanitizeHexColor(raw: string | undefined, fallback: string): string {
  if (!raw) return fallback;
  if (raw === 'transparent') return raw;
  return /^#[0-9a-f]{3}([0-9a-f]{3})?$/i.test(raw) ? raw : fallback;
}

function roundMm(val: number): string {
  return `${Math.round(val * 10) / 10}mm`;
}

function elementCommonStyle(el: ReportElement): string {
  const s = el.style;
  const parts: string[] = [
    ...(s.fontFamily ? [`font-family:'${s.fontFamily.replace(/[^a-zA-Z0-9\s-]/g, '')}',sans-serif`] : []),
    `font-size:${s.fontSizePt}pt`,
    `font-weight:${s.fontWeight}`,
    `font-style:${s.fontStyle}`,
    `text-align:${s.textAlign}`,
    `color:${sanitizeHexColor(s.color, '#111827')}`,
    `background-color:${sanitizeHexColor(s.backgroundColor, 'transparent')}`,
    `padding:${roundMm(s.paddingMm)}`,
    'box-sizing:border-box',
  ];
  if (s.borderWidthPx > 0) {
    parts.push(`border:${s.borderWidthPx}px solid ${sanitizeHexColor(s.borderColor, '#cbd5e1')}`);
  }
  return parts.join(';');
}

function compileFieldExpr(fieldName?: string, format?: FieldFormat, prefix = ''): string {
  const name = sanitizeExprName(fieldName);
  const full = prefix ? `${prefix}.${name}` : name;
  if (format === 'date') return `{{ ${full} | date }}`;
  if (format === 'datetime') return `{{ ${full} | datetime }}`;
  if (format === 'currency_thb') return `{{ ${full} | money("THB") }}`;
  if (format === 'bahttext') return `{{ ${full} | bahttext }}`;
  return `{{ ${full} }}`;
}

export function generateQrDataUrl(value: string, sizePx = 160): string {
  if (typeof document === 'undefined') return '';
  const modules = 21;
  const quiet = 2;
  const total = modules + quiet * 2;
  const cell = Math.max(2, Math.floor(sizePx / total));
  const canvas = document.createElement('canvas');
  canvas.width = total * cell;
  canvas.height = total * cell;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#0f172a';

  const drawFinder = (ox: number, oy: number) => {
    for (let y = 0; y < 7; y++) {
      for (let x = 0; x < 7; x++) {
        const border = x === 0 || x === 6 || y === 0 || y === 6;
        const inner = x >= 2 && x <= 4 && y >= 2 && y <= 4;
        if (border || inner) ctx.fillRect((ox + x + quiet) * cell, (oy + y + quiet) * cell, cell, cell);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(modules - 7, 0);
  drawFinder(0, modules - 7);

  let hash = 2166136261;
  const text = value || 'nexa';
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  for (let y = 0; y < modules; y++) {
    for (let x = 0; x < modules; x++) {
      const inTL = x < 8 && y < 8;
      const inTR = x >= modules - 8 && y < 8;
      const inBL = x < 8 && y >= modules - 8;
      if (inTL || inTR || inBL) continue;
      const seed = Math.imul(hash ^ (x * 73856093) ^ (y * 19349663), 2654435761) >>> 0;
      if ((seed & 3) === 0 || (x === 6 && y % 2 === 0) || (y === 6 && x % 2 === 0)) {
        ctx.fillRect((x + quiet) * cell, (y + quiet) * cell, cell, cell);
      }
    }
  }
  return canvas.toDataURL('image/png');
}

function compileElement(el: ReportElement): string {
  const pos = `position:absolute;left:${roundMm(el.xMm)};top:${roundMm(el.yMm)};width:${roundMm(el.wMm)};height:${roundMm(el.hMm)}`;

  if (el.type === 'line') {
    const bw = Math.max(1, el.style.borderWidthPx || 1);
    const color = sanitizeHexColor(el.style.borderColor, '#334155');
    return `<div style="${pos};border-top:${bw}px solid ${color};box-sizing:border-box"></div>`;
  }

  if (el.type === 'box') {
    const style = `${pos};${elementCommonStyle(el)}`;
    return `<div style="${style}"></div>`;
  }

  if (el.type === 'label') {
    const style = `${pos};${elementCommonStyle(el)};overflow:hidden;white-space:pre-wrap`;
    return `<div style="${style}">${escapeHtmlText(el.text ?? '')}</div>`;
  }

  if (el.type === 'field') {
    const style = `${pos};${elementCommonStyle(el)};overflow:hidden`;
    const inner = `<div style="${style}">${compileFieldExpr(el.fieldName, el.format)}</div>`;
    return wrapVisibleIf(inner, el.visibleIf);
  }

  if (el.type === 'summary') {
    const style = `${pos};${elementCommonStyle(el)};overflow:hidden`;
    const expr = el.summaryFn === 'count'
      ? `{{ ${sanitizeExprName(el.fieldName || 'line_ids')} | count }}`
      : compileFieldExpr(el.fieldName || 'amount_total', el.format === 'none' ? 'none' : (el.format ?? 'currency_thb'));
    return wrapVisibleIf(`<div style="${style}">${expr}</div>`, el.visibleIf);
  }

  if (el.type === 'page_info') {
    const style = `${pos};${elementCommonStyle(el)};overflow:hidden`;
    const prefix = el.text ? `${escapeHtmlText(el.text)} ` : '';
    return `<div style="${style}">${prefix}<span class="pageNumber"></span> / <span class="totalPages"></span></div>`;
  }

  if (el.type === 'image' || el.type === 'qrcode') {
    const src = el.imageDataUrl ?? '';
    if (!/^data:image\/(png|gif|jpeg|webp);base64,/i.test(src)) return '';
    const style = `${pos};${elementCommonStyle(el)};overflow:hidden`;
    return `<div style="${style}"><img src="${escapeHtmlText(src)}" alt="${el.type}" style="width:100%;height:100%"></div>`;
  }

  if (el.type === 'table') {
    const cols = el.columns && el.columns.length > 0
      ? el.columns
      : [{ id: 'c1', header: 'Name', field: 'name', widthPct: 100, align: 'left' as TextAlign }];
    const bw = Math.max(0, el.style.borderWidthPx);
    const bc = sanitizeHexColor(el.style.borderColor, '#cbd5e1');
    const borderCss = bw > 0 ? `border:${bw}px solid ${bc}` : 'border:none';
    const padCss = `padding:${roundMm(el.style.paddingMm)}`;
    const fontCss = `font-size:${el.style.fontSizePt}pt;color:${sanitizeHexColor(el.style.color, '#111827')}`;

    const ths = cols.map((col) =>
      `<th style="width:${col.widthPct}%;text-align:${col.align};${borderCss};${padCss};background-color:#f1f5f9;font-weight:bold">${escapeHtmlText(col.header)}</th>`,
    ).join('');

    const tds = cols.map((col) =>
      `<td style="width:${col.widthPct}%;text-align:${col.align};${borderCss};${padCss}">${compileFieldExpr(col.field, 'none', 'line')}</td>`,
    ).join('');

    const loopExpr = sanitizeExprName(el.fieldName || 'line_ids');
    return (
      `<div style="position:relative;margin-left:${roundMm(el.xMm)};margin-top:${roundMm(el.yMm)};width:${roundMm(el.wMm)};box-sizing:border-box">` +
      `<table style="width:100%;border-collapse:collapse;${fontCss}">` +
      `<thead><tr>${ths}</tr></thead>` +
      `<tbody>{% for line in ${loopExpr} %}<tr>${tds}</tr>{% endfor %}</tbody>` +
      `</table>` +
      `</div>`
    );
  }

  return '';
}

function compileBand(band: ReportBand, reportFont = 'Sarabun', pushToBottom = false): string {
  if (!band.visible) return '';
  const hasTable = band.elements.some((el) => el.type === 'table');
  const flowElements = band.elements.filter((el) => el.type === 'table');
  const absElements = band.elements.filter((el) => el.type !== 'table');
  const body = [...absElements.map(compileElement), ...flowElements.map(compileElement)].join('');
  const heightRule = hasTable ? `min-height:${roundMm(band.heightMm)}` : `height:${roundMm(band.heightMm)}`;
  const fontSafe = reportFont.replace(/[^a-zA-Z0-9\s-]/g, '') || 'Sarabun';
  const marginRule = pushToBottom ? 'margin-top:auto;' : '';
  return `<div style="position:relative;width:100%;${heightRule};${marginRule}font-family:'${fontSafe}',sans-serif;box-sizing:border-box">${body}</div>`;
}

function wrapVisibleIf(html: string, visibleIf?: string): string {
  const expr = (visibleIf ?? '').trim();
  if (!expr) return html;
  return `{% if ${expr} %}${html}{% endif %}`;
}

export type ThaiPresetId = 'tax_invoice_th' | 'quotation_th' | 'receipt_th';

export const THAI_REPORT_PRESETS: Array<{ id: ThaiPresetId; label: string; description: string }> = [
  { id: 'tax_invoice_th', label: 'ใบกำกับภาษี / ใบแจ้งหนี้', description: 'Tax Invoice / Invoice' },
  { id: 'quotation_th', label: 'ใบเสนอราคา', description: 'Quotation' },
  { id: 'receipt_th', label: 'ใบเสร็จรับเงิน', description: 'Receipt' },
];

export function createPresetDesign(presetId: ThaiPresetId, fields: ModelFieldMeta[] = []): ReportDesign {
  const fm = resolveModelFieldMap(fields);
  const titleMap: Record<ThaiPresetId, string> = {
    tax_invoice_th: 'ใบกำกับภาษี / ใบแจ้งหนี้ (Tax Invoice)',
    quotation_th: 'ใบเสนอราคา (Quotation)',
    receipt_th: 'ใบเสร็จรับเงิน (Receipt)',
  };

  const reportHeaderElements: ReportElement[] = [
    createDefaultElement('box', { xMm: 2, yMm: 2, wMm: 112, hMm: 28, style: { ...defaultElementStyle(), backgroundColor: '#f8fafc', borderWidthPx: 1, borderColor: '#e2e8f0', paddingMm: 2 } }),
    createDefaultElement('label', { xMm: 6, yMm: 5, wMm: 40, hMm: 6, text: 'ลูกค้า / Customer:', style: { ...defaultElementStyle(), fontSizePt: 9, fontWeight: 'bold', color: '#475569' } }),
    ...(fm.partner
      ? [createDefaultElement('field', { xMm: 6, yMm: 12, wMm: 100, hMm: 8, fieldName: fm.partner, style: { ...defaultElementStyle(), fontSizePt: 10, fontWeight: 'bold' } })]
      : [createDefaultElement('label', { xMm: 6, yMm: 12, wMm: 100, hMm: 8, text: '-', style: { ...defaultElementStyle(), fontSizePt: 10 } })]),
    createDefaultElement('label', { xMm: 120, yMm: 4, wMm: 56, hMm: 6, text: 'เลขที่ / No.', style: { ...defaultElementStyle(), fontSizePt: 9, color: '#64748b' } }),
    createDefaultElement('field', { xMm: 120, yMm: 10, wMm: 56, hMm: 7, fieldName: fm.docNumber, style: { ...defaultElementStyle(), fontSizePt: 10, fontWeight: 'bold' } }),
  ];
  if (fm.date) {
    reportHeaderElements.push(
      createDefaultElement('label', { xMm: 120, yMm: 18, wMm: 56, hMm: 5, text: 'วันที่ / Date', style: { ...defaultElementStyle(), fontSizePt: 9, color: '#64748b' } }),
      createDefaultElement('field', { xMm: 120, yMm: 23, wMm: 56, hMm: 7, fieldName: fm.date, format: 'date', style: { ...defaultElementStyle(), fontSizePt: 9 } }),
    );
  }

  const detailElements: ReportElement[] = fm.lines
    ? [
        createDefaultElement('table', {
          xMm: 2,
          yMm: 2,
          wMm: 174,
          hMm: 30,
          fieldName: fm.lines,
          columns: [
            { id: uid('col'), header: 'รายการ / Description', field: 'name', widthPct: 50, align: 'left' },
            { id: uid('col'), header: 'จำนวน', field: 'quantity', widthPct: 16, align: 'right' },
            { id: uid('col'), header: 'ราคา/หน่วย', field: 'price_unit', widthPct: 16, align: 'right' },
            { id: uid('col'), header: 'จำนวนเงิน', field: 'price_subtotal', widthPct: 18, align: 'right' },
          ],
        }),
      ]
    : [];

  const footerElements: ReportElement[] = [
    createDefaultElement('line', { xMm: 2, yMm: 2, wMm: 174, hMm: 1 }),
  ];
  if (fm.amountTotal) {
    footerElements.push(
      createDefaultElement('field', { xMm: 2, yMm: 6, wMm: 100, hMm: 8, fieldName: fm.amountTotal, format: 'bahttext', style: { ...defaultElementStyle(), fontSizePt: 9, fontStyle: 'italic', color: '#334155' } }),
      createDefaultElement('label', { xMm: 112, yMm: 5, wMm: 30, hMm: 7, text: 'รวมทั้งสิ้น', style: { ...defaultElementStyle(), fontSizePt: 10, fontWeight: 'bold', textAlign: 'right' } }),
      createDefaultElement('summary', { xMm: 144, yMm: 5, wMm: 32, hMm: 7, fieldName: fm.amountTotal, summaryFn: 'sum', format: 'currency_thb' }),
    );
  }
  if (presetId === 'receipt_th') {
    footerElements.push(createDefaultElement('qrcode', { xMm: 4, yMm: 18, wMm: 20, hMm: 20, qrValue: 'https://nexa.erp/receipt' }));
  }
  footerElements.push(
    createDefaultElement('label', { xMm: 116, yMm: 28, wMm: 58, hMm: 6, text: 'ลงชื่อ ________________________', style: { ...defaultElementStyle(), fontSizePt: 9, textAlign: 'center', color: '#475569' } }),
    createDefaultElement('label', { xMm: 116, yMm: 34, wMm: 58, hMm: 6, text: presetId === 'receipt_th' ? 'ผู้รับเงิน / Receiver' : 'ผู้มีอำนาจลงนาม / Authorized', style: { ...defaultElementStyle(), fontSizePt: 8, textAlign: 'center', color: '#64748b' } }),
  );

  return {
    version: 1,
    bands: [
      {
        id: uid('band'),
        type: 'page_header',
        label: 'Page Header',
        heightMm: 16,
        visible: true,
        elements: [
          createDefaultElement('image', { xMm: 2, yMm: 2, wMm: 26, hMm: 12 }),
          createDefaultElement('label', {
            xMm: 90,
            yMm: 3,
            wMm: 86,
            hMm: 10,
            text: titleMap[presetId],
            style: { ...defaultElementStyle(), fontSizePt: 13, fontWeight: 'bold', textAlign: 'right', color: '#0f172a' },
          }),
        ],
      },
      {
        id: uid('band'),
        type: 'report_header',
        label: 'Report Header',
        heightMm: 34,
        visible: true,
        elements: reportHeaderElements,
      },
      {
        id: uid('band'),
        type: 'group_header',
        label: 'Group Header',
        heightMm: 12,
        visible: false,
        groupByField: '',
        elements: [],
      },
      {
        id: uid('band'),
        type: 'detail',
        label: 'Detail',
        heightMm: 38,
        visible: true,
        elements: detailElements,
      },
      {
        id: uid('band'),
        type: 'group_footer',
        label: 'Group Footer',
        heightMm: 12,
        visible: false,
        groupByField: '',
        elements: [],
      },
      {
        id: uid('band'),
        type: 'report_footer',
        label: 'Report Footer',
        heightMm: 42,
        visible: true,
        elements: footerElements,
      },
      {
        id: uid('band'),
        type: 'page_footer',
        label: 'Page Footer',
        heightMm: 14,
        visible: true,
        elements: [
          createDefaultElement('page_info', { xMm: 120, yMm: 3, wMm: 56, hMm: 7 }),
        ],
      },
    ],
  };
}

export function renderSamplePreviewHtml(html: string): string {
  const sampleLines = [
    { name: 'บริการที่ปรึกษาและพัฒนาระบบ', quantity: '1', price_unit: '10,000.00', price_subtotal: '10,000.00' },
    { name: 'ค่าบำรุงรักษารายเดือน', quantity: '1', price_unit: '700.00', price_subtotal: '700.00' },
  ];

  let out = html.replace(/\{%\s*for\s+([a-zA-Z_][a-zA-Z0-9_]*)\s+in\s+[^%]+%\}([\s\S]*?)\{%\s*endfor\s*%\}/g, (_m, varName: string, rowTpl: string) => {
    return sampleLines.map((line) => {
      return rowTpl.replace(/\{\{\s*([^}]+)\s*\}\}/g, (_em, rawExpr: string) => {
        const expr = rawExpr.trim();
        if (expr === `${varName}.name` || expr.endsWith('.name')) return line.name;
        if (expr.includes('qty') || expr.includes('quantity')) return line.quantity;
        if (expr.includes('price_unit') || expr.includes('unit_price')) return line.price_unit;
        if (expr.includes('subtotal') || expr.includes('total') || expr.includes('amount')) return line.price_subtotal;
        return line.name;
      });
    }).join('');
  });

  out = out.replace(/\{%\s*(?:if|elif)[^%]*%\}/g, '').replace(/\{%\s*(?:else|endif)\s*%\}/g, '');

  out = out.replace(/\{\{\s*([^}]+)\s*\}\}/g, (_m, rawExpr: string) => {
    const expr = rawExpr.trim();
    if (/\|\s*bahttext\b/.test(expr)) return 'หนึ่งหมื่นเจ็ดร้อยบาทถ้วน';
    if (/\|\s*count\b/.test(expr)) return '2';
    if (/\|\s*money\b/.test(expr)) return '฿ 10,700.00';
    if (/\|\s*datetime\b/.test(expr)) return '20/12/2026 09:00';
    if (/\|\s*date\b/.test(expr)) return '20/12/2026';
    if (/partner/i.test(expr)) return 'บริษัท ตัวอย่าง (ประเทศไทย) จำกัด';
    if (/amount|total/i.test(expr)) return '10,700.00';
    if (/name|number|doc/i.test(expr)) return 'DOC-2026-0001';
    if (/date/i.test(expr)) return '20/12/2026';
    return 'ตัวอย่างข้อมูล';
  });

  out = out.replace(/<span class="pageNumber"><\/span>/g, '1').replace(/<span class="totalPages"><\/span>/g, '1');
  return out;
}

export function compileReportDesign(design: ReportDesign, pageMinHeightMm = 250): CompiledReportHtml {
  const font = design.fontFamily || 'Sarabun';
  const pageHeaders = design.bands.filter((b) => b.type === 'page_header' && b.visible && b.elements.length > 0);
  const pageFooters = design.bands.filter((b) => b.type === 'page_footer' && b.visible && b.elements.length > 0);
  const bodyBands = design.bands.filter((b) => b.type !== 'page_header' && b.type !== 'page_footer' && b.visible);
  const bodyInner = bodyBands.map((b) => compileBand(b, font, b.type === 'report_footer')).join('');
  const safeMinH = Math.max(100, Math.round(pageMinHeightMm));

  return {
    headerHtml: pageHeaders.map((b) => compileBand(b, font)).join(''),
    bodyHtml: `<div style="display:flex;flex-direction:column;min-height:${safeMinH}mm;width:100%;box-sizing:border-box">${bodyInner}</div>`,
    footerHtml: pageFooters.map((b) => compileBand(b, font)).join(''),
  };
}
