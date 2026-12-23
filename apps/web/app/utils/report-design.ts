/** Layout state of the drag-and-drop report designer. The saved shape is checked by the engine (report/design.ts). */
export type DesignAlign = 'L' | 'C' | 'R';
export type DesignBand = 'ph' | 'head' | 'sum';
/** Millimetres from the top left corner of the band. */
export interface DesignBox { x: number; y: number; w: number; h: number }
export interface DesignBlock {
  key: string; align: DesignAlign; hide?: boolean; text?: string;
  /** free mode only */
  box?: DesignBox; scale?: number; bold?: boolean; frame?: boolean;
}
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
  heights?: Record<DesignBand, number>;
  bands: Record<DesignBand, DesignBlock[][]>;
  columns: DesignColumn[];
}
/** `id` only lives in the editor */
export interface EditorBlock extends DesignBlock { id: number }
export interface EditorDesign extends Omit<ReportDesign, 'bands'> { bands: Record<DesignBand, EditorBlock[][]> }

/** Where a dragged piece lands: a row of its own at `row`, or inside row `row` at position `at`. */
export interface DropTarget { band: DesignBand; row: number; at: number | null }

export const DESIGN_BANDS: DesignBand[] = ['ph', 'head', 'sum'];
export const MAX_ROW_BLOCKS = 3;
export const MAX_BAND_ROWS = 60;
export const DESIGN_WIDTH_MM = { A4: 182, A5: 128 } as const;
export const MAX_BAND_MM = { A4: 260, A5: 180 } as const;
/** Chrome repeats the page header only when it is at most a quarter of the space between the margins. */
export const MAX_REPEAT_MM = { A4: 66, A5: 46 } as const;
const TEXT_MARK = '[[text]]';

/** Unknown pieces and columns (removed by an upgrade) are left out, the server skips them too. */
export function toEditor(design: ReportDesign, pieces: string[], columns: string[]): EditorDesign {
  let id = 0;
  const bands = Object.fromEntries(DESIGN_BANDS.map((band) => [band, design.bands[band]
    .map((row) => row.filter((block) => pieces.includes(block.key)).map((block) => ({ ...block, id: ++id })))
    .filter((row) => row.length > 0)])) as EditorDesign['bands'];
  return { ...design, bands, columns: design.columns.filter((column) => columns.includes(column.key)).map((column) => ({ ...column })) };
}

export function fromEditor(design: EditorDesign): ReportDesign {
  const bands = Object.fromEntries(DESIGN_BANDS.map((band) => [band, design.bands[band].map((row) => row.map((block): DesignBlock => ({
    key: block.key, align: block.align, ...(block.hide ? { hide: true } : {}), ...(block.text?.trim() ? { text: block.text } : {}),
    ...(design.mode === 'free' ? {
      box: { x: block.box!.x, y: block.box!.y, w: block.box!.w, h: block.box!.h }, ...(block.scale && block.scale !== 100 ? { scale: block.scale } : {}), ...(block.bold ? { bold: true } : {}), ...(block.frame ? { frame: true } : {}),
    } : {}),
  })))])) as ReportDesign['bands'];
  return {
    version: 1, size: design.size, style: design.style, color: design.color, logo: design.logo, page: design.page,
    ...(design.mode === 'free' ? { mode: 'free' as const, heights: { ph: design.heights!.ph, head: design.heights!.head, sum: design.heights!.sum } } : {}),
    bands, columns: design.columns.map(({ key, label, width }) => ({ key, label, ...(width ? { width } : {}) })),
  };
}

export function findBlock(design: EditorDesign, id: number): { band: DesignBand; row: number; at: number; block: EditorBlock } | null {
  for (const band of DESIGN_BANDS) {
    for (const [row, blocks] of design.bands[band].entries()) {
      const at = blocks.findIndex((block) => block.id === id);
      if (at >= 0) return { band, row, at, block: blocks[at]! };
    }
  }
  return null;
}

