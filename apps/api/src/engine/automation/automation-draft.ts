import { ValidationError, type Domain, type DomainLeaf } from '@samud/engine';
import { z } from 'zod';

/** A rule as the editor sees it, and its translation to the records the engine runs. Pure: no database here. */

const name = z.string().regex(/^[a-z][a-z0-9_]{0,62}$/);
const model = z.string().regex(/^[a-z][a-z0-9_.]{0,62}$/);
const positiveId = z.number().int().positive().max(2_147_483_647);
/** no control characters: the text becomes a literal in an expression */
const text = (max: number) => z.string().trim().max(max).refine((value) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u2028\u2029]/.test(value), 'Invalid characters');

/** The invoice still has money to collect. A condition of its own: the paid state is computed, so it cannot be searched. */
export const UNPAID = 'unpaid';
export const OPERATORS = ['=', '!=', '>', '>=', '<', '<=', 'contains', 'set', 'unset'] as const;
export type Operator = (typeof OPERATORS)[number];

const scalar = z.union([text(500), z.number().refine((n) => Number.isFinite(n) && Math.abs(n) <= 1e15, 'The number is too large'), z.boolean()]);
const condition = z.strictObject({ field: name, op: z.enum(OPERATORS), value: scalar.optional() });
const person = z.union([
  z.strictObject({ kind: z.literal('user'), id: positiveId }),
  z.strictObject({ kind: z.literal('field'), field: name }),
  z.strictObject({ kind: z.literal('actor') }),
]);
const step = z.union([
  z.strictObject({ type: z.literal('todo'), summary: text(300).min(1), user: person, days: z.number().int().min(0).max(365) }),
  z.strictObject({ type: z.literal('message'), text: text(2000).min(1) }),
  z.strictObject({ type: z.literal('set'), field: name, value: z.union([scalar, z.strictObject({ days: z.number().int().min(-3650).max(3650) })]) }),
  z.strictObject({ type: z.literal('email'), template: positiveId }),
]);

export const draftSchema = z.strictObject({
  version: z.literal(1),
  name: text(120).min(1),
  kind: z.enum(['event', 'date', 'schedule']),
  model: model.optional(),
  event: z.enum(['create', 'write', 'create_or_write', 'change', 'state']).optional(),
  stateValue: text(120).optional(),
  changeField: name.optional(),
  date: z.strictObject({ field: name, offsetDays: z.number().int().min(-365).max(365) }).optional(),
  schedule: z.strictObject({
    every: z.enum(['day', 'week']), weekday: z.number().int().min(0).max(6).optional(), time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  }).optional(),
  match: z.enum(['all', 'any']),
  conditions: z.array(condition).max(20),
  steps: z.array(step).min(1).max(10),
});
export type RuleDraft = z.infer<typeof draftSchema>;
export type RuleStep = RuleDraft['steps'][number];
export type RuleCondition = RuleDraft['conditions'][number];

export interface FieldInfo {
  name: string; type: string; string: string; relation?: string; selection?: [string, string][];
  /** the user cannot type into it */
  readonly: boolean;
  /** it can be searched */
  stored: boolean;
  required: boolean;
  /** the system works it out: a change of it does not start a rule */
  computed: boolean;
}
export interface ModelInfo { model: string; string: string; stateField: string | null; fields: Map<string, FieldInfo>; unpaid: Domain | null }

const NUMBERS = new Set(['integer', 'float', 'monetary']);
const TEXTS = new Set(['char', 'text']);

/** Comparisons that make sense for a field; empty: no conditions on it. */
export function operatorsFor(field: FieldInfo): Operator[] {
  if (!field.stored) return [];
  if (NUMBERS.has(field.type)) return ['>', '>=', '<', '<=', '=', '!='];
  switch (field.type) {
    case 'boolean': return ['='];
    case 'selection': return ['=', '!=', 'set', 'unset'];
    case 'many2one': return ['=', '!=', 'set', 'unset'];
    case 'char': case 'text': return ['=', '!=', 'contains', 'set', 'unset'];
    case 'date': return ['>', '>=', '<', '<=', '=', 'set', 'unset'];
    case 'datetime': return ['set', 'unset'];
    default: return [];
  }
}

