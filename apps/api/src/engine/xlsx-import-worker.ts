import { posix } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { crc32, inflateRawSync } from 'node:zlib';
import { DATA_TRANSFER_LIMITS as limits, ValidationError } from '@samud/engine';
import { CFB, SSF, read, utils, type CellObject, type WorkSheet } from 'xlsx';

const MAX_XLSX_BYTES = 5 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 16 * 1024 * 1024;
const MAX_PARTS = 256;
const MAX_WORKSHEET_CELLS = 200_000;
const TYPES_NS = 'http://schemas.openxmlformats.org/package/2006/content-types';
const RELS_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const SHEET_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const OFFICE_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const CONTENT = 'application/vnd.openxmlformats-officedocument.spreadsheetml.';
const WORKBOOK_TYPE = CONTENT + 'sheet.main+xml';
const SHEET_TYPE = CONTENT + 'worksheet+xml';
const invalid = () => new ValidationError('Invalid or unsupported XLSX workbook structure');

interface CalendarCell { xlsxDate: string; calendarDay: string }
type Cell = string | number | boolean | null | CalendarCell;
export interface XlsxMatrix { header: string[]; rows: Cell[][]; sourceRows: number[] }
export type XlsxReply = { result: XlsxMatrix } | { error: string };
type Attributes = ReadonlyMap<string, string>;
type XmlVisitor = (name: string, attributes: Attributes, parents: readonly string[], content: () => string) => void;

function cellPosition(ref: string) {
  if (!/^[A-Z]{1,3}[1-9]\d{0,6}$/.test(ref)) throw invalid();
  const position = utils.decode_cell(ref);
  if (position.r > limits.maxRows || position.c >= limits.maxColumns) {
    throw new ValidationError('XLSX supports up to 10,000 data rows and 200 columns');
  }
  return position;
}