export function nextId(design: EditorDesign): number {
  return 1 + Math.max(0, ...DESIGN_BANDS.flatMap((band) => design.bands[band].flat().map((block) => block.id)));
}

/** Put a new or existing block at a target; returns false when there is no room. */
export function placeBlock(design: EditorDesign, block: EditorBlock, target: DropTarget): boolean {
  const from = findBlock(design, block.id);
  const rows = design.bands[target.band];
  const row = target.at === null ? null : rows[target.row];
  if (target.at !== null && !row) return false;
  if (row && !row.some((item) => item.id === block.id) && row.length >= MAX_ROW_BLOCKS) return false;
  const leavesRow = from !== null && from.band === target.band && design.bands[from.band][from.row]!.length === 1;
  if (!row && rows.length >= MAX_BAND_ROWS && !leavesRow) return false;
  // mark the old place first, so the positions of the target stay valid
  const old = from ? design.bands[from.band][from.row]! : null;
  const hole: EditorBlock = { id: -1, key: '', align: 'L' };
  if (old && from) old[from.at] = hole;
  if (row) row.splice(target.at!, 0, block);
  else rows.splice(target.row, 0, [block]);
  if (old) old.splice(old.indexOf(hole), 1);
  for (const band of DESIGN_BANDS) design.bands[band] = design.bands[band].filter((items) => items.length > 0);
  return true;
}

/** Up or down: out of a shared row, past the next row, or into the neighbouring part of the page. */
export function moveBlock(design: EditorDesign, id: number, step: -1 | 1): boolean {
  const from = findBlock(design, id);
  if (!from) return false;
  const rows = design.bands[from.band];
  if (rows[from.row]!.length > 1) return placeBlock(design, from.block, { band: from.band, row: step < 0 ? from.row : from.row + 1, at: null });
  const next = from.row + step;
  if (next >= 0 && next < rows.length) return placeBlock(design, from.block, { band: from.band, row: step < 0 ? next : next + 1, at: null });
  const band = DESIGN_BANDS[DESIGN_BANDS.indexOf(from.band) + step];
  return band ? placeBlock(design, from.block, { band, row: step < 0 ? design.bands[band].length : 0, at: null }) : false;
}

export function shiftBlock(design: EditorDesign, id: number, step: -1 | 1): boolean {
  const from = findBlock(design, id);
  const row = from && design.bands[from.band][from.row]!;
  const to = from ? from.at + step : -1;
  if (!row || to < 0 || to >= row.length) return false;
  row.splice(to, 0, ...row.splice(from.at, 1));
  return true;
}

export function removeBlock(design: EditorDesign, id: number): void {
  for (const band of DESIGN_BANDS) {
    design.bands[band] = design.bands[band].map((row) => row.filter((block) => block.id !== id)).filter((row) => row.length > 0);
  }
}

/** Insert a column before `before` (null: at the end); an existing one moves. */
export function placeColumn(design: EditorDesign, column: DesignColumn, before: string | null): void {
  if (column.key === before) return;
  const rest = design.columns.filter((item) => item.key !== column.key);
  const at = before === null ? rest.length : rest.findIndex((item) => item.key === before);
  rest.splice(at < 0 ? rest.length : at, 0, column);
  design.columns = rest;
}

export function escapeText(value: string): string {
  return value.trim().replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/\r?\n/g, '<br>');
}

/** Html of a piece with the user's own text, or else its standard text; both are escaped already or here. */
export function pieceHtml(piece: { html: string; text: string }, own?: string): string {
  return piece.html.replace(TEXT_MARK, () => (own?.trim() ? escapeText(own) : piece.text));
}

// --- detailed (free) mode ------------------------------------------------------------------------
const mm = (value: number) => Math.round(value * 10) / 10;

/**
 * Style rules of a free layout: the grid of each band and the place of each piece.
 * Keep equal to freeStyles() in packages/engine/src/report/design.ts, which the PDF uses; a unit test compares them.
 */