/** Rules start on what is written; a value worked out from others changes without one. */
export const canWatch = (field: FieldInfo): boolean => field.stored && !field.computed;

export const canSet = (info: ModelInfo, field: FieldInfo): boolean => field.stored && !field.readonly && field.name !== info.stateField
  && (NUMBERS.has(field.type) || TEXTS.has(field.type) || ['boolean', 'selection', 'many2one', 'date'].includes(field.type));

const refuse = (th: string, en: string): never => { throw new ValidationError(`${th} / ${en}`); };
const isDay = (value: unknown): value is string => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
};

function fieldOf(info: ModelInfo, field: string): FieldInfo {
  return info.fields.get(field) ?? refuse(`ไม่พบช่อง ${field} ในเอกสารนี้`, `This document has no field '${field}'`);
}

/** The value fits the field; used by conditions and by "change a field". */
function checkValue(field: FieldInfo, value: unknown): void {
  const ok = NUMBERS.has(field.type) ? typeof value === 'number' && (field.type !== 'integer' || Number.isInteger(value))
    : field.type === 'boolean' ? typeof value === 'boolean'
      : field.type === 'many2one' ? Number.isInteger(value) && (value as number) > 0 && (value as number) <= 2_147_483_647
        : field.type === 'selection' ? !!field.selection?.some(([key]) => key === value)
          : field.type === 'date' ? isDay(value)
            : typeof value === 'string' && value !== '';
  if (!ok) refuse(`ค่าของช่อง ${field.string} ยังไม่ถูกต้อง`, `The value of '${field.string}' is not valid`);
}

/** One condition as a domain. */
export function conditionDomain(info: ModelInfo, item: RuleCondition): Domain {
  if (item.field === UNPAID) {
    if (!info.unpaid || typeof item.value !== 'boolean' || item.op !== '=') return refuse('เงื่อนไขเรื่องการรับเงินยังไม่ถูกต้อง', 'The payment condition is not valid');
    return item.value ? info.unpaid : ['!', ...info.unpaid];
  }
  const field = fieldOf(info, item.field);
  if (!operatorsFor(field).includes(item.op)) refuse(`ใช้เงื่อนไขนี้กับช่อง ${field.string} ไม่ได้`, `This comparison does not work on '${field.string}'`);
  if (item.op === 'set') return [[field.name, '!=', false]];
  if (item.op === 'unset') return [[field.name, '=', false]];
  checkValue(field, item.value);
  if (item.op === 'contains') return [[field.name, 'ilike', item.value] as DomainLeaf];
  return [[field.name, item.op, item.value] as DomainLeaf];
}

/** Text as a literal of the expression language. */
export function quote(value: string): string {
  return `'${value.replaceAll('\\', '\\\\').replaceAll('\'', '\\\'').replaceAll('\r', '').replaceAll('\n', '\\n').replaceAll('\t', '\\t')}'`;
}

const number = (value: number): string => String(Number(value.toFixed(6)));

/** The state the rule waits for, or null. */
function stateLeaf(draft: RuleDraft, info: ModelInfo): DomainLeaf | null {
  if (draft.kind !== 'event' || draft.event !== 'state') return null;
  if (!info.stateField) return refuse('เอกสารนี้ไม่มีสถานะ', 'This document has no status');
  checkValue(fieldOf(info, info.stateField), draft.stateValue);
  return [info.stateField, '=', draft.stateValue!];
}

export function draftDomain(draft: RuleDraft, info: ModelInfo): Domain {
  const state = stateLeaf(draft, info);
  const parts = draft.conditions.map((item) => conditionDomain(info, item));
  return [...(state ? [state] : []), ...(draft.match === 'any' && parts.length > 1 ? parts.slice(1).map(() => '|' as const) : []), ...parts.flat()];
}

export interface CompileRefs { activityType: number | null; company: number; user: number }
type Vals = Record<string, string | number | boolean | null>;
export interface Compiled {
  target: 'ir.automation' | 'ir.cron';
  /** step actions first, then the action that runs them in order */
  actions: Vals[];
  rule: Vals;
}

