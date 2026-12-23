import { describe, expect, it } from 'vitest';
import { buttonProbeChunk, isButtonOffered, nextStepButton, type ButtonInfo } from '../app/composables/useRecordButtons';
import { overviewDomain, overviewLink, readCardLines, readCardOrder, readLinkedDomain, readOverviewCards, safeWebUrl, telHref } from '../app/utils/viewCards';

describe('cards from a stored kanban view', () => {
  it('reads fields, widgets, labels and child columns in order, once each', () => {
    const arch = { tag: 'kanban', attrs: { order: 'x_seq, id' }, children: [
      { tag: 'field', attrs: { name: 'x_a', widget: 'title' } },
      { tag: 'group', children: [{ tag: 'field', attrs: { name: 'x_lines', columns: ['x_p', 'bad name', 3] } }, { tag: 'field', attrs: { name: 'x_a' } }] },
      { tag: 'field', attrs: { name: 'x_b', widget: 'script', string: 'Shown' } },
    ] };
    expect(readCardLines(arch)).toEqual([{ name: 'x_a', widget: 'title' }, { name: 'x_lines', columns: ['x_p'] }, { name: 'x_b', label: 'Shown' }]);
    expect(readCardOrder(arch)).toBe('x_seq, id');
    expect(readCardLines(null)).toEqual([]);
  });

  it('links only web addresses and phone numbers', () => {
    expect(safeWebUrl(' https://maps.example/x ')).toBe('https://maps.example/x');
    expect(safeWebUrl('javascript:alert(1)')).toBeNull();
    expect(telHref('081-234-5678, 02-111-2222')).toBe('tel:0812345678');
    expect(telHref('call me')).toBeNull();
  });
});

describe('overview cards', () => {
  it('drops cards it cannot show correctly', () => {
    const ok = { label: 'A', model: 'x_a', sum: 'x_total', period: { field: 'x_date', range: 'month' }, action: 'pack_a.action_b' };
    expect(readOverviewCards([ok, { label: 'B' }, { ...ok, period: { field: 'x_date', range: 'year' } }, { ...ok, sum: 3 }, null])).toEqual([{ ...ok, domain: [] }]);
    expect(readOverviewCards('x')).toEqual([]);
  });

  it('turns a period into calendar days of the user like the documents, across month and year ends', () => {
    const card = (range: 'today' | 'week' | 'month') => ({ label: 'A', model: 'x_a', domain: [['x_state', '=', 'posted']], period: { field: 'x_date', range } });
    const now = new Date(2027, 0, 1, 3, 30); // a Friday; still 31 December in UTC on a Thai clock
    const days = (range: 'today' | 'week' | 'month') => overviewDomain(card(range), now).slice(1).map((term) => (term as string[])[2]);
    expect(days('today')).toEqual(['2027-01-01', '2027-01-02']);
    expect(days('week')).toEqual(['2026-12-28', '2027-01-04']);
    expect(days('month')).toEqual(['2027-01-01', '2027-02-01']);
  });
});

describe('links from an overview card', () => {
  const now = new Date(2026, 11, 15, 5);
  it('carry the filter of the number, so the list shows the same records', () => {
    const link = overviewLink({ label: 'A', model: 'x_a', domain: [['x_state', '=', 'posted']], period: { field: 'x_date', range: 'today' }, action: 'pack_a.action_b' }, now)!;
    expect(link.path).toBe('/app/pack_a.action_b');
    expect(readLinkedDomain(link.query.domain)).toEqual([['x_state', '=', 'posted'], ['x_date', '>=', '2026-12-15'], ['x_date', '<', '2026-12-16']]);
    expect(overviewLink({ label: 'A', model: 'x_a', domain: [], includeArchived: true, action: 'p.b' }, now)).toEqual({ path: '/app/p.b', query: { archived: '1' } });
    expect(overviewLink({ label: 'A', model: 'x_a', domain: [] }, now)).toBeNull();
  });

  it('ignore anything that is not a complete list of terms', () => {
    for (const bad of [undefined, '', '{', '[]', '{"a":1}', '["|",["a","=",1]]', '[["a","="]]', '["x"]', '["!"]', `[${'["a","=",1],'.repeat(30)}["a","=",1]]`]) {
      expect(readLinkedDomain(bad), String(bad)).toBeNull();
    }
    expect(readLinkedDomain('["|",["a","=",1],"!",["b","=",2],["c","=",3]]')).toHaveLength(5);
  });
});

describe('workflow buttons', () => {
  const btn = (action: string, kind: string, state?: { enabled: boolean; reason?: 'guard' | 'access' | 'blocked' }): ButtonInfo =>
    ({ name: action, action, method: null, guard: null, kind, ...(state ? { records: { 1: state } } : {}) });

  it('hides steps of other roles and stages, keeps steps stopped by a rule', () => {
    expect(isButtonOffered(btn('a', 'primary', { enabled: false, reason: 'access' }), 1)).toBe(false);
    expect(isButtonOffered(btn('a', 'primary', { enabled: false, reason: 'guard' }), 1)).toBe(false);
    expect(isButtonOffered(btn('a', 'primary', { enabled: false, reason: 'blocked' }), 1)).toBe(true);
    expect(isButtonOffered(btn('a', 'primary', { enabled: true }), 1)).toBe(true);
  });

  it('offers on a card only a primary step the server allows now', () => {
    const next = btn('next', 'primary', { enabled: true });
    expect(nextStepButton([btn('cancel', 'danger', { enabled: true }), btn('old', 'primary', { enabled: false }), next], 1)).toBe(next);
    expect(nextStepButton([btn('unknown', 'primary')], 1)).toBeNull();
    expect([0, 3, 6, 50, 300].map(buttonProbeChunk)).toEqual([20, 20, 16, 2, 1]);
  });
});
