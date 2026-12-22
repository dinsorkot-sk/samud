import type { Cell } from '@samud/engine';
import { utils, write } from 'xlsx';

/**
 * Leading characters that spreadsheet applications (Excel, LibreOffice Calc, Google Sheets)
 * interpret as formulas or DDE commands. Prefixing with a single quote neutralizes execution
 * while preserving the visible text.
 */
const FORMULA_PREFIX = /^[=+\-@\t\r]/;

export function sanitizeSpreadsheetCell(value: Cell): Cell {
  if (typeof value !== 'string') return value;
  if (FORMULA_PREFIX.test(value)) return `'${value}`;
  return value;
}

function sanitizeSheetName(raw: string): string {
  const cleaned = raw.replace(/[[\]:*?/\\]/g, '_').trim();
  return (cleaned || 'Export').slice(0, 31);
}

/**
 * Build a safe XLSX workbook (base64-encoded) from exported headers and rows.
 * All formula-like string cells are neutralized and written strictly as literal values.
 */
export function toXlsxBase64(header: readonly string[], rows: readonly (readonly Cell[])[], sheetName = 'Export'): string {
  const safeHeader = header.map((col) => sanitizeSpreadsheetCell(col));
  const safeRows = rows.map((row) => row.map((cell) => sanitizeSpreadsheetCell(cell)));
  const sheet = utils.aoa_to_sheet([safeHeader, ...safeRows]);

  // Ensure no cell carries a formula expression and formula-escaped strings stay typed as strings
  for (const key of Object.keys(sheet)) {
    if (key.startsWith('!')) continue;
    const cell = sheet[key] as { t?: string; v?: unknown; f?: unknown } | undefined;
    if (!cell) continue;
    if ('f' in cell) delete cell.f;
    if (typeof cell.v === 'string') cell.t = 's';
  }

  const book = utils.book_new();
  utils.book_append_sheet(book, sheet, sanitizeSheetName(sheetName));
  const buffer = write(book, { bookType: 'xlsx', type: 'buffer', compression: true }) as Buffer;
  return buffer.toString('base64');
}
