import { AccessError, ValidationError, type Env } from '../contracts/index.js';
import { userTimeZone } from '../base/lang.js';
import { localClock } from '../orm/clock.js';
import type { EnvImpl } from '../orm/env.js';
import { registerExpressionHelper } from '../orm/expr-helpers.js';
import { hiddenFields } from '../security/access.js';

export const MAX_TEXT_TEMPLATE = 4000;
const MAX_RESULT = 20_000;
const TOKEN = /\{([a-z][a-z0-9_]{0,62})\}/g;

/** The field names written as `{field}` in a text template. */
function tokens(template: string): string[] { return [...new Set([...template.matchAll(TOKEN)].map((m) => m[1]!))]; }

const thaiDay = (iso: string): string => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

/**
 * Replaces `{field}` in a text by the record's value the way a person writes it: names of linked records, labels of
 * choices, 1,234.50 and 31/12/2026. Values are read with the env's own access rights; an empty value, and a field
 * the user may not see, becomes ''.
 */
export async function fillText(env: Env, template: string, model: string, id: number): Promise<string> {
  if (template.length > MAX_TEXT_TEMPLATE) throw new ValidationError('The text is too long');
  const names = tokens(template);
  if (!names.length) return template;
  const meta = (env as EnvImpl).registry.get(model);
  const known = names.filter((name) => name === 'display_name' || meta.fields.has(name));
  const missing = names.find((name) => !known.includes(name));
  if (missing) throw new ValidationError(`Unknown field '${missing}' in the text`);
  const scoped = env.withContext({ ...env.context, activeTest: false });
  const hidden = await hiddenFields(env as EnvImpl, model);
  const shown = known.filter((name) => !hidden.has(name));
  const [row] = await scoped.model(model).browse(id).read(shown.length ? shown : ['id']);
  if (!row) throw new ValidationError('The record of the text is not available');
  const words = new Map<string, string>();
  for (const name of shown) words.set(name, await word(scoped, meta.fields.get(name), row[name]));
  return template.replace(TOKEN, (_all, name: string) => words.get(name) ?? '').slice(0, MAX_RESULT);
}

type Field = NonNullable<ReturnType<ReturnType<EnvImpl['registry']['get']>['fields']['get']>>;

async function word(env: Env, field: Field | undefined, value: unknown): Promise<string> {
  if (value === null || value === undefined || value === '') return '';
  switch (field?.type) {
    case undefined: return String(value);
    case 'boolean': return value ? '✓' : '✗';
    case 'many2one': {
      if (value === false || !field.comodel) return '';
      try {
        const [linked] = await env.model(field.comodel).browse(Number(value)).read(['display_name']);
        return String(linked?.display_name ?? '');
      } catch (error) {
        // a name the user may not see stays blank; it is no reason to stop their save
        if (error instanceof AccessError) return '';
        throw error;
      }
    }
    case 'selection': {
      const options = Array.isArray(field.selection) ? field.selection : [];
      return String(options.find(([key]) => key === value)?.[1] ?? value);
    }
    case 'integer': return String(value);
    case 'float': case 'monetary': {
      const amount = Number(value);
      if (!Number.isFinite(amount)) return String(value);
      return amount.toLocaleString('en-US', { minimumFractionDigits: field.type === 'monetary' ? 2 : 0, maximumFractionDigits: 2 });
    }
    case 'date': {
      const iso = value instanceof Date ? value.toISOString() : String(value);
      return /^\d{4}-\d{2}-\d{2}/.test(iso) ? thaiDay(iso) : iso;
    }
    case 'datetime': {
      const at = value instanceof Date ? value : new Date(String(value));
      if (!Number.isFinite(at.getTime())) return String(value);
      const tz = typeof env.context.tz === 'string' && env.context.tz ? env.context.tz : await userTimeZone(env);
      const { localNow } = localClock(tz ? env.withContext({ ...env.context, tz }) : env, at);
      return `${thaiDay(localNow)} ${localNow.slice(11, 16)}`;
    }
    case 'one2many': case 'many2many': return Array.isArray(value) ? String(value.length) : '';
    case 'binary': case 'json': return '';
    default: return String(value);
  }
}

/** fill_text('เตือน {name}', 'x_sale_order', record.id): see `fillText`. */
registerExpressionHelper('fill_text', {
  resolve: async (env, args) => {
    const [template, model, id] = args;
    if (args.length !== 3 || typeof template !== 'string' || typeof model !== 'string' || typeof id !== 'number' || !(env as EnvImpl).registry.models.has(model)) {
      throw new ValidationError('Invalid fill_text arguments');
    }
    return fillText(env, template, model, id);
  },
});
