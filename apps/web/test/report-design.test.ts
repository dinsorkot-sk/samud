import { describe, expect, it } from 'vitest';
import * as engine from '../../../packages/engine/src/report/design';
import {
  columnWidths, DESIGN_WIDTH_MM, fitBox, freeStyles, growBox, setColumnWidth, MAX_BAND_MM, overlapping, resizeColumn, setBox, setPaper, toFree, toRows, type Measured,
  findBlock, fromEditor, moveBlock, nextId, pieceHtml, placeBlock, placeColumn, removeBlock, shiftBlock, toEditor, type EditorDesign, type ReportDesign,
} from '../app/utils/report-design';

const base: ReportDesign = {
  version: 1, size: 'A4', style: 'plain', color: '#1d5fd1', logo: null, page: 'C',
  bands: { ph: [[{ key: 'a', align: 'L' }, { key: 'b', align: 'R' }]], head: [[{ key: 'c', align: 'L' }]], sum: [[{ key: 'd', align: 'L' }], [{ key: 'gone', align: 'L' }]] },
  columns: [{ key: 'x', label: 'X' }, { key: 'y', label: 'Y' }, { key: 'gone', label: '' }],
};
const editor = () => toEditor(base, ['a', 'b', 'c', 'd', 'n'], ['x', 'y', 'z']);
const shape = (design: EditorDesign) => Object.values(design.bands).map((rows) => rows.map((row) => row.map((block) => block.key).join('+')).join('/')).join('|');
const id = (design: EditorDesign, key: string) => Object.values(design.bands).flat(2).find((block) => block.key === key)!.id;

