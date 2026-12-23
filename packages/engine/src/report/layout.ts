import { ValidationError } from '../contracts/index.js';

const PAPER_SIZES = ['A3', 'A4', 'A5', 'Letter', 'Legal'] as const;
const SIDES = ['top', 'right', 'bottom', 'left'] as const;
const MAX_CHROME_HTML = 50_000;

export interface PdfLayout {
  size: (typeof PAPER_SIZES)[number];
  landscape: boolean;
  marginsMm: Record<(typeof SIDES)[number], number>;
  headerHtml?: string;
  footerHtml?: string;
  /** Trusted style rules of a report design; never taken from the stored paper format. */
  css?: string;
}

export function parsePdfLayout(value: unknown): PdfLayout {
  const defaults: PdfLayout = { size: 'A4', landscape: false, marginsMm: { top: 16, right: 16, bottom: 16, left: 16 } };
  if (value === undefined || value === null || value === false) return defaults;
  if (!object(value) || Object.keys(value).some((key) => !['size', 'landscape', 'marginsMm', 'headerHtml', 'footerHtml'].includes(key))) {
    throw new ValidationError('Invalid report paper format');
  }
  const { size = defaults.size, landscape = defaults.landscape, marginsMm, headerHtml, footerHtml } = value;
  if (typeof size !== 'string' || !PAPER_SIZES.some((allowed) => allowed === size) || typeof landscape !== 'boolean') {
    throw new ValidationError('Invalid report paper size or orientation');
  }
  if (marginsMm !== undefined) {
    if (!object(marginsMm) || Object.keys(marginsMm).some((key) => !SIDES.some((side) => side === key))) {
      throw new ValidationError('Invalid report paper margins');
    }
    for (const side of SIDES) {
      if (!Object.hasOwn(marginsMm, side)) continue;
      const margin = marginsMm[side];
      if (typeof margin !== 'number' || !Number.isFinite(margin) || margin < 0 || margin > 40) {
        throw new ValidationError('Report paper margins must be between 0 and 40 mm');
      }
      defaults.marginsMm[side] = margin;
    }
  }
  const layout: PdfLayout = { size: size as PdfLayout['size'], landscape, marginsMm: defaults.marginsMm };
  if (headerHtml !== undefined && headerHtml !== null && headerHtml !== false) {
    if (typeof headerHtml !== 'string' || headerHtml.length > MAX_CHROME_HTML) {
      throw new ValidationError('Invalid report header HTML');
    }
    if (headerHtml.trim().length > 0) layout.headerHtml = headerHtml;
  }
  if (footerHtml !== undefined && footerHtml !== null && footerHtml !== false) {
    if (typeof footerHtml !== 'string' || footerHtml.length > MAX_CHROME_HTML) {
      throw new ValidationError('Invalid report footer HTML');
    }
    if (footerHtml.trim().length > 0) layout.footerHtml = footerHtml;
  }
  return layout;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
