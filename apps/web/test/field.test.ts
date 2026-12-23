import { describe, expect, it } from 'vitest';
import { clockTime, formatDistance, navigationUrl, parseLatLng, sortForBoard, type FieldJob } from '../app/utils/field';

const job = (id: number, state: FieldJob['state'], problems: FieldJob['problems'] = []): FieldJob =>
  ({ id, state, problems, sequence: id, title: `Shop ${id}` } as unknown as FieldJob);

describe('field tracking helpers', () => {
  it('puts problems first, then the jobs still open, then the finished ones', () => {
    const order = sortForBoard([job(1, 'done'), job(2, 'waiting'), job(3, 'on_way'), job(4, 'failed', ['failed'])]).map((item) => item.id);
    expect(order[0]).toBe(4);
    expect(order.at(-1)).toBe(1);
  });

  it('reads coordinates typed by hand and refuses other text', () => {
    expect(parseLatLng('13.7563, 100.5018')).toEqual({ lat: 13.7563, lng: 100.5018 });
    expect(parseLatLng('100.5018, 13.7563')).toBeNull();
    expect(parseLatLng('')).toBeNull();
    expect(parseLatLng('Bangkok')).toBeNull();
  });

  it('never opens a link that is not a web address', () => {
    const base = { destination: null, address: null };
    expect(navigationUrl({ ...base, locationUrl: 'javascript:alert(1)' } as unknown as FieldJob)).toBeNull();
    expect(navigationUrl({ ...base, destination: { lat: 13.7, lng: 100.5 } } as unknown as FieldJob)).toMatch(/^https:\/\/www\.google\.com\/maps/);
  });

  it('writes distance and time for people', () => {
    expect(formatDistance(80, 'en')).toMatch(/^80\s/);
    expect(formatDistance(2500, 'th')).toBe('2.5 กม.');
    expect(clockTime(null, 'th')).toBeFalsy();
  });
});