export function freeStyles(design: Pick<ReportDesign, 'size' | 'heights' | 'bands'>): { bands: Record<DesignBand, string>; blocks: Record<DesignBand, string[]> } {
  const bands = {} as Record<DesignBand, string>;
  const blocks = {} as Record<DesignBand, string[]>;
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

/** Keep a box on the paper and at least `min` big. */
export function fitBox(box: DesignBox, size: ReportDesign['size'], min = 4): DesignBox {
  const width = DESIGN_WIDTH_MM[size];
  const height = MAX_BAND_MM[size];
  // round the edges, not the sizes, so pieces that touch keep touching
  const edge = (from: number, length: number, end: number) => {
    const to = mm(from + length);
    return mm((to - end > 0 && to - end < 0.15 ? end : to) - mm(from));
  };
  const w = Math.min(width, Math.max(min, edge(box.x, box.w, width)));
  const h = Math.min(height, Math.max(min, edge(box.y, box.h, height)));
  return { x: mm(Math.min(width - w, Math.max(0, box.x))), y: mm(Math.min(height - h, Math.max(0, box.y))), w, h };
}

/** A new size for a box that stays where it is: it stops at the edge of the paper. */
export function growBox(box: DesignBox, w: number, h: number, size: ReportDesign['size']): DesignBox {
  return { ...box, w: Math.min(DESIGN_WIDTH_MM[size] - box.x, w), h: Math.min(MAX_BAND_MM[size] - box.y, h) };
}

export function minSize(key: string): number {
  return key === 'line' ? 1 : key === 'qr' ? 20 : 4;
}

/** Give a piece a place in a band; the band grows with it. */
export function setBox(design: EditorDesign, id: number, band: DesignBand, box: DesignBox): boolean {
  const found = findBlock(design, id);
  if (!found) return false;
  if (found.band !== band && !placeBlock(design, found.block, { band, row: design.bands[band].length, at: null })) return false;
  const block = findBlock(design, id)!.block;
  block.box = fitBox(box, design.size, minSize(block.key));
  design.heights![band] = Math.max(design.heights![band], mm(block.box.y + block.box.h));
  return true;
}

/** Lowest edge of the pieces: a band cannot be made lower than this. */
export function contentHeight(design: EditorDesign, band: DesignBand): number {
  return mm(Math.max(0, ...design.bands[band].flat().map(({ box }) => (box ? box.y + box.h : 0))));
}

/** A free place for a new piece: below everything in the band. */
export function newBox(design: EditorDesign, band: DesignBand, key: string): DesignBox {
  const size = key === 'line' ? { w: DESIGN_WIDTH_MM[design.size], h: 2 } : key === 'qr' ? { w: 38, h: 44 } : key === 'logo' ? { w: 50, h: 18 } : { w: 60, h: 12 };
  const y = contentHeight(design, band);
  return fitBox({ x: 0, y: y ? y + 2 : 0, ...size }, design.size, minSize(key));
}

export interface Measured { boxes: Map<number, DesignBox>; heights: Record<DesignBand, number>; columns: Map<string, number> }

/** From rows to free places, with the places measured on the canvas, so the page looks the same. */
export function toFree(design: EditorDesign, measured: Measured): void {
  const { size } = design;
  design.mode = 'free';
  design.heights = { ...measured.heights };
  for (const band of DESIGN_BANDS) {
    design.bands[band] = design.bands[band].flat().map((block) => [{
      ...block, box: fitBox(measured.boxes.get(block.id) ?? { x: 0, y: 0, w: 60, h: 12 }, size, minSize(block.key)),
    }]);
    design.heights[band] = Math.min(MAX_BAND_MM[size], Math.max(mm(design.heights[band]), contentHeight(design, band)));
  }
  for (const column of design.columns) {
    const width = measured.columns.get(column.key);
    if (width) column.width = Math.max(1, mm(width));
  }
}

/** From free places back to rows: pieces side by side share a row, sizes and letter settings are dropped. */
export function toRows(design: EditorDesign): void {
  for (const band of DESIGN_BANDS) {
    const rows: { top: number; bottom: number; blocks: EditorBlock[] }[] = [];
    for (const block of design.bands[band].flat().sort((a, b) => a.box!.y - b.box!.y || a.box!.x - b.box!.x)) {
      const box = block.box!;
      const row = rows.at(-1);
      // beside: half of the lower one is next to the other, and it covers none of the pieces there
      const beside = row && row.blocks.length < MAX_ROW_BLOCKS && Math.min(row.bottom, box.y + box.h) - box.y > Math.min(box.h, row.bottom - row.top) / 2 &&
        row.blocks.every(({ box: other }) => box.x >= other!.x + other!.w - 0.5 || other!.x >= box.x + box.w - 0.5);
      if (beside) {
        row.blocks.push(block);
        row.bottom = Math.max(row.bottom, box.y + box.h);
      } else rows.push({ top: box.y, bottom: box.y + box.h, blocks: [block] });
    }
    design.bands[band] = rows.map((row) => row.blocks.sort((a, b) => a.box!.x - b.box!.x).map(({ id, key, align, hide, text }) => ({
      id, key, align, ...(hide ? { hide } : {}), ...(text ? { text } : {}),
    })));
  }
  delete design.mode;
  delete design.heights;
  for (const column of design.columns) delete column.width;
}

/** Another paper size: widths follow the paper, heights stay. */
export function setPaper(design: EditorDesign, size: ReportDesign['size']): boolean {
  if (design.mode === 'free' && size !== design.size) {
    if (DESIGN_BANDS.some((band) => contentHeight(design, band) > MAX_BAND_MM[size])) return false;
    const ratio = DESIGN_WIDTH_MM[size] / DESIGN_WIDTH_MM[design.size];
    for (const band of DESIGN_BANDS) {
      for (const block of design.bands[band].flat()) {
        const { x, y, w, h } = block.box!;
        block.box = fitBox({ x: x * ratio, y, w: w * ratio, h }, size, minSize(block.key));
      }
      design.heights![band] = Math.max(Math.min(design.heights![band], MAX_BAND_MM[size]), contentHeight(design, band));
    }
  }
  design.size = size;
  return true;
}

/** Move the edge between two columns; `share` is in percent of the table. */
export function resizeColumn(design: EditorDesign, key: string, share: number): void {
  const at = design.columns.findIndex((column) => column.key === key);
  const widths = columnWidths(design.columns) ?? design.columns.map(() => 100 / design.columns.length);
  if (at < 0 || at + 1 >= design.columns.length) return;
  const both = widths[at]! + widths[at + 1]!;
  const least = Math.min(5, both / 2);
  const next = mm(Math.min(both - least, Math.max(least, share)));
  widths[at] = next;
  widths[at + 1] = both - next;
  // the engine takes no share below 1
  design.columns.forEach((column, index) => { column.width = Math.max(1, mm(widths[index]!)); });
}

/** Set the share of one column; the one after it (or before the last one) gives or takes the difference. */
export function setColumnWidth(design: EditorDesign, key: string, share: number): void {
  const at = design.columns.findIndex((column) => column.key === key);
  if (at < 0 || design.columns.length < 2) return;
  if (at < design.columns.length - 1) return resizeColumn(design, key, share);
  const widths = columnWidths(design.columns) ?? design.columns.map(() => 100 / design.columns.length);
  resizeColumn(design, design.columns[at - 1]!.key, widths[at - 1]! + widths[at]! - share);
}

/** Pieces printed over this one. */
export function overlapping(design: EditorDesign, id: number): EditorBlock[] {
  const found = findBlock(design, id);
  const a = found?.block.box;
  if (!a) return [];
  return design.bands[found.band].flat().filter(({ id: other, box: b }) => other !== id && b &&
    a.x + a.w - b.x > 0.5 && b.x + b.w - a.x > 0.5 && a.y + a.h - b.y > 0.5 && b.y + b.h - a.y > 0.5);
}