/** Every value an action of the editor must have */
const EMPTY_ACTION: Vals = {
  type: null, model_name: null, target_model: null, values_json: null, message: null, child_keys: null, template_ref: null, automation_only: false, active: true,
  // cleared as well: a changed copy of the action must not keep a leftover
  code: null, lines_field: null, lines_source: null, lines_values_json: null, then_transition: null, method: null, args_json: null, transition: null,
  match_rule: null, webhook_destination: null, report_ref: null, report_format: null,
};
const EVENTS = { create: 'on_create', write: 'on_write', create_or_write: 'on_create_or_write', change: 'on_change_fields', state: 'on_change_fields' } as const;
export const DAY_MINUTES = 1440;

function checkTokens(template: string, info: ModelInfo | null): void {
  for (const [, token] of template.matchAll(/\{([a-z][a-z0-9_]{0,62})\}/g)) {
    if (!info) refuse('กฎตามเวลาไม่มีเอกสาร จึงใส่ช่องข้อมูลในข้อความไม่ได้', 'A routine has no document, so its text cannot use fields');
    else if (token !== 'display_name') fieldOf(info, token!);
  }
}

function stepAction(item: RuleStep, draft: RuleDraft, info: ModelInfo | null, refs: CompileRefs): Vals {
  const say = (template: string): string => {
    checkTokens(template, info);
    return info ? `fill_text(${quote(template)}, ${quote(info.model)}, record.id)` : quote(template);
  };
  const base = { ...EMPTY_ACTION, automation_only: info !== null, model_name: info?.model ?? null };
  switch (item.type) {
    case 'todo': {
      if (!refs.activityType) return refuse('ระบบนี้ยังไม่มีงานที่ต้องทำ', 'To-dos are not installed');
      let user = 'user.id';
      if (item.user.kind === 'user') user = String(item.user.id);
      if (item.user.kind === 'field') {
        const field = info ? fieldOf(info, item.user.field) : refuse('กฎตามเวลาต้องเลือกคนรับงาน', 'Choose who gets the to-do');
        if (field.relation !== 'res.users' || field.type !== 'many2one') refuse(`ช่อง ${field.string} ไม่ใช่ผู้ใช้`, `'${field.string}' is not a user`);
        // nobody is set on the document: the person who caused it gets the to-do instead of losing it
        user = `record.${field.name} ? record.${field.name} : user.id`;
      }
      return {
        ...base, type: 'create_record', target_model: 'mail.activity',
        values_json: JSON.stringify({
          res_model: quote(info ? info.model : 'res.company'), res_id: info ? 'record.id' : String(refs.company), activity_type_id: String(refs.activityType),
          summary: say(item.summary), date_deadline: `date_add_days(today, ${item.days})`, user_id: user,
        }),
      };
    }
    case 'message':
      if (!info) return refuse('กฎตามเวลาสร้างได้เฉพาะงานที่ต้องทำ', 'A routine can only create to-dos');
      return { ...base, type: 'post_message', message: say(item.text) };
    case 'set': {
      if (!info) return refuse('กฎตามเวลาสร้างได้เฉพาะงานที่ต้องทำ', 'A routine can only create to-dos');
      const field = fieldOf(info, item.field);
      if (!canSet(info, field)) refuse(`ให้กฎแก้ช่อง ${field.string} ไม่ได้`, `A rule cannot change '${field.string}'`);
      let value: string;
      if (typeof item.value === 'object') {
        if (field.type !== 'date') refuse(`ช่อง ${field.string} ไม่ใช่วันที่`, `'${field.string}' is not a date`);
        value = `date_add_days(today, ${item.value.days})`;
      } else {
        checkValue(field, item.value);
        value = typeof item.value === 'number' ? number(item.value) : typeof item.value === 'boolean' ? String(item.value) : quote(item.value);
      }
      return { ...base, type: 'update_record', values_json: JSON.stringify({ [field.name]: value }) };
    }
    case 'email':
      if (!info) return refuse('กฎตามเวลาสร้างได้เฉพาะงานที่ต้องทำ', 'A routine can only create to-dos');
      return { ...base, type: 'mail_template', template_ref: String(item.template) };
  }
}

