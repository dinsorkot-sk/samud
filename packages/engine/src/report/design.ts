import { renderSVG } from 'uqr';
import { ValidationError, type Domain } from '../contracts/index.js';
import { escapeHtml } from '../mail/sanitize.js';
import { validateTemplate } from '../mail/template.js';

/**
 * Drag-and-drop report layouts.
 *
 * `design_source` (shipped by a pack or module) is the catalog: which ready-made pieces and columns
 * a document offers and how each one is rendered. `design` is the layout an administrator arranged
 * from that catalog. A layout never contains template code: its texts are always escaped, so it only
 * can show what the catalog offers. Upgrades replace the catalog and leave the layout alone, so a
 * layout that names a piece the catalog no longer has skips that piece instead of failing.
 */

export const DESIGN_ALIGN = ['L', 'C', 'R'] as const;
export const DESIGN_BANDS = ['ph', 'head', 'sum'] as const;
export type DesignAlign = (typeof DESIGN_ALIGN)[number];
export type DesignBand = (typeof DESIGN_BANDS)[number];

export interface DesignBlock { key: string; align: DesignAlign; hide?: boolean; text?: string }
export interface DesignColumn { key: string; label: string }
export interface ReportDesign {
  version: 1;
  size: 'A4' | 'A5';
  style: 'plain' | 'grid';
  color: string;
  logo: string | null;
  page: 'off' | DesignAlign;
  /** ph = page header (every page), head = document header, sum = below the items; rows of 1 to 3 blocks */
  bands: Record<DesignBand, DesignBlock[][]>;
  columns: DesignColumn[];
}

/** `template` may contain [[text]] once: the user's own text, or else `text`. */
export interface DesignPiece {
  label: string;
  template: string;
  text?: string;
  textLabel?: string;
  /** NX-Expr: the piece has something to show (only used by blocks that hide when empty) */
  when?: string;
  example?: string;
  required?: boolean;
}
export interface DesignSourceColumn { label: string; template: string; num?: boolean; example?: string }
export interface ReportDesignSource {
  version: 1;
  lang?: string;
  tz?: string;
  /** word before the page number */
  pageLabel?: string;
  /** field path of the item lines; column templates use the loop variable `line` */
  lines: string;
  pieces: Record<string, DesignPiece>;
  columns: Record<string, DesignSourceColumn>;
  /** `payload` is an NX-Expr giving the text to encode */
  qr?: { payload: string; caption?: string; example?: string };
  sampleDomain?: Domain;
  default: ReportDesign;
}

export const DESIGN_TEXT_MARK = '[[text]]';
/** One request (100 kB) has to carry the logo and the rest of the layout. */
export const MAX_LOGO_CHARS = 64_000;
const MAX_TEXT = 500;
const MAX_LABEL = 80;
const MAX_ROWS = 20;
const MAX_COLUMNS = 12;
const MAX_CATALOG = 40;
const KEY = /^[a-z][a-z0-9_]{0,39}$/;
const PATH = /^[a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)*$/;
const COLOR = /^#[0-9a-f]{6}$/;
const MARGIN_MM = { A4: 14, A5: 10 } as const;

/** Pieces every catalog has; `logo` and `qr` get their image from CSS variables. */
const BUILTIN: Record<string, DesignPiece> = {
  logo: { label: 'Logo', template: '<div class="rd-logo"></div>' },
  note: { label: 'Text', template: DESIGN_TEXT_MARK, text: '' },
  line: { label: 'Line', template: '<div class="rd-line"></div>' },
};
export const DESIGN_REPEATABLE = ['note', 'line'];

function fail(message: string): never {
  throw new ValidationError(`Invalid report design: ${message}`);
}

function object(value: unknown, what: string, allowed: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) fail(`${what} must be an object`);
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown !== undefined) fail(`${what} has an unknown setting '${unknown.slice(0, 40)}'`);
  return value as Record<string, unknown>;
}

function text(value: unknown, what: string, max: number, required = false): string {
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) fail(`${what} must be text of at most ${max} characters`);
  return value;
}

