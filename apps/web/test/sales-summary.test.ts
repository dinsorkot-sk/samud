import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { csvCell, groupsByMonth, isDayRange, readSummaryTabs, summaryAggregates, summaryQueries, summaryRange, summaryRows, summaryTotal, toCsv, type SummaryTab } from '../app/utils/salesSummary';

const pack = JSON.parse(readFileSync(join(__dirname, '..', '..', 'api', 'packs', 'th-wholesale-delivery.json'), 'utf8')) as {
  steps: Array<{ menu?: { id: string; context?: { nx_tabs?: unknown[] } } }>;
};
const shipped = pack.steps.find((step) => step.menu?.id === 'sales_summary')!.menu!.context!.nx_tabs!;
const [byDay, byCustomer] = readSummaryTabs(shipped) as [SummaryTab, SummaryTab];
const december = { from: '2026-12-01', to: '2026-12-31' };

describe('summary tabs from a menu', () => {
  it('reads every tab the wholesale pack ships', () => {
    expect(readSummaryTabs(shipped).map((tab) => tab.label)).toEqual(['By Day', 'By Customer', 'By Product']);
  });

  it('drops a tab with a part it cannot read, instead of showing a wrong number', () => {
    const tab = shipped[0] as Record<string, unknown>;
    const columns = tab.columns as Array<Record<string, unknown>>;
    for (const bad of [
      { ...tab, date: 'x date' }, { ...tab, by: undefined }, { ...tab, columns: [] }, { ...tab, columns: [...columns, { key: 'z', label: 'Z', kind: 'money' }] },
      { ...tab, columns: columns.slice(0, 3) }, { ...tab, columns: [...columns, columns[0]] }, { ...tab, comodel: 3 }, { ...tab, currency: {} }, null,
    ]) expect(readSummaryTabs([bad])).toEqual([]);
    expect(readSummaryTabs({})).toEqual([]);
  });

  it('asks once for columns over the same records, with the period in each request', () => {
    const queries = summaryQueries(byDay, december);
    expect(queries.map((query) => query.columns.map((column) => column.key))).toEqual([['bills'], ['sales', 'outstanding']]);
    for (const { domain } of queries) expect(domain).toEqual(expect.arrayContaining([['x_date', '>=', '2026-12-01'], ['x_date', '<=', '2026-12-31']]));
    expect(summaryQueries(readSummaryTabs(shipped)[2]!, december)).toHaveLength(1);
    expect(queries.map((query) => summaryAggregates(query.columns))).toEqual([
      [{ field: 'x_move_id', op: 'count_distinct' }],
      [{ field: 'x_balance', op: 'sum' }, { field: 'x_residual', op: 'sum' }],
    ]);
  });
});

describe('summary periods', () => {
  it('are calendar days of the user, across month and year ends', () => {
    const now = new Date(2027, 0, 1, 3, 30);
    expect(summaryRange('today', now)).toEqual({ from: '2027-01-01', to: '2027-01-01' });
    expect(summaryRange('yesterday', now)).toEqual({ from: '2026-12-31', to: '2026-12-31' });
    expect(summaryRange('month', now)).toEqual({ from: '2027-01-01', to: '2027-01-31' });
    expect(summaryRange('lastMonth', now)).toEqual(december);
  });

  it('are checked before a request', () => {
    expect(isDayRange(december)).toBe(true);
    for (const range of [{ from: '2026-12-02', to: '2026-12-01' }, { from: '', to: '2026-12-01' }, { from: '2026-02-30', to: '2026-12-01' }]) expect(isDayRange(range)).toBe(false);
    expect(groupsByMonth({ from: '2026-10-01', to: '2026-12-31' })).toBe(false);
    expect(groupsByMonth({ from: '2026-01-01', to: '2026-12-31' })).toBe(true);
  });
});

describe('summary rows', () => {
  const results = (tab: SummaryTab, sales: Array<[unknown, number]>, bills: Array<[unknown, number]>, open: Array<[unknown, number]>) => {
    const queries = summaryQueries(tab, december);
    return [
      { columns: queries[0]!.columns, groups: bills.map(([key, n]) => ({ [tab.by]: key, __count: n + 1, x_move_id_count_distinct: n })) },
      { columns: queries[1]!.columns, groups: sales.map(([key, n]) => ({ [tab.by]: key, x_balance_sum: n, x_residual_sum: open.find(([day]) => day === key)?.[1] ?? 0 })) },
    ];
  };

  it('join the requests, keep a day that has only a credit note, and add up without rounding drift', () => {
    const rows = summaryRows(byDay, december, results(byDay, [['2026-12-02', -50], ['2026-12-01', 0.1], ['2026-12-03', 0.2]], [['2026-12-01', 1], ['2026-12-03', 2]], [['2026-12-01', 0.1]]));
    expect(rows.map((row) => row.key)).toEqual(['2026-12-01', '2026-12-02', '2026-12-03']);
    expect(rows[1]!.values).toEqual({ bills: 0, sales: -50, settled: -50, outstanding: 0 });
    expect(summaryTotal(byDay, [rows[0]!, rows[2]!])).toEqual({ bills: 3, sales: 0.3, settled: 0.2, outstanding: 0.1 });
  });

  it('put a long period into months, and customers in order of sales', () => {
    const year = { from: '2026-01-01', to: '2026-12-31' };
    expect(summaryRows(byDay, year, results(byDay, [['2026-01-05', 10], ['2026-01-09', 5], ['2026-03-01', 1]], [], [])).map((row) => [row.key, row.values.sales])).toEqual([['2026-01', 15], ['2026-03', 1]]);
    expect(summaryRows(byCustomer, year, results(byCustomer, [[1, 10], [2, 30], [null, 20]], [], [])).map((row) => row.key)).toEqual([2, null, 1]);
  });
});

describe('summary file', () => {
  it('opens as text in a spreadsheet, never as a formula', () => {
    expect(csvCell('=HYPERLINK("x")')).toBe('"\'=HYPERLINK(""x"")"');
    expect([' +1', '-a', '@x', '\tq'].map(csvCell)).toEqual(['\' +1', '\'-a', '\'@x', '\'\tq']);
    expect(csvCell(-12.5)).toBe('-12.5');
    expect(csvCell('ร้าน ก, สาขา 2')).toBe('"ร้าน ก, สาขา 2"');
    expect(toCsv([['a', 1]])).toBe('\uFEFFa,1\r\n');
  });
});
