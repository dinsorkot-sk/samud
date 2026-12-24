import type { UiLocale } from './metaLabel';

/** Shapes of `/api/automation`, and the words that turn a rule into one readable sentence. */

export type RuleOperator = '=' | '!=' | '>' | '>=' | '<' | '<=' | 'contains' | 'set' | 'unset';
export type RuleValue = string | number | boolean;
export interface RuleCondition { field: string; op: RuleOperator; value?: RuleValue }
export type RulePerson = { kind: 'user'; id: number } | { kind: 'field'; field: string } | { kind: 'actor' };
export type RuleStep =
  | { type: 'todo'; summary: string; user: RulePerson; days: number }
  | { type: 'message'; text: string }
  | { type: 'set'; field: string; value: RuleValue | { days: number } | undefined }
  | { type: 'email'; template: number };
export type RuleEvent = 'create' | 'write' | 'create_or_write' | 'change' | 'state';
export interface RuleDraft {
  version: 1; name: string; kind: 'event' | 'date' | 'schedule';
  model?: string; event?: RuleEvent; stateValue?: string; changeField?: string;
  date?: { field: string; offsetDays: number };
  schedule?: { every: 'day' | 'week'; weekday?: number; time: string };
  match: 'all' | 'any'; conditions: RuleCondition[]; steps: RuleStep[];
}

export interface RuleField { name: string; type: string; string: string; relation?: string; selection?: Array<[string, string]>; operators: RuleOperator[]; settable: boolean; watchable: boolean }
export interface RuleLabels { models: Record<string, string>; states: Record<string, string>; fields: Record<string, Record<string, RuleField>>; records: Record<string, string> }
export interface RuleRun { id: number; at: string; ok: boolean; error: string | null; count: number; times: number }
export interface RuleView {
  id: string; key: string; name: string; active: boolean; kind: 'system' | 'company'; model: string | null; trigger: string; watched: string[];
  draft: RuleDraft | null; customised: boolean; problem: string | null; lastRun: RuleRun | null; nextRun: string | null;
}
export interface RuleMeta {
  models: Array<{ model: string; string: string; menu: string; action: string }>; users: Array<{ id: number; name: string }>; me: number;
  templates: Array<{ id: number; name: string; model: string }>; todos: boolean; mailReady: boolean; timezone: string;
}
export interface ModelFields { model: string; string: string; stateField: string | null; unpaid: boolean; fields: RuleField[] }
export interface RuleTemplate { id: string; area: string; icon: string; title: string; about: string; draft: RuleDraft }
export interface HistoryRun {
  id: number; at: string; ok: boolean; error: string | null; times: number; count: number; key: string; rule: { id: string; name: string } | null;
  system: boolean; model: string | null; action: string | null; records: Array<{ id: number; name: string | null }>; user: string | null;
}
export interface TryEffect {
  type: RuleStep['type']; ok: boolean; error?: string; summary?: string; user?: string; blind?: boolean; date?: string; text?: string; before?: string; after?: string; subject?: string; to?: string;
}
export interface TryResult {
  labels: RuleLabels; matched: boolean; record: { id: number; name: string } | null; checks: Array<{ ok: boolean; actual: string | null }>;
  state: { ok: boolean; actual: string } | null; date: { due: string | null; past: boolean } | null; recent: { days: number; count: number } | null;
  nextRun: string | null; effects: TryEffect[];
}

/** "still has money to collect": a condition of its own, not a field */
export const UNPAID = 'unpaid';
export const NUMBER_TYPES: ReadonlySet<string> = new Set(['integer', 'float', 'monetary']);

/** Everyday names for documents whose technical description is long or plural. */
const DOCUMENTS: Readonly<Record<string, { th: string; en: string }>> = {
  'x_move:Journal Entries & Invoices': { th: 'รายการบัญชี', en: 'journal entry' },
  'x_payment:Payments': { th: 'รายการรับ/จ่ายเงิน', en: 'payment' },
  'x_customer_profile:Customer Spec & Delivery Profile': { th: 'ลูกค้า', en: 'customer' },
  'x_prep_order:Preparation & Weighing Queue': { th: 'ใบจัดของ', en: 'prep order' },
  'x_stock_alert:Low Stock & Dead Stock Alerts': { th: 'แจ้งเตือนสต็อก', en: 'stock alert' },
  'x_stock_quant:Stock On Hand (AVCO)': { th: 'สต็อกคงเหลือ', en: 'stock on hand' },
  'x_field_job:Field Job': { th: 'งานนอกสถานที่', en: 'field job' },
  'x_field_config:Field Tracking Settings': { th: 'ตั้งค่าการติดตาม', en: 'tracking settings' },
};
/** The short name, unless the company gave the document its own name. */
export function documentName(model: string, description: string, locale: UiLocale): string | null {
  return DOCUMENTS[`${model}:${description}`]?.[locale] ?? null;
}

