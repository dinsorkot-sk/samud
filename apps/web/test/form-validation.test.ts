import { describe, expect, it } from 'vitest';
import { fieldFromServerError, isEmptyValue, missingRequired } from '../app/utils/formValidation';

const meta = {
  x_partner_id: { type: 'many2one', string: 'Customer', required: true },
  x_note: { type: 'char', string: 'Note', required: true },
  x_qty: { type: 'float', string: 'Quantity', required: true },
  x_done: { type: 'boolean', string: 'Done', required: true },
  x_total: { type: 'monetary', string: 'Total', required: true, relatedOrComputed: true },
  x_ref: { type: 'char', string: 'Reference' },
};

describe('form validation', () => {
  it('treats 0 and false booleans as values, blanks and unset links as empty', () => {
    expect(isEmptyValue(meta.x_qty, 0)).toBe(false);
    expect(isEmptyValue(meta.x_done, false)).toBe(false);
    expect(isEmptyValue(meta.x_note, '  ')).toBe(true);
    expect(isEmptyValue(meta.x_partner_id, null)).toBe(true);
    expect(isEmptyValue(meta.x_partner_id, 0)).toBe(true);
    expect(isEmptyValue(meta.x_partner_id, [3, 'Acme'])).toBe(false);
  });

  it('lists missing required editable fields in form order', () => {
    const order = ['x_note', 'x_partner_id', 'x_qty', 'x_total', 'x_ref'];
    expect(missingRequired(order, meta, { x_qty: 0 })).toEqual(['x_note', 'x_partner_id']);
    expect(missingRequired(order, meta, {}, (n) => n !== 'x_note')).toEqual(['x_partner_id', 'x_qty']);
  });

  it('finds the field a server error is about', () => {
    expect(fieldFromServerError("Field 'Customer' is required", meta)).toBe('x_partner_id');
    expect(fieldFromServerError("Field 'x_note' is required", meta)).toBe('x_note');
    expect(fieldFromServerError("Value of 'x_sale_order.x_qty' must be positive", meta)).toBe('x_qty');
    expect(fieldFromServerError('Credit limit exceeded', meta)).toBeNull();
  });
});
