/** Layout state of the drag-and-drop report designer. The saved shape is checked by the engine (report/design.ts). */
export type DesignAlign = 'L' | 'C' | 'R';
export type DesignBand = 'ph' | 'head' | 'sum';
export interface DesignBlock { key: string; align: DesignAlign; hide?: boolean; text?: string }
export interface DesignColumn { key: string; label: string }
export interface ReportDesign {
  version: 1;
  size: 'A4' | 'A5';
  style: 'plain' | 'grid';
  color: string;
  logo: string | null;
  page: 'off' | DesignAlign;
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
export const MAX_BAND_ROWS = 20;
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
  })))])) as ReportDesign['bands'];
  return {
    version: 1, size: design.size, style: design.style, color: design.color, logo: design.logo, page: design.page,
    bands, columns: design.columns.map(({ key, label }) => ({ key, label })),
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