/** Walk well-formed, bounded XML. Reject DTD, CDATA and processing instructions other than the declaration. */
function inspectXml(xml: string, visit: XmlVisitor, parserInput = false): void {
  const tag = /<!--[\s\S]*?-->|<\?xml[\t\r\n ][^?]*\?>|<(\/?)([A-Za-z_][\w.:-]*)((?:\s+[A-Za-z_][\w.:-]*\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/y;
  const attrs = /\s+([A-Za-z_][\w.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  const stack: string[] = [];
  let root = false;
  let end = 0;
  for (let start = xml.indexOf('<'); start !== -1; start = xml.indexOf('<', end)) {
    if (!stack.length && xml.slice(end, start).trim()) throw invalid();
    tag.lastIndex = start;
    const match = tag.exec(xml);
    if (!match) throw invalid();
    end = tag.lastIndex;
    const [, closing, name, attributes, selfClosing] = match;
    if (!name) {
      if (match[0].startsWith('<?')) {
        if (root || start !== 0) throw invalid();
      } else if (parserInput) {
        // SheetJS's XML scanner also recognizes tags embedded in comments.
        throw invalid();
      }
      continue;
    }
    if (closing) {
      if (attributes || selfClosing || stack.pop() !== name) throw invalid();
      continue;
    }
    if (!stack.length) {
      if (root) throw invalid();
      root = true;
    }
    const parsed = new Map<string, string>();
    for (const [, key, double, single] of (attributes ?? '').matchAll(attrs)) {
      if (parsed.has(key)) throw invalid();
      parsed.set(key, double ?? single);
    }
    visit(name, parsed, stack, () => selfClosing ? '' : xml.slice(end, xml.indexOf('<', end)));
    if (!selfClosing) stack.push(name);
    if (stack.length > 64) throw invalid();
  }
  if (!root || stack.length || xml.slice(end).trim()) throw invalid();
}

/** SheetJS normalizes some attribute spellings and prefixes. Critical attributes have one spelling. */
function sheetAttribute(attrs: Attributes, key: string): string | undefined {
  for (const name of attrs.keys()) {
    if (name !== key && name.toLowerCase().split(':').at(-1)?.split('_')[0] === key) throw invalid();
  }
  return attrs.get(key);
}

function partPath(value: string | undefined, base = ''): string {
  if (!value) throw invalid();
  const path = value.startsWith('/') ? value.slice(1) : base + value;
  if (!/^(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.xml$/.test(path)) throw invalid();
  return path;
}

function checkExtraFields(bytes: Buffer, start: number, end: number): void {
  for (let offset = start; offset < end;) {
    if (offset + 4 > end || bytes.readUInt16LE(offset) === 1) throw invalid(); // ZIP64
    offset += 4 + bytes.readUInt16LE(offset + 2);
    if (offset > end) throw invalid();
  }
}

/** Bound actual inflation and verify ZIP lengths and CRCs before invoking the workbook reader. */
function inspectArchive(bytes: Buffer): Map<string, Buffer> {
  const eocd = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
  if (eocd < 0 || eocd + 22 > bytes.length
    || eocd + 22 + bytes.readUInt16LE(eocd + 20) !== bytes.length || bytes.readUInt32LE(eocd + 4) !== 0) throw invalid();
  const parts = bytes.readUInt16LE(eocd + 10);
  if (parts === 0 || parts !== bytes.readUInt16LE(eocd + 8)) throw invalid();
  if (parts > MAX_PARTS) throw new ValidationError('XLSX contains too many archive entries');
  const directory = bytes.readUInt32LE(eocd + 16);
  if (directory + bytes.readUInt32LE(eocd + 12) !== eocd) throw invalid();

  const names = new Set<string>();
  const regions = [];
  let expanded = 0;
  const xmlParts = new Map<string, Buffer>();
  let offset = directory;
  for (let i = 0; i < parts; i++) {
    if (offset + 46 > eocd || bytes.readUInt32LE(offset) !== 0x02014b50) throw invalid();
    const flags = bytes.readUInt16LE(offset + 8);
    const method = bytes.readUInt16LE(offset + 10);
    if ((flags & ~0x080e) !== 0 || (method !== 0 && method !== 8) || bytes.readUInt16LE(offset + 34) !== 0) throw invalid();
    const checksum = bytes.readUInt32LE(offset + 16);
    const compressed = bytes.readUInt32LE(offset + 20);
    const size = bytes.readUInt32LE(offset + 24);
    expanded += size;
    if (expanded > MAX_EXPANDED_BYTES) throw new ValidationError('Expanded XLSX exceeds 16 MiB');

    const nameEnd = offset + 46 + bytes.readUInt16LE(offset + 28);
    const extraEnd = nameEnd + bytes.readUInt16LE(offset + 30);
    const next = extraEnd + bytes.readUInt16LE(offset + 32);
    if (next > eocd) throw invalid();
    checkExtraFields(bytes, nameEnd, extraEnd);
    const nameBytes = bytes.subarray(offset + 46, nameEnd);
    const name = nameBytes.toString('latin1');
    const lowerName = name.toLowerCase();
    if (!/^[\x21-\x7e]+$/.test(name) || /[\\:]|(^|\/)\.{1,2}(\/|$)|^\/|\/\//.test(name)
      || names.has(lowerName) || lowerName === 'mimetype' || lowerName.endsWith('.bin')) throw invalid();
    names.add(lowerName);

    const local = bytes.readUInt32LE(offset + 42);
    if (local + 30 > directory || bytes.readUInt32LE(local) !== 0x04034b50
      || bytes.readUInt16LE(local + 6) !== flags || bytes.readUInt16LE(local + 8) !== method) throw invalid();
    const localNameEnd = local + 30 + bytes.readUInt16LE(local + 26);
    const start = localNameEnd + bytes.readUInt16LE(local + 28);
    const end = start + compressed;
    if (end > directory || !bytes.subarray(local + 30, localNameEnd).equals(nameBytes)) throw invalid();
    checkExtraFields(bytes, localNameEnd, start);
    let regionEnd = end;
    if (flags & 8) {
      // With a data descriptor these values may be zero in the local header.
      if (end + 12 > directory) throw invalid();
      const descriptor = bytes.readUInt32LE(end) === 0x08074b50 ? end + 4 : end;
      regionEnd = descriptor + 12;
      if (regionEnd > directory || bytes.readUInt32LE(descriptor) !== checksum
        || bytes.readUInt32LE(descriptor + 4) !== compressed || bytes.readUInt32LE(descriptor + 8) !== size) throw invalid();
      for (const [fieldOffset, expected] of [[14, checksum], [18, compressed], [22, size]]) {
        const actual = bytes.readUInt32LE(local + fieldOffset);
        if (actual !== 0 && actual !== expected) throw invalid();
      }
    } else if (bytes.readUInt32LE(local + 14) !== checksum || bytes.readUInt32LE(local + 18) !== compressed
      || bytes.readUInt32LE(local + 22) !== size) throw invalid();
    regions.push({ start: local, end: regionEnd });

    const input = bytes.subarray(start, end);
    let content: Buffer;
    try {
      content = method === 0 ? input : inflateRawSync(input, { maxOutputLength: Math.max(1, size) });
    } catch {
      throw invalid();
    }
    if (content.length !== size || crc32(content) !== checksum) throw invalid();
    if (/\.(?:xml|rels)$/i.test(name)) xmlParts.set(name, content);
    offset = next;
  }
  if (offset !== eocd) throw invalid();
  let boundary = 0;
  for (const region of regions.sort((a, b) => a.start - b.start)) {
    if (region.start !== boundary) throw invalid();
    boundary = region.end;
  }
  if (boundary !== directory) throw invalid();
  return xmlParts;
}

interface Relationship { type: string; target?: string; mode?: string }
function relationships(xml: string): Map<string, Relationship> {
  const out = new Map<string, Relationship>();
  inspectXml(xml, (name, attrs, parents) => {
    if (!parents.length) {
      if (name !== 'Relationships' || attrs.get('xmlns') !== RELS_NS) throw invalid();
      return;
    }
    const id = attrs.get('Id');
    const type = attrs.get('Type');
    if (parents.length !== 1 || name !== 'Relationship' || !id || !type || out.has(id)) throw invalid();
    out.set(id, { type, target: attrs.get('Target'), mode: attrs.get('TargetMode') });
  });
  return out;
}

function internalTarget(rel: Relationship | undefined, type: string, base = ''): string {
  if (!rel || rel.type !== OFFICE_REL + '/' + type || (rel.mode !== undefined && rel.mode !== 'Internal')) throw invalid();
  return partPath(rel.target, base);
}

/** Resolve one workbook and sheet from OPC declarations, then pass a canonical package to SheetJS. */
function canonicalWorkbook(parts: Map<string, Buffer>): { bytes: Buffer; date1904: boolean; explicitDates: Map<string, CalendarCell> } {
  const part = (path: string) => {
    const bytes = parts.get(path);
    if (!bytes) throw invalid();
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  };
  const types = new Map<string, string>();
  const defaults = new Set<string>();
  inspectXml(part('[Content_Types].xml'), (name, attrs, parents) => {
    if (!parents.length) {
      if (name !== 'Types' || attrs.get('xmlns') !== TYPES_NS) throw invalid();
      return;
    }
    if (parents.length !== 1 || !attrs.has('ContentType')) throw invalid();
    if (name === 'Default') {
      const ext = attrs.get('Extension')?.toLowerCase();
      if (!ext || defaults.has(ext)) throw invalid();
      defaults.add(ext);
    } else if (name === 'Override') {
      const raw = attrs.get('PartName');
      if (!raw?.startsWith('/')) throw invalid();
      // Only XML parts are retained. Other overrides remain irrelevant to the reader.
      if (!raw.endsWith('.xml')) return;
      const path = partPath(raw);
      if (types.has(path)) throw invalid();
      types.set(path, attrs.get('ContentType')!);
    } else throw invalid();
  });
  const declared = (type: string) => [...types].filter(([, value]) => value === type).map(([name]) => name);
  const documents = [...relationships(part('_rels/.rels')).values()].filter(rel => rel.type === OFFICE_REL + '/officeDocument');
  if (documents.length !== 1 || declared(WORKBOOK_TYPE).length !== 1) throw invalid();
  const workbook = internalTarget(documents[0], 'officeDocument');
  if (types.get(workbook) !== WORKBOOK_TYPE) throw invalid();
  const folder = posix.dirname(workbook);
  const base = folder === '.' ? '' : folder + '/';
  const rels = relationships(part(base + '_rels/' + posix.basename(workbook) + '.rels'));
  let sheetId: string | undefined;
  let date1904 = false;
  let sawProperties = false;
  let relationshipNamespace: string | undefined;
  inspectXml(part(workbook), (name, attrs, parents) => {
    if (!parents.length) {
      if (name !== 'workbook' || attrs.get('xmlns') !== SHEET_NS) throw invalid();
      relationshipNamespace = attrs.get('xmlns:r');
    }
    if (name === 'workbookPr' && parents.length === 1) {
      if (sawProperties) throw invalid();
      sawProperties = true;
      const dateSystem = attrs.get('date1904');
      if (dateSystem !== undefined && !['0', '1', 'false', 'true'].includes(dateSystem)) throw invalid();
      date1904 = dateSystem === '1' || dateSystem === 'true';
    }
    if (name === 'sheet') {
      if (sheetId || parents.join('/') !== 'workbook/sheets' || !(sheetId = attrs.get('r:id'))
        || (attrs.get('xmlns:r') ?? relationshipNamespace) !== OFFICE_REL) {
        throw new ValidationError('XLSX must contain exactly one worksheet');
      }
    }
  });
  if (!sheetId || declared(SHEET_TYPE).length !== 1) throw new ValidationError('XLSX must contain exactly one worksheet');
  const sheetPath = internalTarget(rels.get(sheetId), 'worksheet', base);
  if (types.get(sheetPath) !== SHEET_TYPE) throw invalid();

  const sheet = part(sheetPath);
  const explicitDates = new Map<string, CalendarCell>();
  let sheetData = false;
  let row = 0;
  let col = -1;
  let cells = 0;
  let dateRef: string | undefined;
  inspectXml(sheet, (name, attrs, parents, content) => {
    if (!parents.length && (name !== 'worksheet' || attrs.get('xmlns') !== SHEET_NS)) throw invalid();
    const local = name.split(':').at(-1);
    if (local === 'f') throw new ValidationError('XLSX formulas are not allowed. Replace formulas with values before importing.');
    if (local === 'sheetData') {
      if (name !== local || sheetData || parents.join('/') !== 'worksheet') throw invalid();
      sheetData = true;
    }
    if (local === 'row') {
      const ref = sheetAttribute(attrs, 'r') ?? '';
      const next = Number(ref);
      if (name !== local || parents.join('/') !== 'worksheet/sheetData' || !/^[1-9]\d{0,6}$/.test(ref) || next <= row) throw invalid();
      if (next > limits.maxRows + 1) throw new ValidationError('XLSX supports up to 10,000 data rows and 200 columns');
      row = next;
      col = -1;
    }
    if (local === 'c') {
      if (++cells > MAX_WORKSHEET_CELLS) throw new ValidationError('XLSX contains more than 200,000 worksheet cells');
      const ref = sheetAttribute(attrs, 'r') ?? '';
      const position = cellPosition(ref);
      if (name !== local || parents.join('/') !== 'worksheet/sheetData/row' || position.r !== row - 1 || position.c <= col) throw invalid();
      col = position.c;
      const style = sheetAttribute(attrs, 's');
      if (style !== undefined && !/^\d{1,7}$/.test(style)) throw invalid();
      if (dateRef) throw invalid();
      if (sheetAttribute(attrs, 't') === 'd') dateRef = ref;
    }
    if (dateRef && parents.join('/') === 'worksheet/sheetData/row/c') {
      if (name !== 'v') throw invalid();
      explicitDates.set(dateRef, explicitCalendarDate(content()));
      dateRef = undefined;
    }
    if (local === 'hyperlink') cellPosition(sheetAttribute(attrs, 'ref') ?? '');
  }, true);
  if (!sheetData || dateRef) throw invalid();

  const archive = CFB.utils.cfb_new();
  const add = (path: string, xml: string) => CFB.utils.cfb_add(archive, path, Buffer.from(xml));
  const entries = [['/xl/workbook.xml', WORKBOOK_TYPE], ['/xl/worksheets/sheet1.xml', SHEET_TYPE]];
  add('xl/workbook.xml', `<workbook xmlns="${SHEET_NS}" xmlns:r="${OFFICE_REL}"><workbookPr date1904="${date1904 ? 1 : 0}"/><sheets><sheet name="Import" sheetId="1" r:id="rId1"/></sheets></workbook>`);
  add('xl/_rels/workbook.xml.rels', `<Relationships xmlns="${RELS_NS}"><Relationship Id="rId1" Type="${OFFICE_REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`);
  add('xl/worksheets/sheet1.xml', sheet);
  for (const [kind, root] of [['styles', 'styleSheet'], ['sharedStrings', 'sst']] as const) {
    const type = CONTENT + kind + '+xml';
    const relationships = [...rels.values()].filter(rel => rel.type === OFFICE_REL + '/' + kind);
    const overrides = declared(type);
    if (!relationships.length && !overrides.length) continue;
    if (relationships.length !== 1 || overrides.length !== 1) throw invalid();
    const path = internalTarget(relationships[0], kind, base);
    if (types.get(path) !== type) throw invalid();
    const content = part(path);
    inspectXml(content, (name, attrs, parents) => {
      if (!parents.length && (name !== root || attrs.get('xmlns') !== SHEET_NS)) throw invalid();
    }, true);
    add(`xl/${kind}.xml`, content);
    entries.push([`/xl/${kind}.xml`, type]);
  }
  const overrides = entries.map(([path, type]) => `<Override PartName="${path}" ContentType="${type}"/>`).join('');
  add('[Content_Types].xml', `<Types xmlns="${TYPES_NS}">${overrides}</Types>`);
  return { bytes: CFB.write(archive, { fileType: 'zip', type: 'buffer' }) as Buffer, date1904, explicitDates };
}

const MICROS_PER_DAY = 86_400_000_000;
function explicitCalendarDate(raw: string): CalendarCell {
  const match = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})?)?$/.exec(raw.trim());
  const bad = () => new ValidationError('XLSX contains an invalid calendar date');
  if (!match) throw bad();
  const [, day, clock = '00:00:00', fraction = '', zone = 'Z'] = match;
  const local = new Date(`${day}T00:00:00Z`);
  if (day.startsWith('0000') || !Number.isFinite(local.getTime()) || local.toISOString().slice(0, 10) !== day || clock.startsWith('24:')) throw bad();
  const micro = fraction.padEnd(6, '0');
  const date = new Date(`${day}T${clock}.${micro.slice(0, 3)}${zone}`);
  if (!Number.isFinite(date.getTime())) throw bad();
  const iso = date.toISOString();
  if (!/^\d{4}-/.test(iso)) throw bad();
  return { xlsxDate: iso.slice(0, -1) + micro.slice(3) + 'Z', calendarDay: day };
}

function excelDate(serial: number, date1904: boolean): Cell {
  const day = Math.floor(serial);
  if (day < (date1904 ? 0 : 1) || (!date1904 && day === 60) || day > 2_958_465) {
    throw new ValidationError('XLSX contains an invalid calendar date');
  }
  const micros = Math.round((serial - day) * MICROS_PER_DAY);
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, day < 60 ? 31 : 30);
  const date = new Date(epoch + day * 86_400_000 + Math.floor(micros / 1_000));
  const iso = date.toISOString();
  if (!/^\d{4}-/.test(iso)) throw new ValidationError('XLSX contains an invalid calendar date');
  return { xlsxDate: iso.slice(0, -1) + String(micros % 1_000).padStart(3, '0') + 'Z', calendarDay: iso.slice(0, 10) };
}

function valueOf(cell: CellObject, explicitDate: CalendarCell | undefined, date1904: boolean): Cell {
  if (cell.f !== undefined || cell.F !== undefined) throw new ValidationError('XLSX formulas are not allowed');
  if (cell.t === 'z') return null;
  if (cell.t === 'e') throw new ValidationError('XLSX contains a cell error. Correct it before importing.');
  if (explicitDate !== undefined) return explicitDate;
  const value = cell.v;
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (typeof cell.z === 'string' && SSF.is_date(cell.z)) {
      const format = cell.z.replace(/"[^"]*"|\\.|_.|\*.|\[(?!(?:h+|m+|s+)\])[^\]]*\]/gi, '');
      if (/\[(?:h+|m+|s+)\]/i.test(format) || (!/[yd]|m{3,}/i.test(format) && /[hs]|am\/pm/i.test(format))) {
        throw new ValidationError('XLSX time-only and elapsed-time cells need a calendar date');
      }
      return excelDate(value, date1904);
    }
    return value;
  }
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  throw invalid();
}

