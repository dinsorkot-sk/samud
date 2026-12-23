import { describe, expect, it } from 'vitest';
import {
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
});