function list(value: unknown, what: string, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) fail(`${what} must be a list of at most ${max} items`);
  return Array.from(value);
}

function oneOf<T extends string>(value: unknown, what: string, allowed: readonly T[]): T {
  const found = allowed.find((item) => item === value);
  if (found === undefined) fail(`${what} must be one of ${allowed.join(', ')}`);
  return found;
}

function key(value: unknown, what: string): string {
  if (typeof value !== 'string' || !KEY.test(value)) fail(`${what} has an invalid name`);
  return value;
}

function parseLogo(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || value.length > MAX_LOGO_CHARS) fail('the logo is too large');
  const match = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match) fail('the logo must be a PNG or JPEG image');
  const bytes = Buffer.from(match[2]!, 'base64');
  const magic = match[1] === 'png' ? '89504e470d0a1a0a' : 'ffd8ff';
  if (!bytes.toString('hex', 0, 8).startsWith(magic)) fail('the logo must be a PNG or JPEG image');
  return value;
}

/** Check and normalize a layout. Piece and column names are not checked against a catalog. */
export function parseReportDesign(value: unknown): ReportDesign {
  const raw = object(value, 'layout', ['version', 'size', 'style', 'color', 'logo', 'page', 'bands', 'columns']);
  if (raw.version !== 1) fail('unsupported version');
  const bandsRaw = object(raw.bands, 'bands', DESIGN_BANDS);
  const bands = Object.fromEntries(DESIGN_BANDS.map((band) => [band, list(bandsRaw[band] ?? [], `band ${band}`, MAX_ROWS).map((row) => {
    const blocks = list(row, 'a row', 3).map((item): DesignBlock => {
      const block = object(item, 'a piece', ['key', 'align', 'hide', 'text']);
      const out: DesignBlock = { key: key(block.key, 'a piece'), align: oneOf(block.align, 'align', DESIGN_ALIGN) };
      if (block.hide !== undefined) {
        if (typeof block.hide !== 'boolean') fail('hide must be true or false');
        if (block.hide) out.hide = true;
      }
      if (block.text !== undefined && block.text !== null) out.text = text(block.text, 'text', MAX_TEXT);
      return out;
    });
    if (!blocks.length) fail('a row needs at least one piece');
    return blocks;
  })])) as ReportDesign['bands'];
  const once = Object.values(bands).flat(2).map((block) => block.key).filter((name) => !DESIGN_REPEATABLE.includes(name));
  if (new Set(once).size !== once.length) fail('a piece can be used once');
  const columns = list(raw.columns, 'columns', MAX_COLUMNS).map((item): DesignColumn => {
    const column = object(item, 'a column', ['key', 'label']);
    return { key: key(column.key, 'a column'), label: text(column.label, 'column title', MAX_LABEL) };
  });
  if (!columns.length) fail('the table needs at least one column');
  if (new Set(columns.map((column) => column.key)).size !== columns.length) fail('a column can be used once');
  if (typeof raw.color !== 'string' || !COLOR.test(raw.color)) fail('color must look like #1d5fd1');
  return {
    version: 1,
    size: oneOf(raw.size, 'size', ['A4', 'A5'] as const),
    style: oneOf(raw.style, 'style', ['plain', 'grid'] as const),
    color: raw.color,
    logo: parseLogo(raw.logo),
    page: oneOf(raw.page, 'page', ['off', ...DESIGN_ALIGN] as const),
    bands,
    columns,
  };
}

function catalog(value: unknown, what: string): [string, unknown][] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) fail(`${what} must be an object`);
  const entries = Object.entries(value);
  if (entries.length > MAX_CATALOG) fail(`${what} has too many entries`);
  for (const [name] of entries) key(name, what);
  return entries;
}