function toMatrix(sheet: WorkSheet, explicitDates: Map<string, CalendarCell>, date1904: boolean): XlsxMatrix {
  const values = new Map<number, Cell[]>();
  let size = 0;
  for (const [ref, cell] of Object.entries(sheet)) {
    if (ref.startsWith('!')) continue;
    const value = valueOf(cell as CellObject, explicitDates.get(ref), date1904);
    if (value === null || value === '') continue;
    const { r, c } = cellPosition(ref);
    const row = values.get(r) ?? [];
    const chars = typeof value === 'string' ? value.length : 8;
    size += chars + 8 * Math.max(0, c - row.length);
    if (chars > limits.maxCellChars || size > limits.maxImportChars) throw new ValidationError('The import is too large');
    while (row.length <= c) row.push(null);
    row[c] = value;
    values.set(r, row);
  }
  const header = values.get(0);
  if (!header || !header.every((value): value is string => typeof value === 'string' && value.trim().length > 0)) {
    throw new ValidationError('The first XLSX row must contain text column headers starting at A1');
  }
  values.delete(0);
  const data = [...values.entries()].sort(([a], [b]) => a - b);
  return { header, rows: data.map(([, row]) => row), sourceRows: data.map(([index]) => index + 1) };
}

function parse(base64: string): XlsxMatrix {
  const bytes = Buffer.from(base64, 'base64');
  if (!bytes.length || bytes.toString('base64') !== base64) throw new ValidationError('XLSX must be standard base64');
  if (bytes.length > MAX_XLSX_BYTES) throw new ValidationError('XLSX exceeds 5 MiB');
  const workbook = canonicalWorkbook(inspectArchive(bytes));
  const book = read(workbook.bytes, {
    type: 'buffer', sheets: 0, dense: false, cellDates: false, cellNF: true, cellFormula: true, cellText: false, WTF: true,
  });
  if (book.SheetNames.length !== 1 || book.SheetNames[0] !== 'Import' || !Object.hasOwn(book.Sheets, 'Import')) throw invalid();
  return toMatrix(book.Sheets.Import, workbook.explicitDates, workbook.date1904);
}

if (parentPort) {
  let reply: XlsxReply;
  try {
    reply = { result: parse(workerData as string) };
  } catch (error) {
    reply = { error: error instanceof ValidationError ? error.message : invalid().message };
  }
  parentPort.postMessage(reply);
}