describe('report designer layout', () => {
  it('drops unknown pieces and round-trips the rest', () => {
    expect(shape(editor())).toBe('a+b|c|d');
    expect(editor().columns).toHaveLength(2);
    expect(fromEditor(editor()).bands.ph).toEqual(base.bands.ph);
  });

  it('adds and moves pieces beside others or to a row of their own', () => {
    const design = editor();
    expect(placeBlock(design, { id: nextId(design), key: 'n', align: 'L' }, { band: 'ph', row: 0, at: 1 })).toBe(true);
    expect(shape(design)).toBe('a+n+b|c|d');
    expect(placeBlock(design, findBlock(design, id(design, 'd'))!.block, { band: 'ph', row: 0, at: 0 })).toBe(false);
    expect(shape(design)).toBe('a+n+b|c|d');
    expect(placeBlock(design, findBlock(design, id(design, 'a'))!.block, { band: 'ph', row: 0, at: 3 })).toBe(true);
    expect(shape(design)).toBe('n+b+a|c|d');
    placeBlock(design, findBlock(design, id(design, 'c'))!.block, { band: 'sum', row: 1, at: null });
    expect(shape(design)).toBe('n+b+a||d/c');
  });

  it('moves with buttons and keys across the parts of the page', () => {
    const design = editor();
    moveBlock(design, id(design, 'b'), -1);
    expect(shape(design)).toBe('b/a|c|d');
    moveBlock(design, id(design, 'b'), 1);
    expect(shape(design)).toBe('a/b|c|d');
    moveBlock(design, id(design, 'b'), 1);
    expect(shape(design)).toBe('a|b/c|d');
    expect(moveBlock(design, id(design, 'a'), -1)).toBe(false);
    expect(moveBlock(design, id(design, 'd'), 1)).toBe(false);
    const other = editor();
    expect(shiftBlock(other, id(other, 'a'), 1)).toBe(true);
    expect(shiftBlock(other, id(other, 'a'), 1)).toBe(false);
    expect(shape(other)).toBe('b+a|c|d');
    removeBlock(other, id(other, 'c'));
    expect(shape(other)).toBe('b+a||d');
  });

  it('orders columns and escapes text', () => {
    const design = editor();
    placeColumn(design, { key: 'z', label: 'Z' }, 'x');
    placeColumn(design, design.columns[1]!, null);
    expect(design.columns.map((column) => column.key).join('')).toBe('zyx');
    expect(pieceHtml({ html: '<b>[[text]]</b>', text: 'std' })).toBe('<b>std</b>');
    expect(pieceHtml({ html: '<b>[[text]]</b>', text: 'std' }, '<i>\n$&')).toBe('<b>&lt;i&gt;<br>$&amp;</b>');
  });

  const measured = (design: EditorDesign): Measured => ({
    boxes: new Map([
      [id(design, 'a'), { x: 0, y: 0, w: 91, h: 10.04 }], [id(design, 'b'), { x: 91.02, y: 0, w: 91.03, h: 20 }],
      [id(design, 'c'), { x: 0, y: 1, w: 182, h: 6 }], [id(design, 'd'), { x: 0, y: 1, w: 182, h: 9 }],
    ]),
    heights: { ph: 22, head: 8, sum: 11 }, columns: new Map([['x', 70], ['y', 30]]),
  });

  it('turns rows into places and back, and draws them like the PDF', () => {
    const design = editor();
    toFree(design, measured(design));
    expect(shape(design)).toBe('a/b|c|d');
    expect(findBlock(design, id(design, 'b'))!.block.box).toEqual({ x: 91, y: 0, w: 91, h: 20 });
    expect(design.columns.map((column) => column.width)).toEqual([70, 30]);
    const saved = fromEditor(design);
    expect(engine.parseReportDesign(saved)).toEqual(saved);
    expect(freeStyles(design)).toEqual(engine.freeStyles(saved));
    expect(columnWidths([{ width: 3 }, {}, { width: 9 }])).toEqual(engine.columnWidths([{ width: 3 }, {}, { width: 9 }]));
    expect([DESIGN_WIDTH_MM, MAX_BAND_MM]).toEqual([engine.DESIGN_WIDTH_MM, engine.MAX_BAND_MM]);
    toRows(design);
    expect(shape(design)).toBe('a+b|c|d');
    expect(fromEditor(design)).toEqual(fromEditor(editor()));
  });

  it('keeps places on the paper, grows the part and reports overlaps', () => {
    const design = editor();
    toFree(design, measured(design));
    const c = id(design, 'c');
    expect(setBox(design, c, 'sum', { x: 170, y: 40, w: 60, h: 1 })).toBe(true);
    expect(shape(design)).toBe('a/b||d/c');
    expect(findBlock(design, c)!.block.box).toEqual({ x: 122, y: 40, w: 60, h: 4 });
    expect(design.heights!.sum).toBe(44);
    expect(overlapping(design, c)).toEqual([]);
    setBox(design, c, 'sum', { x: 10, y: 5, w: 60, h: 8 });
    expect(overlapping(design, c).map((block) => block.key)).toEqual(['d']);
    expect(setPaper(design, 'A5')).toBe(true);
    expect(findBlock(design, id(design, 'b'))!.block.box).toEqual({ x: 64, y: 0, w: 64, h: 20 });
    expect(engine.parseReportDesign(fromEditor(design)).size).toBe('A5');
    setPaper(design, 'A4');
    setBox(design, c, 'sum', { x: 0, y: 200, w: 60, h: 8 });
    expect(setPaper(design, 'A5')).toBe(false);
    expect(design.size).toBe('A4');
  });

  it('keeps touching pieces touching, so a longer text pushes the next one down', () => {
    const b = fitBox({ x: 0, y: 16.66, w: 50, h: 16.68 }, 'A4');
    const c = fitBox({ x: 0, y: 33.34, w: 50, h: 6 }, 'A4');
    expect(b.y + b.h).toBeCloseTo(c.y, 5);
    const key = (name: string, box: object, more = {}) => [{ key: name, align: 'L' as const, box: box as typeof b, ...more }];
    const design: ReportDesign = {
      ...base, mode: 'free', heights: { ph: 60, head: 0, sum: 0 }, columns: [{ key: 'x', label: 'X' }],
      bands: { ph: [
        // the second one starts 0.4 mm inside the first one
        key('a', { x: 0, y: 0, w: 50, h: 10 }, { scale: 150, bold: true, frame: true }), key('b', { x: 0, y: 9.6, w: 50, h: 6 }),
        key('qr', { x: 60, y: 0, w: 30, h: 40 }), key('logo', { x: 100, y: 2, w: 50, h: 17.5 }),
      ], head: [], sum: [] },
    };
    const saved = engine.parseReportDesign(design);
    const styles = freeStyles(saved);
    expect(styles).toEqual(engine.freeStyles(saved));
    expect(styles.blocks.ph[0]).toContain('grid-row:1/3;font-size:150%;font-weight:700');
    expect(styles.blocks.ph[1]).toContain('grid-row:3/4');
    expect(styles.blocks.ph[2]).toContain('--rd-side:30mm');
    expect(styles.blocks.ph[3]).toContain('--rd-high:17.5mm');
    // also when a piece beside them ends just above
    const three = engine.parseReportDesign({ ...design, bands: { ...design.bands, ph: [
      key('c', { x: 60, y: 0, w: 50, h: 10 }), key('a', { x: 0, y: 0, w: 50, h: 10.6 }), key('b', { x: 0, y: 10.5, w: 50, h: 1 }),
    ] } });
    expect(freeStyles(three)).toEqual(engine.freeStyles(three));
    expect(freeStyles(three).blocks.ph.map((style) => /grid-row:(\S+)/.exec(style)![1])).toEqual(['1/2', '1/3', '3/4']);
  });

  it('stops a growing piece at the paper edge and keeps column shares valid', () => {
    expect(fitBox(growBox({ x: 150, y: 250, w: 32, h: 10 }, 40, 30, 'A4'), 'A4')).toEqual({ x: 150, y: 250, w: 32, h: 10 });
    const design = editor();
    design.columns = Array.from({ length: 12 }, (_, i) => ({ key: `c${i}`, label: '', ...(i < 2 ? { width: i ? 5 : 95 } : {}) }));
    resizeColumn(design, 'c4', 10);
    expect(Math.min(...design.columns.map((column) => column.width!))).toBeGreaterThanOrEqual(1);
    design.columns = [{ key: 'x', label: '', width: 60 }, { key: 'y', label: '', width: 40 }];
    setColumnWidth(design, 'y', 30);
    expect(design.columns.map((column) => column.width)).toEqual([70, 30]);
    setColumnWidth(design, 'x', 55);
    expect(design.columns.map((column) => column.width)).toEqual([55, 45]);
  });

  it('moves the edge between two columns without touching the others', () => {
    const design = editor();
    placeColumn(design, { key: 'z', label: 'Z' }, null);
    design.columns.forEach((column, index) => { column.width = [50, 30, 20][index]!; });
    resizeColumn(design, 'x', 60);
    expect(design.columns.map((column) => column.width)).toEqual([60, 20, 20]);
    resizeColumn(design, 'x', 200);
    expect(design.columns.map((column) => column.width)).toEqual([75, 5, 20]);
    resizeColumn(design, 'z', 50);
    expect(design.columns.map((column) => column.width)).toEqual([75, 5, 20]);
  });
});
