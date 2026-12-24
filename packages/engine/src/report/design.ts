import { renderSVG } from 'uqr';
import { ValidationError, type Domain } from '../contracts/index.js';
import { escapeHtml } from '../mail/sanitize.js';
import { validateTemplate } from '../mail/template.js';

/**
 * Drag-and-drop report layouts.
 *
 * `design_source` (shipped by a pack or module) is the catalog: which ready-made pieces and columns
 * a document offers and how each one is rendered. `design` is the layout an administrator arranged
 * from that catalog; without one the document prints with the `default` layout of the catalog. A layout never contains template code: its texts are always escaped, so it only
 * can show what the catalog offers. Upgrades replace the catalog and leave the layout alone, so a
 * layout that names a piece the catalog no longer has skips that piece instead of failing.
 *
 * With `mode: 'free'` every piece has a place and a size in millimetres inside its band. The places
 * become the lines of a CSS grid, so a piece with more text than fits pushes what is below it down
 * instead of printing over it.
 */

export const DESIGN_ALIGN = ['L', 'C', 'R'] as const;
export const DESIGN_BANDS = ['ph', 'head', 'sum'] as const;
export type DesignAlign = (typeof DESIGN_ALIGN)[number];
export type DesignBand = (typeof DESIGN_BANDS)[number];