/** The records of a draft. Throws a readable error for what is still missing or wrong. */
export function compileDraft(key: string, draft: RuleDraft, info: ModelInfo | null, refs: CompileRefs): Compiled {
  const schedule = draft.kind === 'schedule';
  if (schedule !== (info === null)) return refuse('ยังไม่ได้เลือกเอกสาร', 'Choose a document');
  const children = draft.steps.map((item, index): Vals => ({ ...stepAction(item, draft, info, refs), key: `${key}.s${index + 1}`, name: `${draft.name} (${index + 1})` }));
  const parent: Vals = {
    ...EMPTY_ACTION, key: `${key}.run`, name: draft.name, type: 'multi', model_name: info?.model ?? null, automation_only: !schedule,
    child_keys: children.map((child) => child.key).join(','),
  };
  const rule: Vals = { key, name: draft.name, action: parent.key!, builder_json: JSON.stringify(draft) };
  if (!info) {
    const plan = draft.schedule ?? refuse('ยังไม่ได้เลือกวันเวลา', 'Choose when it runs');
    if (plan.every === 'week' && plan.weekday === undefined) refuse('ยังไม่ได้เลือกวันในสัปดาห์', 'Choose the day of the week');
    if (draft.conditions.length) refuse('กฎตามเวลาไม่มีเงื่อนไข', 'A routine has no conditions');
    return {
      target: 'ir.cron', actions: [...children, parent],
      rule: { ...rule, interval_number: 1, interval_type: plan.every === 'day' ? 'days' : 'weeks', builtin: null, user_id: refs.user },
    };
  }
  const trigger = { trigger_field_names: null as string | null, date_field: null as string | null, delay_minutes: 0 };
  let kind: string;
  if (draft.kind === 'date') {
    const date = draft.date ?? refuse('ยังไม่ได้เลือกวันที่', 'Choose the date');
    const field = fieldOf(info, date.field);
    if (!field.stored || !['date', 'datetime'].includes(field.type)) refuse(`ช่อง ${field.string} ไม่ใช่วันที่`, `'${field.string}' is not a date`);
    kind = 'on_time';
    trigger.date_field = field.name;
    trigger.delay_minutes = date.offsetDays * DAY_MINUTES;
  } else {
    const event = draft.event ?? refuse('ยังไม่ได้เลือกว่าให้เริ่มเมื่อไร', 'Choose when the rule starts');
    kind = EVENTS[event];
    if (event === 'state') trigger.trigger_field_names = info.stateField;
    if (event === 'change') {
      const field = fieldOf(info, draft.changeField ?? refuse('ยังไม่ได้เลือกช่อง', 'Choose the field'));
      if (!canWatch(field)) refuse(`ใช้ช่อง ${field.string} เริ่มกฎไม่ได้`, `'${field.string}' cannot start a rule`);
      trigger.trigger_field_names = field.name;
    }
  }
  const domain = draftDomain(draft, info);
  return {
    target: 'ir.automation', actions: [...children, parent],
    rule: {
      ...rule, model_name: info.model, trigger: kind, ...trigger, filter_pre_domain: null, filter_domain: domain.length ? JSON.stringify(domain) : null,
      run_as: 'caller', elevated_models: null,
    },
  };
}

/** Next local `time` (on `weekday`, 0 = Sunday, for a weekly plan) in `tz`, as an instant after `now`. */
export function nextRun(plan: NonNullable<RuleDraft['schedule']>, tz: string, now = new Date()): Date {
  const local = (at: Date): string => new Intl.DateTimeFormat('sv-SE', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).format(at);
  const today = Date.parse(`${local(now).slice(0, 10)}T${plan.time}:00Z`);
  for (let day = 0; day <= 8; day++) {
    const wall = new Date(today + day * 86_400_000);
    if (plan.every === 'week' && wall.getUTCDay() !== plan.weekday) continue;
    // the offset at that moment, corrected once for a clock change in between
    let at = new Date(wall.getTime());
    for (let i = 0; i < 2; i++) at = new Date(at.getTime() + wall.getTime() - Date.parse(`${local(at).replace(' ', 'T')}Z`));
    if (at > now) return at;
  }
  throw new ValidationError('Invalid schedule');
}
