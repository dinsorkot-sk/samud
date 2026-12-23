/** Summary pages described by metadata (menu `context.nx_page: "summary"`, `nx_tabs`): totals of many documents per day or per record. */
import { localDay } from './localDay';

const NAME = /^[a-z][a-z0-9_]{0,62}$/;
const MODEL = /^[a-z][a-z0-9_.]*$/;
const PATH = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)?$/;

export type SummaryKind = 'count' | 'money' | 'qty';
const KINDS: readonly SummaryKind[] = ['count', 'money', 'qty'];

export interface SummaryColumn {
  key: string;
  label: string;
  kind: SummaryKind;
  /** stored number field to add up; for a `count` column the link whose different records are counted, else it counts the lines */
  field?: string;
  /** which records of the tab this column counts */
  domain: unknown[];
  /** computed column: the first column less the second */
  minus?: [string, string];
}

export interface SummaryTab {
  label: string;
  model: string;
  domain: unknown[];
  /** date the period applies to; may be one step away (`x_invoice_id.x_date`) */
  date: string;
  /** field that makes the rows */
  by: string;
  /** model of `by`; without it `by` is a date */
  comodel?: string;
  columns: SummaryColumn[];
  /** key of the money column that sorts the rows */
  sort?: string;
  note?: string;
  /** documents behind the amounts: with more than one currency a total means nothing, so the page warns */
  currency?: { model: string; field: string; date: string; domain: unknown[] };
}

type Raw = Record<string, unknown>;
const isRaw = (value: unknown): value is Raw => typeof value === 'object' && value !== null && !Array.isArray(value);
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const matches = (value: unknown, pattern: RegExp): value is string => typeof value === 'string' && pattern.test(value);

function readColumn(raw: unknown): SummaryColumn | null {
  if (!isRaw(raw) || !matches(raw.key, NAME) || typeof raw.label !== 'string' || !KINDS.includes(raw.kind as SummaryKind)) return null;
  const column: SummaryColumn = { key: raw.key, label: raw.label, kind: raw.kind as SummaryKind, domain: listOf(raw.domain) };
  if (raw.minus !== undefined) {
    const [a, b, ...rest] = listOf(raw.minus);
    if (!matches(a, NAME) || !matches(b, NAME) || rest.length > 0) return null;
    return { ...column, minus: [a, b] };
  }
  if (column.kind === 'count' && raw.field === undefined) return column;
  return matches(raw.field, NAME) ? { ...column, field: raw.field } : null;
}

/** A tab with any part that cannot be read is left out: a missing filter or column would show a wrong number under a right label. */
function readTab(raw: unknown): SummaryTab | null {
  if (!isRaw(raw) || typeof raw.label !== 'string' || !matches(raw.model, MODEL) || !matches(raw.date, PATH) || !matches(raw.by, NAME)) return null;
  const columns = listOf(raw.columns).map(readColumn);
  if (columns.length === 0 || columns.length > 8 || columns.includes(null)) return null;
  const read = columns as SummaryColumn[];
  const plain = new Set(read.filter((column) => !column.minus).map((column) => column.key));
  if (new Set(read.map((column) => column.key)).size !== read.length) return null;
  if (read.some((column) => column.minus?.some((key) => !plain.has(key)))) return null;
  const tab: SummaryTab = { label: raw.label, model: raw.model, domain: listOf(raw.domain), date: raw.date, by: raw.by, columns: read };
  if (raw.comodel !== undefined) {
    if (!matches(raw.comodel, MODEL)) return null;
    tab.comodel = raw.comodel;
  }
  if (typeof raw.sort === 'string' && read.some((column) => column.key === raw.sort)) tab.sort = raw.sort;
  if (typeof raw.note === 'string') tab.note = raw.note;
  if (raw.currency !== undefined) {
    const currency = raw.currency;
    if (!isRaw(currency) || !matches(currency.model, MODEL) || !matches(currency.field, NAME) || !matches(currency.date, PATH)) return null;
    tab.currency = { model: currency.model, field: currency.field, date: currency.date, domain: listOf(currency.domain) };
  }
  return tab;
}

export function readSummaryTabs(raw: unknown): SummaryTab[] {
  return listOf(raw).map(readTab).filter((tab): tab is SummaryTab => tab !== null).slice(0, 6);
}

export interface SummaryQuery { domain: unknown[]; columns: SummaryColumn[] }

/** Columns that look at the same records share one request. */
export function summaryQueries(tab: SummaryTab, range: DayRange): SummaryQuery[] {
  const queries = new Map<string, SummaryQuery>();
  for (const column of tab.columns) {
    if (column.minus) continue;
    const key = JSON.stringify(column.domain);
    const query = queries.get(key) ?? { domain: [...tab.domain, ...periodDomain(tab.date, range), ...column.domain], columns: [] };
    query.columns.push(column);
    queries.set(key, query);
  }
  return [...queries.values()];
}