/** Check and normalize a catalog, including the syntax of every template in it. */
export function parseReportDesignSource(value: unknown): ReportDesignSource {
  const raw = object(value, 'catalog', ['version', 'lang', 'tz', 'pageLabel', 'lines', 'pieces', 'columns', 'qr', 'sampleDomain', 'default']);
  if (raw.version !== 1) fail('unsupported catalog version');
  if (typeof raw.lines !== 'string' || !PATH.test(raw.lines)) fail('lines must be a field path');
  const optional = (from: Record<string, unknown>, name: string, max: number) => (from[name] === undefined ? {} : { [name]: text(from[name], name, max) });
  const pieces = Object.fromEntries(catalog(raw.pieces, 'pieces').map(([name, item]): [string, DesignPiece] => {
    if (Object.hasOwn(BUILTIN, name) || name === 'qr') fail(`'${name}' is a built-in piece`);
    const piece = object(item, `piece ${name}`, ['label', 'template', 'text', 'textLabel', 'when', 'example', 'required']);
    if (piece.required !== undefined && typeof piece.required !== 'boolean') fail('required must be true or false');
    return [name, {
      label: text(piece.label, 'label', MAX_LABEL, true),
      template: text(piece.template, 'template', 10_000, true),
      ...optional(piece, 'text', 5_000), ...optional(piece, 'textLabel', MAX_LABEL), ...optional(piece, 'when', 1_000), ...optional(piece, 'example', 1_000),
      ...(piece.required ? { required: true } : {}),
    }];
  }));
  const columns = Object.fromEntries(catalog(raw.columns, 'columns').map(([name, item]): [string, DesignSourceColumn] => {
    const column = object(item, `column ${name}`, ['label', 'template', 'num', 'example']);
    if (column.num !== undefined && typeof column.num !== 'boolean') fail('num must be true or false');
    return [name, {
      label: text(column.label, 'label', MAX_LABEL, true),
      template: text(column.template, 'template', 5_000, true),
      ...(column.num ? { num: true } : {}), ...optional(column, 'example', 200),
    }];
  }));
  if (!Object.keys(columns).length) fail('the catalog needs at least one column');
  let qr: ReportDesignSource['qr'];
  if (raw.qr !== undefined) {
    const item = object(raw.qr, 'qr', ['payload', 'caption', 'example']);
    qr = { payload: text(item.payload, 'payload', 1_000, true), ...optional(item, 'caption', 1_000), ...optional(item, 'example', 500) };
  }
  if (raw.sampleDomain !== undefined && !Array.isArray(raw.sampleDomain)) fail('sampleDomain must be a list');
  const standard = parseReportDesign(raw.default);
  // the database does not keep the key order of json objects: show the catalog in the order of the default layout
  const ordered = <T>(items: Record<string, T>, used: string[]) => Object.fromEntries(
    [...new Set([...used, ...Object.keys(items)])].flatMap((name) => (Object.hasOwn(items, name) ? [[name, items[name]!]] : [])),
  ) as Record<string, T>;
  const source: ReportDesignSource = {
    version: 1, lines: raw.lines,
    pieces: ordered(pieces, DESIGN_BANDS.flatMap((band) => standard.bands[band].flat().map((block) => block.key))),
    columns: ordered(columns, standard.columns.map((column) => column.key)), ...(qr ? { qr } : {}),
    ...optional(raw, 'lang', 20), ...optional(raw, 'tz', 60), ...optional(raw, 'pageLabel', 40),
    ...(raw.sampleDomain ? { sampleDomain: raw.sampleDomain as Domain } : {}),
    default: standard,
  };
  if (source.lang !== undefined && !/^[a-z]{2,3}(_[A-Za-z0-9@]+)?$/.test(source.lang)) fail('lang must be a language code');
  if (source.tz !== undefined) {
    try { new Intl.DateTimeFormat('en-US', { timeZone: source.tz }); } catch { fail('unknown time zone'); }
  }
  validateTemplate({ body_html: compileCatalog(source) });
  if (qr) validateTemplate({ subject: `{{ ${qr.payload} }}` });
  return source;
}

/** Every piece of the catalog by name, built-in ones included. */
export function designPieces(source: ReportDesignSource): Record<string, DesignPiece> {
  return {
    logo: BUILTIN.logo!,
    ...source.pieces,
    ...(source.qr ? { qr: { label: 'QR', template: `<div class="rd-qr"></div><div class="rd-cap">${DESIGN_TEXT_MARK}</div>`, text: source.qr.caption ?? '', when: source.qr.payload } } : {}),
    note: BUILTIN.note!,
    line: BUILTIN.line!,
  };
}