export interface Part { text: string; strong?: boolean }

/** Splits "เมื่อ{doc}เปลี่ยน" into parts, the filled-in words marked so that the page can highlight them. */
export function phrase(template: string, values: Record<string, string>): Part[] {
  const parts: Part[] = [];
  let at = 0;
  for (const match of template.matchAll(/\{(\w+)\}/g)) {
    if (!Object.hasOwn(values, match[1]!)) continue;
    if (match.index > at) parts.push({ text: template.slice(at, match.index) });
    parts.push({ text: values[match[1]!]!, strong: true });
    at = match.index + match[0].length;
  }
  if (at < template.length) parts.push({ text: template.slice(at) });
  return parts;
}
export const plain = (parts: Part[]): string => parts.map((part) => part.text).join('');

type Say = (key: SentenceKey) => string;
export type SentenceKey =
  | `when.${RuleEvent | 'delete' | 'dateOn' | 'dateAfter' | 'dateBefore' | 'day' | 'week' | 'other'}`
  | `op.${'eq' | 'ne' | 'gt' | 'ge' | 'lt' | 'le' | 'contains' | 'set' | 'unset' | 'after' | 'notBefore' | 'before' | 'notAfter' | 'yes' | 'no' | 'unpaid' | 'paid'}`
  | `do.${'todo' | 'todoSelf' | 'todoField' | 'message' | 'set' | 'setEmpty' | 'email'}`
  | `weekday.${0 | 1 | 2 | 3 | 4 | 5 | 6}`
  | 'if' | 'and' | 'or' | 'then' | 'andThen' | 'dayAfter' | 'dayBefore' | 'today' | 'yes' | 'no';

export interface Words {
  say: Say; locale: UiLocale; labels: RuleLabels;
  /** already in the user's language */
  documentLabel: (model: string) => string;
}