export interface SummaryAggregate { field: string; op: 'sum' | 'count_distinct' }
const aggregateOf = (column: SummaryColumn): SummaryAggregate | null => (column.field ? { field: column.field, op: column.kind === 'count' ? 'count_distinct' : 'sum' } : null);

export function summaryAggregates(columns: SummaryColumn[]): SummaryAggregate[] {
  const all = columns.map(aggregateOf).filter((aggregate): aggregate is SummaryAggregate => aggregate !== null);
  return [...new Map(all.map((aggregate) => [`${aggregate.field}_${aggregate.op}`, aggregate])).values()];
}

/** First and last day, both included. */
export interface DayRange { from: string; to: string }
export type SummaryPeriod = 'today' | 'yesterday' | 'month' | 'lastMonth' | 'custom';

/** Calendar days on the user's own clock, like the dates of the documents. */
export function summaryRange(period: Exclude<SummaryPeriod, 'custom'>, now: Date): DayRange {
  const [y, m, d] = [now.getFullYear(), now.getMonth(), now.getDate()];
  const [from, to] = {
    today: [new Date(y, m, d), new Date(y, m, d)],
    yesterday: [new Date(y, m, d - 1), new Date(y, m, d - 1)],
    month: [new Date(y, m, 1), new Date(y, m + 1, 0)],
    lastMonth: [new Date(y, m - 1, 1), new Date(y, m, 0)],
  }[period] as [Date, Date];
  return { from: localDay(from), to: localDay(to) };
}

const time = (day: string): number => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return Number.NaN;
  const at = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return new Date(at).toISOString().startsWith(day) ? at : Number.NaN;
};

export function isDayRange(range: DayRange): boolean {
  return time(range.from) <= time(range.to);
}

export function periodDomain(field: string, range: DayRange): unknown[] {
  return [[field, '>=', range.from], [field, '<=', range.to]];
}

/** A long period is shown per month: the days would be a list nobody reads. */
export function groupsByMonth(range: DayRange): boolean {
  return (time(range.to) - time(range.from)) / 86_400_000 >= 92;
}

/** `key`: day (YYYY-MM-DD), month (YYYY-MM) or record id; null when the documents name none. */
export interface SummaryRow { key: string | number | null; values: Record<string, number> }

const round = (value: number): number => {
  const rounded = Math.round((value + Math.sign(value) * 1e-9) * 10_000) / 10_000;
  return rounded === 0 ? 0 : rounded;
};
const roundFor = (kind: SummaryKind, value: number): number => (kind === 'money' ? round(Math.round((value + Math.sign(value) * 1e-9) * 100) / 100) : round(value));

/** Rows of a tab from the groups of each query. A row missing from one query has 0 there: its records simply do not exist. */
export function summaryRows(tab: SummaryTab, range: DayRange, results: Array<{ columns: SummaryColumn[]; groups: Raw[] }>): SummaryRow[] {
  const byMonth = !tab.comodel && groupsByMonth(range);
  const rows = new Map<string, SummaryRow>();
  for (const { columns, groups } of results) {
    for (const group of groups) {
      const raw = group[tab.by];
      let key: SummaryRow['key'] = typeof raw === 'number' || typeof raw === 'string' ? raw : null;
      if (byMonth && typeof key === 'string') key = key.slice(0, 7);
      const row = rows.get(String(key)) ?? { key, values: Object.fromEntries(tab.columns.map((column) => [column.key, 0])) };
      for (const column of columns) {
        const aggregate = aggregateOf(column);
        row.values[column.key]! += Number((aggregate ? group[`${aggregate.field}_${aggregate.op}`] : group.__count) ?? 0);
      }
      rows.set(String(key), row);
    }
  }
  const list = [...rows.values()];
  for (const row of list) finish(tab, row.values);
  const sort = tab.sort;
  return list.sort((a, b) => (tab.comodel && sort
    ? b.values[sort]! - a.values[sort]! || Number(a.key ?? 0) - Number(b.key ?? 0)
    : String(a.key ?? '').localeCompare(String(b.key ?? ''))));
}

function finish(tab: SummaryTab, values: Record<string, number>): void {
  for (const column of tab.columns) if (!column.minus) values[column.key] = roundFor(column.kind, values[column.key]!);
  for (const column of tab.columns) if (column.minus) values[column.key] = roundFor(column.kind, values[column.minus[0]]! - values[column.minus[1]]!);
}

export function summaryTotal(tab: SummaryTab, rows: SummaryRow[]): Record<string, number> {
  const total = Object.fromEntries(tab.columns.map((column) => [column.key, rows.reduce((sum, row) => sum + row.values[column.key]!, 0)]));
  finish(tab, total);
  return total;
}

/** A text that starts like a formula would run in a spreadsheet: a leading apostrophe keeps it a text. */
export function csvCell(value: string | number): string {
  const text = typeof value === 'number' ? String(value) : value.replace(/^(?=\s*[=+\-@])|^(?=[\t\r\n])/, '\'');
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** With a byte order mark, so Excel reads Thai text correctly. */
export function toCsv(rows: Array<Array<string | number>>): string {
  return `\uFEFF${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`;
}