/** Text typed by a person: no markup and no template syntax survives. */
function literal(value: string): string {
  return escapeHtml(value.trim()).replace(/\{/g, '&#123;').replace(/\r?\n/g, '<br>');
}

function fill(template: string, content: string): string {
  return template.replace(DESIGN_TEXT_MARK, () => content);
}

/** The template of a layout; its look comes from DESIGN_CSS and designCss(). */
export function compileDesign(design: ReportDesign, source: ReportDesignSource): string {
  const pieces = designPieces(source);
  const band = (rows: DesignBlock[][]) => rows.map((row) => {
    const cells = row.flatMap((block) => {
      const piece = Object.hasOwn(pieces, block.key) ? pieces[block.key]! : null;
      if (!piece || (block.key === 'logo' && !design.logo) || (block.key === 'note' && !block.text?.trim())) return [];
      const html = fill(piece.template, block.text?.trim() ? literal(block.text) : piece.text ?? '');
      // a QR block without a payload has nothing to scan, so it never leaves an empty frame
      const when = piece.when && (block.hide || block.key === 'qr') ? piece.when : null;
      return [{ when, html: `<td class="rd-b rd-${block.align}">${html}</td>` }];
    });
    if (!cells.length) return '';
    const inner = cells.map((cell) => (cell.when ? `{% if ${cell.when} %}${cell.html}{% endif %}` : cell.html)).join('');
    const table = `<table class="rd-row rd-n${cells.length}"><tbody><tr>${inner}</tr></tbody></table>`;
    return cells.every((cell) => cell.when) ? `{% if ${cells.map((cell) => `(${cell.when})`).join(' or ')} %}${table}{% endif %}` : table;
  }).join('');
  const columns = design.columns.flatMap((column) => {
    const item = Object.hasOwn(source.columns, column.key) ? source.columns[column.key]! : null;
    return item ? [{ label: column.label, item }] : [];
  });
  const cls = (item: DesignSourceColumn) => (item.num ? ' class="rd-num"' : '');
  const items = columns.length
    ? `<table class="rd-items"><thead><tr>${columns.map(({ label, item }) => `<th${cls(item)}>${literal(label)}</th>`).join('')}</tr></thead>` +
      `<tbody>{% for line in ${source.lines} %}<tr>${columns.map(({ item }) => `<td${cls(item)}>${item.template}</td>`).join('')}</tr>{% endfor %}</tbody></table>`
    : '';
  const header = band(design.bands.ph);
  // the outer table repeats its head on every page
  return `<div class="rd rd-${design.style} rd-${design.size}"><table class="rd-doc">` +
    (header ? `<thead><tr><td>${header}</td></tr></thead>` : '') +
    `<tbody><tr><td>${band(design.bands.head)}${items}<div class="rd-sum">${band(design.bands.sum)}</div></td></tr></tbody></table></div>`;
}

export const DESIGN_CUT = '<hr class="rd-cut">';

/** Every piece (html, own text, has content) and every line once, for the designer's canvas. */
export function compileCatalog(source: ReportDesignSource): string {
  const pieces = Object.values(designPieces(source)).flatMap((piece) => [
    piece.template, piece.text ?? '', piece.when ? `{% if ${piece.when} %}1{% endif %}` : '1',
  ]);
  const lines = `{% for line in ${source.lines} %}${Object.values(source.columns).map((column) => column.template + DESIGN_CUT).join('')}{% endfor %}`;
  return [...pieces, lines].join(DESIGN_CUT);
}

export function designPageFooter(design: ReportDesign, source: ReportDesignSource): string {
  if (design.page === 'off') return '';
  const align = { L: 'left', C: 'center', R: 'right' }[design.page];
  return `<div align="${align}">${literal(source.pageLabel ?? 'Page')} <span class="pageNumber"></span> / <span class="totalPages"></span></div>`;
}

export function designMargins(design: ReportDesign): { top: number; right: number; bottom: number; left: number } {
  const side = MARGIN_MM[design.size];
  return { top: side, right: side, bottom: design.page === 'off' ? side : Math.max(side, 14), left: side };
}

/** QR image as an SVG data URL, or null when there is nothing to encode. */
export function designQr(payload: string): string | null {
  if (!payload) return null;
  try {
    return `data:image/svg+xml;base64,${Buffer.from(renderSVG(payload, { ecc: 'M', border: 4 })).toString('base64')}`;
  } catch {
    throw new ValidationError('The QR text is too long');
  }
}

/** Shared by the PDF and the designer's canvas, so both look the same. */
export const DESIGN_CSS = [
  ".rd{--rd-c:#1d5fd1;font-family:'Sarabun',Arial,sans-serif;font-size:14px;line-height:1.5;color:#1b2432;overflow-wrap:anywhere}",
  '.rd.rd-A5{font-size:12px}',
  '.rd *{box-sizing:border-box}',
  '.rd b,.rd strong{font-weight:700}',
  '.rd small{font-size:.86em;color:#4b5666}',
  '.rd table{width:100%;border-collapse:collapse;margin:0}',
  '.rd .rd-doc>*>tr>td{padding:0}',
  '.rd .rd-row{table-layout:fixed}',
  '.rd .rd-b{padding:5px 0;vertical-align:top}',
  '.rd .rd-b+.rd-b{padding-left:12px}',
  '.rd .rd-L{text-align:left}.rd .rd-C{text-align:center}.rd .rd-R{text-align:right}',
  '.rd .rd-title{font-size:1.6em;font-weight:700;line-height:1.3;color:var(--rd-c)}',
  '.rd .rd-amount{font-size:1.45em;font-weight:700;line-height:1.35;color:var(--rd-c)}',
  '.rd .rd-logo{height:18mm;background:var(--rd-logo,none) left center/contain no-repeat}',
  '.rd .rd-C .rd-logo{background-position:center}.rd .rd-R .rd-logo{background-position:right center}',
  '.rd .rd-qr{width:32mm;height:32mm;background:var(--rd-qr,none) center/contain no-repeat}',
  '.rd .rd-C .rd-qr{margin-left:auto;margin-right:auto}.rd .rd-R .rd-qr{margin-left:auto}',
  '.rd .rd-cap{font-size:.86em}',
  '.rd .rd-line{border-top:1px solid #8d98a9;margin:4px 0;height:0}',
  '.rd .rd-sum{break-inside:avoid}',
  '.rd .rd-sign{margin-top:38px}',
  '.rd .rd-sign td{width:50%;text-align:center;padding:0 18px}',
  '.rd .rd-sign div{border-top:1px dotted #333;padding-top:3px}',
  '.rd .rd-items{margin:8px 0}',
  '.rd .rd-items th{text-align:left;font-weight:700;padding:6px 5px;border-bottom:2px solid var(--rd-c);vertical-align:bottom}',
  '.rd .rd-items td{padding:5px;border-bottom:1px solid #dfe4ec;vertical-align:top}',
  '.rd .rd-items .rd-num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}',
  '.rd .rd-items th.rd-num{white-space:normal}',
  '.rd.rd-grid .rd-items th,.rd.rd-grid .rd-items td{border:1px solid #8d98a9}',
  '.rd.rd-grid .rd-items th{border-bottom:2px solid var(--rd-c)}',
  '.rd tr,.rd .rd-row{break-inside:avoid}',
  '.rd .rd-doc>tbody>tr{break-inside:auto}',
].join('');

/** Values are validated by parseReportDesign and designQr: a hex color and base64 data URLs only. */
export function designCss(design: ReportDesign, qr: string | null): string {
  const images = (design.logo ? `;--rd-logo:url(${design.logo})` : '') + (qr ? `;--rd-qr:url(${qr})` : '');
  return `${DESIGN_CSS}.rd{--rd-c:${design.color}${images}}`;
}
