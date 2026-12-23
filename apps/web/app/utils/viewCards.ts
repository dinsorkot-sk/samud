/** Cards described by metadata: the stored kanban view of a model, and the summary cards of an overview menu. */

const NAME = /^[a-z][a-z0-9_]{0,62}$/;

interface CardNode {
  tag: string;
  attrs?: Record<string, unknown>;
  children?: CardNode[];
}

/** `title`: heading of the card; `phone`: tap to call; `url`: open a link; `text`: keep line breaks. */
export type CardWidget = 'title' | 'phone' | 'url' | 'text';
const WIDGETS: readonly CardWidget[] = ['title', 'phone', 'url', 'text'];

export interface CardLine {
  name: string;
  widget?: CardWidget;
  /** label from the view, instead of the field label */
  label?: string;
  /** one2many line: fields of the child records to show, in order */
  columns?: string[];
}

export function readCardLines(arch: CardNode | null | undefined): CardLine[] {
  const lines: CardLine[] = [];
  const visit = (node: CardNode): void => {
    const { name, widget, string: label, columns } = node.attrs ?? {};
    if (node.tag === 'field' && typeof name === 'string' && !lines.some((line) => line.name === name)) {
      lines.push({
        name,
        ...(WIDGETS.includes(widget as CardWidget) ? { widget: widget as CardWidget } : {}),
        ...(typeof label === 'string' && label ? { label } : {}),
        ...(Array.isArray(columns) ? { columns: columns.filter((c): c is string => typeof c === 'string' && NAME.test(c)).slice(0, 6) } : {}),
      });
    }
    for (const child of node.children ?? []) visit(child);
  };
  if (arch) visit(arch);
  return lines;
}

/** Order of the cards, from the kanban view (`attrs.order`, e.g. "x_sequence, id"). */
export function readCardOrder(arch: CardNode | null | undefined): string | null {
  const order = arch?.attrs?.order;
  return typeof order === 'string' && order.trim() ? order.trim() : null;
}

/** A link from record data is opened only when it is a web address. */
export function safeWebUrl(value: unknown): string | null {
  const text = String(value ?? '').trim();
  return /^https?:\/\/[^\s]+$/i.test(text) ? text : null;
}

export function telHref(value: unknown): string | null {
  // the first number of "081-234-5678, 02-123-4567" or "02-123-4567 ext. 12"
  const first = /\+?\d[\d\s().-]*/.exec(String(value ?? ''))?.[0] ?? '';
  const digits = first.replace(/[^\d+]/g, '');
  return digits.length >= 3 ? `tel:${digits}` : null;
}

export type OverviewRange = 'today' | 'week' | 'month';
const RANGES: readonly OverviewRange[] = ['today', 'week', 'month'];

/** One number of an overview page (menu `context.nx_cards`): how many records match, or the sum of one of their fields. */
export interface OverviewCard {
  label: string;
  model: string;
  domain: unknown[];
  /** stored number field to add up; without it the card counts records */
  sum?: string;
  /** only records whose date field falls in the current day, week (from Monday) or month */
  period?: { field: string; range: OverviewRange };
  /** also count archived records (a balance is still owed when the customer is archived) */
  includeArchived?: boolean;
  /** action opened by the card */
  action?: string;
}

export function readOverviewCards(raw: unknown): OverviewCard[] {
  if (!Array.isArray(raw)) return [];
  const cards: OverviewCard[] = [];
  for (const item of raw as unknown[]) {
    if (typeof item !== 'object' || item === null) continue;
    const { label, model, domain, sum, period, includeArchived, action } = item as Record<string, unknown>;
    if (typeof label !== 'string' || typeof model !== 'string' || !/^[a-z][a-z0-9_.]*$/.test(model)) continue;
    const card: OverviewCard = { label, model, domain: Array.isArray(domain) ? domain : [] };
    if (sum !== undefined) {
      if (typeof sum !== 'string' || !NAME.test(sum)) continue;
      card.sum = sum;
    }
    if (period !== undefined) {
      // a card that lost its period would show a wrong number under the same label: leave it out instead
      const { field, range } = (period ?? {}) as Record<string, unknown>;
      if (typeof field !== 'string' || !NAME.test(field) || !RANGES.includes(range as OverviewRange)) continue;
      card.period = { field, range: range as OverviewRange };
    }
    if (includeArchived === true) card.includeArchived = true;
    if (typeof action === 'string' && /^[a-z0-9_.]+$/.test(action)) card.action = action;
    cards.push(card);
  }
  return cards.slice(0, 12);
}

const day = (y: number, m: number, d: number): Date => new Date(Date.UTC(y, m, d));

function isoDay(date: Date): string {
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}-${two(date.getUTCMonth() + 1)}-${two(date.getUTCDate())}`;
}

/**
 * Domain of a card, with its period as calendar days: from the first day up to, not including, the day after. The days are
 * UTC days because pack scripts date documents that way; a card must agree with the dates it adds up.
 */
export function overviewDomain(card: OverviewCard, now: Date): unknown[] {
  if (!card.period) return card.domain;
  const [y, m, d] = [now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()];
  const monday = d - ((now.getUTCDay() + 6) % 7);
  const [from, to] = {
    today: [day(y, m, d), day(y, m, d + 1)],
    week: [day(y, m, monday), day(y, m, monday + 7)],
    month: [day(y, m, 1), day(y, m + 1, 1)],
  }[card.period.range] as [Date, Date];
  return [...card.domain, [card.period.field, '>=', isoDay(from)], [card.period.field, '<', isoDay(to)]];
}

/** Where a card leads: its action, narrowed to the records the number is made of. */
export function overviewLink(card: OverviewCard, now: Date): { path: string; query: Record<string, string> } | null {
  if (!card.action) return null;
  const domain = overviewDomain(card, now);
  return {
    path: `/app/${card.action}`,
    query: { ...(domain.length > 0 ? { domain: JSON.stringify(domain) } : {}), ...(card.includeArchived ? { archived: '1' } : {}) },
  };
}

/** The filter of a link, or null when it is not a well-formed list of terms (the server checks fields and rights as always). */
export function readLinkedDomain(raw: unknown): unknown[] | null {
  if (typeof raw !== 'string' || raw.length > 2000) return null;
  let terms: unknown;
  try {
    terms = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(terms) || terms.length === 0 || terms.length > 20) return null;
  // operators are prefix: a term too few or too many would swallow or free the terms next to it
  let open = 0;
  for (const term of terms as unknown[]) {
    if (open === 0) open = 1;
    if (term === '|' || term === '&') open += 1;
    else if (Array.isArray(term) && term.length === 3 && typeof term[0] === 'string' && typeof term[1] === 'string') open -= 1;
    else if (term !== '!') return null;
  }
  return open === 0 ? terms : null;
}
