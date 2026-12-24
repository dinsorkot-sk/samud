import { describe, expect, it } from 'vitest';
import { busNotice } from '../app/utils/busNotice';

describe('busNotice', () => {
  it('names a new to-do and a new message', () => {
    expect(busNotice({ event: 'mail.activity.scheduled', data: { activity_id: 1, model: 'x_order', res_id: 2 } })).toEqual({ kind: 'todo' });
    expect(busNotice({ event: 'mail.message.posted', data: { message_id: 1 } })).toEqual({ kind: 'message' });
  });
  it('shows written text and never a system code', () => {
    expect(busNotice({ event: 'custom', data: { title: ' Hello ', message: 'World' } })).toEqual({ kind: 'text', title: 'Hello', description: 'World' });
    expect(busNotice({ event: 'custom', data: { title: 'Hello' } })).toEqual({ kind: 'text', title: 'Hello' });
    for (const event of ['record.changed', 'record.reset', 'mail.activity.done']) expect(busNotice({ event, data: { model: 'x_order' } })).toBeNull();
    expect(busNotice({ event: 'custom', data: 'raw' })).toBeNull();
  });
});