/** Millimetres from the top left corner of the band. */
export interface DesignBox { x: number; y: number; w: number; h: number }
export interface DesignBlock {
  key: string; align: DesignAlign; hide?: boolean; text?: string;
  /** free mode only: place and size, letter size in percent, bold, a frame around the piece */
  box?: DesignBox; scale?: number; bold?: boolean; frame?: boolean;
}
/** `width` is a share of the table; the shares in use are scaled to 100 %. */
export interface DesignColumn { key: string; label: string; width?: number }
export interface ReportDesign {
  version: 1;
  size: 'A4' | 'A5';
  style: 'plain' | 'grid';
  color: string;
  logo: string | null;
  page: 'off' | DesignAlign;
  /** 'free': pieces are placed in millimetres and every row of a band holds one piece */
  mode?: 'free';
  /** free mode only: height of each band in millimetres */
  heights?: Record<DesignBand, number>;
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
/** `required` columns and pieces cannot be taken off in the designer, for what the law asks of a document. */
export interface DesignSourceColumn { label: string; template: string; num?: boolean; example?: string; required?: boolean }
export interface ReportDesignSource {
  version: 1;
  lang?: string;
  tz?: string;
  /** word before the page number */
  pageLabel?: string;
  /** field path of the item lines; column templates use the loop variable `line`. Left out: a document without an item table */
  lines?: string;
  /** NX-Expr: print only the lines it holds for, e.g. `line.x_is_base` */
  lineWhen?: string;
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
const MAX_ROWS = 60;
const MAX_COLUMNS = 12;
const MAX_CATALOG = 40;
const KEY = /^[a-z][a-z0-9_]{0,39}$/;
const PATH = /^[a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)*$/;
const COLOR = /^#[0-9a-f]{6}$/;
const MARGIN_MM = { A4: 14, A5: 10 } as const;
/** Paper width between the margins. */
export const DESIGN_WIDTH_MM = { A4: 182, A5: 128 } as const;
export const MAX_BAND_MM = { A4: 260, A5: 180 } as const;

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

/** A number with one decimal, so a layout never carries rounding noise into the style rules. */
function decimal(value: unknown, what: string, min: number, max: number): number {
  const rounded = typeof value === 'number' ? Math.round(value * 10) / 10 : NaN;
  if (!(rounded >= min && rounded <= max)) fail(`${what} must be a number from ${min} to ${max}`);
  return rounded;
}

function flag(value: unknown, what: string): boolean {
  if (value !== undefined && typeof value !== 'boolean') fail(`${what} must be true or false`);
  return value === true;
}

function parseBox(value: unknown, size: ReportDesign['size']): DesignBox {
  const raw = object(value, 'a place', ['x', 'y', 'w', 'h']);
  const width = DESIGN_WIDTH_MM[size];
  const height = MAX_BAND_MM[size];
  const box = {
    x: decimal(raw.x, 'x', 0, width), y: decimal(raw.y, 'y', 0, height), w: decimal(raw.w, 'width', 1, width), h: decimal(raw.h, 'height', 1, height),
  };
  if (box.x + box.w > width + 0.05) fail('a piece reaches past the edge of the paper');
  if (box.y + box.h > height + 0.05) fail('a piece reaches past the end of its part');
  return box;
}

/** What a layout must have for this catalog but does not, or null when it is complete. */
export function missingInDesign(design: ReportDesign, source: Pick<ReportDesignSource, 'lines' | 'pieces' | 'columns'>): string | null {
  if (source.lines && !design.columns.length) return 'the table needs at least one column';
  const used = new Set(Object.values(design.bands).flat(2).map((block) => block.key));
  const shown = new Set(design.columns.map((column) => column.key));
  const lost = Object.entries(source.pieces).find(([name, piece]) => piece.required && !used.has(name))
    ?? Object.entries(source.columns).find(([name, column]) => column.required && !shown.has(name));
  return lost ? `'${lost[1].label}' cannot be left out` : null;
}

/**
 * A stored layout when it is complete for this catalog, else the standard one, so that a document
 * never prints without a required part, also after an upgrade that adds one.
 */
export function usableDesign(value: unknown, source: ReportDesignSource): ReportDesign | null {
  const design = value ? parseReportDesign(value) : null;
  return design && !missingInDesign(design, source) ? design : null;
}

/** Check and normalize a layout. Piece and column names are not checked; pass the catalog to check that nothing is missing. */
export function parseReportDesign(value: unknown, source?: Pick<ReportDesignSource, 'lines' | 'pieces' | 'columns'>): ReportDesign {
  const raw = object(value, 'layout', ['version', 'size', 'style', 'color', 'logo', 'page', 'mode', 'heights', 'bands', 'columns']);
  if (raw.version !== 1) fail('unsupported version');
  const size = oneOf(raw.size, 'size', ['A4', 'A5'] as const);
  if (raw.mode !== undefined && raw.mode !== 'free') fail("mode must be 'free' or left out");
  const free = raw.mode === 'free';
  if (!free && raw.heights !== undefined) fail('heights need the free mode');
  const bandsRaw = object(raw.bands, 'bands', DESIGN_BANDS);
  const bands = Object.fromEntries(DESIGN_BANDS.map((band) => [band, list(bandsRaw[band] ?? [], `band ${band}`, MAX_ROWS).map((row) => {
    const blocks = list(row, 'a row', free ? 1 : 3).map((item): DesignBlock => {
      const block = object(item, 'a piece', ['key', 'align', 'hide', 'text', ...(free ? ['box', 'scale', 'bold', 'frame'] : [])]);
      const out: DesignBlock = { key: key(block.key, 'a piece'), align: oneOf(block.align, 'align', DESIGN_ALIGN) };
      if (flag(block.hide, 'hide')) out.hide = true;
      if (block.text !== undefined && block.text !== null) out.text = text(block.text, 'text', MAX_TEXT);
      if (free) {
        out.box = parseBox(block.box, size);
        if (block.scale !== undefined) out.scale = Math.round(decimal(block.scale, 'letter size', 50, 300));
        if (flag(block.bold, 'bold')) out.bold = true;
        if (flag(block.frame, 'frame')) out.frame = true;
      }
      return out;
    });
    if (!blocks.length) fail('a row needs at least one piece');
    return blocks;
  })])) as ReportDesign['bands'];
  const once = Object.values(bands).flat(2).map((block) => block.key).filter((name) => !DESIGN_REPEATABLE.includes(name));
  if (new Set(once).size !== once.length) fail('a piece can be used once');
  const columns = list(raw.columns, 'columns', MAX_COLUMNS).map((item): DesignColumn => {
    const column = object(item, 'a column', ['key', 'label', 'width']);
    return {
      key: key(column.key, 'a column'), label: text(column.label, 'column title', MAX_LABEL),
      ...(column.width === undefined ? {} : { width: decimal(column.width, 'column width', 1, 100) }),
    };
  });
  if (new Set(columns.map((column) => column.key)).size !== columns.length) fail('a column can be used once');
  if (typeof raw.color !== 'string' || !COLOR.test(raw.color)) fail('color must look like #1d5fd1');
  let heights: ReportDesign['heights'];
  if (free) {
    const given = object(raw.heights, 'heights', DESIGN_BANDS);
    // a part is always tall enough for its pieces
    heights = Object.fromEntries(DESIGN_BANDS.map((band) => [band, Math.max(
      decimal(given[band], `height of ${band}`, 0, MAX_BAND_MM[size]), ...bands[band].flat().map(({ box }) => Math.round((box!.y + box!.h) * 10) / 10),
    )])) as Record<DesignBand, number>;
  }
  const design: ReportDesign = {
    version: 1,
    size,
    style: oneOf(raw.style, 'style', ['plain', 'grid'] as const),
    color: raw.color,
    logo: parseLogo(raw.logo),
    page: oneOf(raw.page, 'page', ['off', ...DESIGN_ALIGN] as const),
    ...(heights ? { mode: 'free' as const, heights } : {}),
    bands,
    columns,
  };
  const missing = source ? missingInDesign(design, source) : null;
  if (missing) fail(missing);
  return design;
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
  const raw = object(value, 'catalog', ['version', 'lang', 'tz', 'pageLabel', 'lines', 'lineWhen', 'pieces', 'columns', 'qr', 'sampleDomain', 'default']);
  if (raw.version !== 1) fail('unsupported catalog version');
  if (raw.lines !== undefined && (typeof raw.lines !== 'string' || !PATH.test(raw.lines))) fail('lines must be a field path');
  if (raw.lines === undefined && raw.lineWhen !== undefined) fail('lineWhen needs lines');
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
  const columns = Object.fromEntries(catalog(raw.columns ?? {}, 'columns').map(([name, item]): [string, DesignSourceColumn] => {
    const column = object(item, `column ${name}`, ['label', 'template', 'num', 'example', 'required']);
    if (column.required !== undefined && typeof column.required !== 'boolean') fail('required must be true or false');
    if (column.num !== undefined && typeof column.num !== 'boolean') fail('num must be true or false');
    return [name, {
      label: text(column.label, 'label', MAX_LABEL, true),
      template: text(column.template, 'template', 5_000, true),
      ...(column.num ? { num: true } : {}), ...optional(column, 'example', 200), ...(column.required ? { required: true } : {}),
    }];
  }));
  if (raw.lines !== undefined && !Object.keys(columns).length) fail('the catalog needs at least one column');
  if (raw.lines === undefined && Object.keys(columns).length) fail('columns need lines');
  let qr: ReportDesignSource['qr'];
  if (raw.qr !== undefined) {
    const item = object(raw.qr, 'qr', ['payload', 'caption', 'example']);
    qr = { payload: text(item.payload, 'payload', 1_000, true), ...optional(item, 'caption', 1_000), ...optional(item, 'example', 500) };
  }
  if (raw.sampleDomain !== undefined && !Array.isArray(raw.sampleDomain)) fail('sampleDomain must be a list');
  const standard = parseReportDesign(raw.default, { lines: raw.lines, pieces, columns });
  // the database does not keep the key order of json objects: show the catalog in the order of the default layout
  const ordered = <T>(items: Record<string, T>, used: string[]) => Object.fromEntries(
    [...new Set([...used, ...Object.keys(items)])].flatMap((name) => (Object.hasOwn(items, name) ? [[name, items[name]!]] : [])),
  ) as Record<string, T>;
  const source: ReportDesignSource = {
    version: 1, ...(raw.lines === undefined ? {} : { lines: raw.lines }), ...optional(raw, 'lineWhen', 1_000),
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

/** Html of a piece, or null when there is nothing to print; `when` tells if this document has it. */
function blockHtml(block: DesignBlock, design: ReportDesign, pieces: Record<string, DesignPiece>): { html: string; when: string | null } | null {
  const piece = Object.hasOwn(pieces, block.key) ? pieces[block.key]! : null;
  if (!piece || (block.key === 'logo' && !design.logo) || (block.key === 'note' && !block.text?.trim())) return null;
  return {
    html: fill(piece.template, block.text?.trim() ? literal(block.text) : piece.text ?? ''),
    // a QR block without a payload has nothing to scan, so it never leaves an empty frame
    when: piece.when && (block.hide || block.key === 'qr') ? piece.when : null,
  };
}

/**
 * Style rules of a free layout: the grid of each band and the place of each piece.
 * Keep equal to freeStyles() in apps/web/app/utils/report-design.ts, which the canvas uses.
 */
export function freeStyles(design: ReportDesign): { bands: Record<DesignBand, string>; blocks: Record<DesignBand, string[]> } {
  const bands = {} as Record<DesignBand, string>;
  const blocks = {} as Record<DesignBand, string[]>;
  const mm = (value: number) => Math.round(value * 10) / 10;
  for (const band of DESIGN_BANDS) {
    const items = design.bands[band].flat().filter((block) => block.box);
    const lines = (values: number[]) => [...new Set(values.map(mm))].sort((a, b) => a - b);
    const xs = lines([0, DESIGN_WIDTH_MM[design.size], ...items.flatMap(({ box }) => [box!.x, box!.x + box!.w])]);
    // a piece that starts up to half a millimetre inside the one above starts at its end, so the longer text above still pushes it down
    const bottoms = items.map(({ box }) => mm(box!.y + box!.h));
    const top = ({ y }: DesignBox) => Math.max(mm(y), ...bottoms.filter((end) => mm(end - y) >= 0 && mm(end - y) <= 0.5));
    const ys = lines([0, design.heights?.[band] ?? 0, ...items.map(({ box }) => top(box!)), ...bottoms]);
    const ends = new Set(bottoms);
    const steps = (values: number[]) => values.slice(1).map((value, index) => `${mm(value - values[index]!)}mm`);
    const rows = steps(ys).map((step, index) => (ends.has(ys[index + 1]!) ? `minmax(${step},auto)` : step));
    bands[band] = `grid-template-columns:${steps(xs).join(' ')};grid-template-rows:${rows.join(' ') || 'none'}`;
    blocks[band] = items.map((block) => {
      const { x, y, w, h } = block.box!;
      const at = (values: number[], from: number, to: number) => `${values.indexOf(mm(from)) + 1}/${values.indexOf(mm(to)) + 1}`;
      // room for the caption under the QR; a code smaller than 20 mm is hard to scan
      const qr = block.key === 'qr' ? `;--rd-side:${mm(Math.max(20, Math.min(w, h - 5)))}mm` : '';
      const logo = block.key === 'logo' ? `;--rd-high:${mm(h)}mm` : '';
      return `grid-column:${at(xs, x, x + w)};grid-row:${at(ys, top(block.box!), y + h)}${qr}${logo}` +
        (block.scale && block.scale !== 100 ? `;font-size:${block.scale}%` : '') + (block.bold ? ';font-weight:700' : '');
    });
  }
  return { bands, blocks };
}

/** Column widths in percent (one per column in use), or null when the browser may choose. */
export function columnWidths(columns: { width?: number }[]): number[] | null {
  const set = columns.flatMap((column) => (column.width ? [column.width] : []));
  if (!set.length) return null;
  const average = set.reduce((sum, width) => sum + width, 0) / set.length;
  const all = columns.map((column) => column.width || average);
  const total = all.reduce((sum, width) => sum + width, 0);
  return all.map((width) => Math.round((width / total) * 10_000) / 100);
}

/** Known columns of a layout, in its order. */
function usedColumns(design: ReportDesign, source: ReportDesignSource): { column: DesignColumn; item: DesignSourceColumn }[] {
  return design.columns.flatMap((column) => {
    const item = Object.hasOwn(source.columns, column.key) ? source.columns[column.key]! : null;
    return item ? [{ column, item }] : [];
  });
}

/** Class names of a piece in a free layout. */
function freeClass(block: DesignBlock): string {
  const upright = block.key === 'line' && block.box!.h > block.box!.w;
  return `rd-fb rd-${block.align}${block.frame ? ' rd-frame' : ''}${upright ? ' rd-up' : ''}`;
}

/** `row` once for every item line that belongs on the document. */
function eachLine(source: ReportDesignSource, row: string): string {
  if (!source.lines) return '';
  return `{% for line in ${source.lines} %}${source.lineWhen ? `{% if ${source.lineWhen} %}${row}{% endif %}` : row}{% endfor %}`;
}

/** The template of a layout; its look comes from DESIGN_CSS and designCss(). */
export function compileDesign(design: ReportDesign, source: ReportDesignSource): string {
  const pieces = designPieces(source);
  const freeBand = (name: DesignBand) => {
    if (!design.heights![name]) return '';
    const parts = design.bands[name].flat().map((block, index) => {
      const part = blockHtml(block, design, pieces);
      if (!part) return '';
      const html = `<div class="${freeClass(block)} rd-${name}${index}">${part.html}</div>`;
      return part.when ? `{% if ${part.when} %}${html}{% endif %}` : html;
    });
    return `<div class="rd-free rd-f-${name}">${parts.join('')}</div>`;
  };
  const rowBand = (rows: DesignBlock[][]) => rows.map((row) => {
    const cells = row.flatMap((block) => {
      const part = blockHtml(block, design, pieces);
      return part ? [{ when: part.when, html: `<td class="rd-b rd-${block.align}">${part.html}</td>` }] : [];
    });
    if (!cells.length) return '';
    const inner = cells.map((cell) => (cell.when ? `{% if ${cell.when} %}${cell.html}{% endif %}` : cell.html)).join('');
    const table = `<table class="rd-row rd-n${cells.length}"><tbody><tr>${inner}</tr></tbody></table>`;
    return cells.every((cell) => cell.when) ? `{% if ${cells.map((cell) => `(${cell.when})`).join(' or ')} %}${table}{% endif %}` : table;
  }).join('');
  const band = (name: DesignBand) => (design.mode === 'free' ? freeBand(name) : rowBand(design.bands[name]));
  const columns = usedColumns(design, source);
  const fixed = columnWidths(columns.map(({ column }) => column)) ? ' rd-fixed' : '';
  const cls = (item: DesignSourceColumn) => (item.num ? ' class="rd-num"' : '');
  const items = columns.length
    ? `<table class="rd-items${fixed}"><thead><tr>${columns.map(({ column, item }) => `<th${cls(item)}>${literal(column.label)}</th>`).join('')}</tr></thead>` +
      `<tbody>${eachLine(source, `<tr>${columns.map(({ item }) => `<td${cls(item)}>${item.template}</td>`).join('')}</tr>`)}</tbody></table>`
    : '';
  const header = band('ph');
  // the outer table repeats its head on every page
  return `<div class="rd rd-${design.style} rd-${design.size}"><table class="rd-doc">` +
    (header ? `<thead><tr><td>${header}</td></tr></thead>` : '') +
    `<tbody><tr><td>${band('head')}${items}<div class="rd-sum">${band('sum')}</div></td></tr></tbody></table></div>`;
}

export const DESIGN_CUT = '<hr class="rd-cut">';

/** Every piece (html, own text, has content) and every line once, for the designer's canvas. */
export function compileCatalog(source: ReportDesignSource): string {
  const pieces = Object.values(designPieces(source)).flatMap((piece) => [
    piece.template, piece.text ?? '', piece.when ? `{% if ${piece.when} %}1{% endif %}` : '1',
  ]);
  const lines = eachLine(source, Object.values(source.columns).map((column) => column.template + DESIGN_CUT).join(''));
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
  ".rd{--rd-c:#1d5fd1;font-family:'IBM Plex Sans Thai',Arial,sans-serif;font-size:14px;line-height:1.5;color:#1b2432;overflow-wrap:anywhere}",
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
  // amounts beside their names
  '.rd .rd-L .rd-kv{width:96%}',
  '.rd .rd-R .rd-kv{max-width:92mm;margin-left:auto}',
  '.rd .rd-kv td{padding:2px 0;text-align:left;vertical-align:top}',
  '.rd .rd-kv td+td{padding-left:12px;text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}',
  '.rd .rd-kv .rd-head td{font-weight:700;border-bottom:2px solid var(--rd-c)}',
  '.rd .rd-kv .rd-total td{font-weight:700;border-top:1px solid #8d98a9;padding-top:4px}',
  '.rd .rd-text{white-space:pre-line}',
  '.rd .rd-items{margin:8px 0}',
  '.rd .rd-items th{text-align:left;font-weight:700;padding:6px 5px;border-bottom:2px solid var(--rd-c);vertical-align:bottom}',
  '.rd .rd-items td{padding:5px;border-bottom:1px solid #dfe4ec;vertical-align:top}',
  '.rd .rd-items .rd-num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}',
  '.rd .rd-items th.rd-num{white-space:normal}',
  '.rd.rd-grid .rd-items th,.rd.rd-grid .rd-items td{border:1px solid #8d98a9}',
  '.rd.rd-grid .rd-items th{border-bottom:2px solid var(--rd-c)}',
  '.rd .rd-items.rd-fixed{table-layout:fixed}',
  // a narrow column wraps a long number instead of printing it over the next column
  '.rd .rd-items.rd-fixed .rd-num{white-space:normal}',
  '.rd .rd-free{display:grid;break-inside:avoid}',
  '.rd .rd-fb{min-width:0;min-height:0}',
  '.rd .rd-frame{border:1px solid #8d98a9;border-radius:1mm;padding:1.5mm 2mm}',
  '.rd .rd-fb .rd-logo{height:var(--rd-high)}',
  '.rd .rd-fb .rd-qr{width:var(--rd-side);height:var(--rd-side);max-width:100%}',
  '.rd .rd-fb .rd-line{margin:0}',
  '.rd .rd-up{border-left:1px solid #8d98a9}.rd .rd-up .rd-line{display:none}',
  '.rd tr,.rd .rd-row{break-inside:avoid}',
  '.rd .rd-doc>tbody>tr{break-inside:auto}',
].join('');

/** Values are validated by parseReportDesign and designQr: a hex color, numbers and base64 data URLs only. */
export function designCss(design: ReportDesign, qr: string | null, source: ReportDesignSource): string {
  const images = (design.logo ? `;--rd-logo:url(${design.logo})` : '') + (qr ? `;--rd-qr:url(${qr})` : '');
  const widths = columnWidths(usedColumns(design, source).map(({ column }) => column)) ?? [];
  const rules = widths.map((width, index) => `.rd .rd-fixed th:nth-child(${index + 1}){width:${width}%}`);
  if (design.mode === 'free') {
    const { bands, blocks } = freeStyles(design);
    for (const band of DESIGN_BANDS) {
      rules.push(`.rd .rd-f-${band}{${bands[band]}}`, ...blocks[band].map((style, index) => `.rd .rd-${band}${index}{${style}}`));
    }
  }
  return `${DESIGN_CSS}.rd{--rd-c:${design.color}${images}}${rules.join('')}`;
}