/** A calendar day (YYYY-MM-DD) as people write it. */
export function dayText(day: string, locale: UiLocale): string {
  const at = new Date(`${day.slice(0, 10)}T00:00:00Z`);
  return Number.isNaN(at.getTime()) ? day : new Intl.DateTimeFormat(locale === 'th' ? 'th-TH' : 'en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(at);
}

export function valueText(field: RuleField | undefined, value: unknown, words: Pick<Words, 'say' | 'locale' | 'labels'>): string {
  if (value === undefined || value === null || value === '') return '…';
  if (typeof value === 'object') {
    const days = (value as { days: number }).days;
    return days === 0 ? words.say('today') : words.say(days > 0 ? 'dayAfter' : 'dayBefore').replace('{days}', String(Math.abs(days)));
  }
  if (typeof value === 'boolean') return words.say(value ? 'yes' : 'no');
  if (field?.type === 'selection') return field.selection?.find(([key]) => key === value)?.[1] ?? String(value);
  if (field?.type === 'many2one') return words.labels.records[`${field.relation}:${value}`] ?? `#${value}`;
  if (field?.type === 'date' && typeof value === 'string') return dayText(value, words.locale);
  return typeof value === 'number' ? value.toLocaleString('en-US', { maximumFractionDigits: 6 }) : value as string;
}

const OPS = { '=': 'eq', '!=': 'ne', '>': 'gt', '>=': 'ge', '<': 'lt', '<=': 'le', contains: 'contains', set: 'set', unset: 'unset' } as const;
const DATE_OPS: Partial<Record<RuleOperator, 'after' | 'notBefore' | 'before' | 'notAfter'>> = { '>': 'after', '>=': 'notBefore', '<': 'before', '<=': 'notAfter' };
/** Locale key of a comparison: dates are "after", numbers are "more than". */
export function operatorKey(op: RuleOperator, type: string | undefined): SentenceKey {
  const word = type === 'date' ? DATE_OPS[op] : undefined;
  return `op.${word ?? OPS[op]}`;
}

const fieldOf = (words: Words, model: string | null | undefined, name: string | undefined): RuleField | undefined => (model && name ? words.labels.fields[model]?.[name] : undefined);
const fieldName = (words: Words, model: string | null | undefined, name: string | undefined): string => fieldOf(words, model, name)?.string ?? (name || '…');

export function conditionParts(item: RuleCondition, model: string | undefined, words: Words): Part[] {
  if (item.field === UNPAID) return [{ text: words.say(item.value === false ? 'op.paid' : 'op.unpaid'), strong: true }];
  const field = fieldOf(words, model, item.field);
  const name = fieldName(words, model, item.field);
  if (field?.type === 'boolean') return phrase(words.say(item.value === false ? 'op.no' : 'op.yes'), { field: name });
  return phrase(words.say(operatorKey(item.op, field?.type)), { field: name, value: valueText(field, item.value, words) });
}

export function whenParts(draft: RuleDraft, words: Words): Part[] {
  if (draft.kind === 'schedule') {
    const plan = draft.schedule;
    return phrase(words.say(plan?.every === 'week' ? 'when.week' : 'when.day'), {
      time: plan?.time || '…', weekday: plan?.weekday === undefined ? '…' : words.say(`weekday.${plan.weekday as 0}`),
    });
  }
  const doc = draft.model ? words.documentLabel(draft.model) : '…';
  if (draft.kind === 'date') {
    const days = draft.date?.offsetDays ?? 0;
    return phrase(words.say(days === 0 ? 'when.dateOn' : days > 0 ? 'when.dateAfter' : 'when.dateBefore'), {
      doc, field: fieldName(words, draft.model, draft.date?.field), days: String(Math.abs(days)),
    });
  }
  const state = draft.model ? fieldOf(words, draft.model, words.labels.states[draft.model]) : undefined;
  return phrase(words.say(`when.${draft.event ?? 'create'}`), { doc, field: fieldName(words, draft.model, draft.changeField), state: valueText(state, draft.stateValue, words) });
}

export function stepParts(step: RuleStep, model: string | undefined, words: Words): Part[] {
  switch (step.type) {
    case 'todo':
      if (step.user.kind === 'actor') return phrase(words.say('do.todoSelf'), {});
      return step.user.kind === 'field'
        ? phrase(words.say('do.todoField'), { user: fieldName(words, model, step.user.field) })
        : phrase(words.say('do.todo'), { user: words.labels.records[`res.users:${step.user.id}`] ?? '…' });
    case 'message': return phrase(words.say('do.message'), {});
    case 'set': return step.value === ''
      ? phrase(words.say('do.setEmpty'), { field: fieldName(words, model, step.field) })
      : phrase(words.say('do.set'), { field: fieldName(words, model, step.field), value: valueText(fieldOf(words, model, step.field), step.value, words) });
    case 'email': return phrase(words.say('do.email'), { template: words.labels.records[`mail.template:${step.template}`] ?? '…' });
  }
}

/** The whole rule: when, only if, do. */
export function sentence(draft: RuleDraft, words: Words): Part[] {
  const conditions = draft.kind === 'schedule' ? [] : draft.conditions;
  return [
    ...whenParts(draft, words),
    ...conditions.flatMap((item, index) => [{ text: words.say(index === 0 ? 'if' : draft.match === 'any' ? 'or' : 'and') }, ...conditionParts(item, draft.model, words)]),
    ...draft.steps.flatMap((step, index) => [{ text: words.say(index === 0 ? 'then' : 'andThen') }, ...stepParts(step, draft.model, words)]),
  ];
}

const TRIGGERS: Record<string, SentenceKey> = { on_create: 'when.create', on_write: 'when.write', on_create_or_write: 'when.create_or_write', on_unlink: 'when.delete', on_time: 'when.other' };
/** When a rule without a draft (system or advanced) starts. */
export function triggerParts(rule: Pick<RuleView, 'trigger' | 'model' | 'watched'>, words: Words): Part[] {
  const doc = rule.model ? words.documentLabel(rule.model) : '…';
  if (rule.trigger === 'on_change_fields' && rule.watched.length) {
    return phrase(words.say('when.change'), { doc, field: rule.watched.slice(0, 3).map((name) => fieldName(words, rule.model, name)).join(', ') });
  }
  return phrase(words.say(TRIGGERS[rule.trigger] ?? 'when.other'), { doc });
}

// ---------- fields inside a text ----------

const TOKEN = /\{([a-z][a-z0-9_]{0,62})\}/g;

/** Labels for the fields of a text, unique so that each can be turned back into its field. */
export function tokenLabels(fields: RuleField[], self: string): Map<string, string> {
  const out = new Map<string, string>([['display_name', self]]);
  const used = new Set([self]);
  for (const field of fields) {
    let label = field.string.replace(/[{}]/g, '').trim() || field.name;
    if (used.has(label)) label = `${label} (${field.name})`;
    used.add(label);
    out.set(field.name, label);
  }
  return out;
}
/** "{x_name}" as people see it: "{เลขที่}" */
export const showTokens = (text: string, labels: Map<string, string>): string => text.replace(TOKEN, (whole, name: string) => (labels.has(name) ? `{${labels.get(name)}}` : whole));
/** and back, when the text is stored */
export function storeTokens(text: string, labels: Map<string, string>): string {
  const names = new Map([...labels].map(([name, label]) => [label, name]));
  return text.replace(/\{([^{}]+)\}/g, (whole, label: string) => (names.has(label) ? `{${names.get(label)}}` : whole));
}

// ---------- the draft ----------

export function blankDraft(name: string): RuleDraft {
  return { version: 1, name, kind: 'event', event: 'create', match: 'all', conditions: [], steps: [] };
}

/** Only what the chosen kind of rule uses: leftovers of an earlier choice are not sent. */
export function cleanDraft(draft: RuleDraft): RuleDraft {
  const out: RuleDraft = { version: 1, name: draft.name.trim(), kind: draft.kind, match: draft.match, conditions: [], steps: [] };
  if (draft.kind === 'schedule') {
    if (draft.schedule) out.schedule = { every: draft.schedule.every, time: draft.schedule.time, ...(draft.schedule.every === 'week' ? { weekday: draft.schedule.weekday } : {}) };
  } else {
    out.model = draft.model;
    if (draft.kind === 'date') out.date = draft.date;
    else {
      out.event = draft.event;
      if (draft.event === 'state') out.stateValue = draft.stateValue;
      if (draft.event === 'change') out.changeField = draft.changeField;
    }
    out.conditions = draft.conditions.map(({ field, op, value }) => (op === 'set' || op === 'unset' ? { field, op } : { field, op, value }));
  }
  out.steps = draft.steps;
  return JSON.parse(JSON.stringify(out)) as RuleDraft;
}

export type DraftProblem = 'name' | 'model' | 'state' | 'changeField' | 'dateField' | 'offset' | 'weekday' | 'time' | 'condition' | 'noSteps' | 'todoText' | 'todoUser' | 'todoDays' | 'message' | 'setField' | 'setValue' | 'email';
const whole = (value: unknown, min: number, max: number): boolean => Number.isInteger(value) && (value as number) >= min && (value as number) <= max;
const blank = (value: unknown): boolean => value === undefined || value === null || value === '' || (typeof value === 'number' && !Number.isFinite(value));

/** The first thing still missing, in the order of the page; null when the rule can be saved. */
export function draftProblem(draft: RuleDraft): DraftProblem | null {
  if (!draft.name.trim()) return 'name';
  if (draft.kind === 'schedule') {
    if (!/^\d{2}:\d{2}$/.test(draft.schedule?.time ?? '')) return 'time';
    if (draft.schedule!.every === 'week' && draft.schedule!.weekday === undefined) return 'weekday';
  } else {
    if (!draft.model) return 'model';
    if (draft.kind === 'date') {
      if (!draft.date?.field) return 'dateField';
      if (!whole(draft.date.offsetDays, -365, 365)) return 'offset';
    } else {
      if (draft.event === 'state' && !draft.stateValue) return 'state';
      if (draft.event === 'change' && !draft.changeField) return 'changeField';
    }
    if (draft.conditions.some((item) => !item.field || (item.op !== 'set' && item.op !== 'unset' && blank(item.value)))) return 'condition';
  }
  if (!draft.steps.length) return 'noSteps';
  for (const step of draft.steps) {
    if (step.type === 'todo') {
      if (!step.summary.trim()) return 'todoText';
      if (step.user.kind === 'user' ? !step.user.id : step.user.kind === 'field' && !step.user.field) return 'todoUser';
      if (!whole(step.days, 0, 365)) return 'todoDays';
    }
    if (step.type === 'message' && !step.text.trim()) return 'message';
    if (step.type === 'set') {
      if (!step.field) return 'setField';
      if (blank(step.value) || (typeof step.value === 'object' && !whole(step.value.days, -3650, 3650))) return 'setValue';
    }
    if (step.type === 'email' && !step.template) return 'email';
  }
  return null;
}

/** A time as people say it: "09:12" today, "yesterday", otherwise the day. */
export function runMoment(iso: string, now: Date, locale: UiLocale): { day: 'today' | 'yesterday' | 'other'; time: string; date: string } {
  const at = new Date(iso);
  const start = (value: Date): number => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const days = Math.round((start(now) - start(at)) / 86_400_000);
  const lang = locale === 'th' ? 'th-TH' : 'en-GB';
  return {
    day: days === 0 ? 'today' : days === 1 ? 'yesterday' : 'other',
    time: new Intl.DateTimeFormat(lang, { hour: '2-digit', minute: '2-digit', hour12: false }).format(at),
    date: new Intl.DateTimeFormat(lang, { day: 'numeric', month: 'short', ...(at.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' as const }) }).format(at),
  };
}
