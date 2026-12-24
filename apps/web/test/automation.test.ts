import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { enMessages } from '../app/locales/en';
import { thMessages } from '../app/locales/th';
import {
  blankDraft, cleanDraft, conditionParts, draftProblem, operatorKey, phrase, plain, runMoment, sentence, showTokens, storeTokens, tokenLabels, triggerParts,
  type RuleDraft, type RuleField, type RuleLabels, type SentenceKey, type Words,
} from '../app/utils/automation';
import { systemRule } from '../app/utils/systemRules';

const field = (name: string, type: string, label: string, more: Partial<RuleField> = {}): RuleField => ({ name, type, string: label, operators: ['='], settable: true, watchable: true, ...more });
const labels: RuleLabels = {
  models: { x_sale_order: 'Sales Order' }, states: { x_sale_order: 'x_state' },
  fields: { x_sale_order: {
    x_state: field('x_state', 'selection', 'สถานะ', { selection: [['draft', 'ร่าง'], ['sale', 'ยืนยันแล้ว']] }),
    x_total: field('x_total', 'float', 'ยอดรวม'), x_date: field('x_date', 'date', 'วันที่'), x_partner: field('x_partner', 'many2one', 'ลูกค้า', { relation: 'res.partner' }), x_hot: field('x_hot', 'boolean', 'ด่วน'),
  } },
  records: { 'res.users:7': 'สมชาย', 'res.partner:3': 'ร้านเอ' },
};
const words = (locale: 'th' | 'en'): Words => ({
  locale, labels, documentLabel: () => (locale === 'th' ? 'ใบสั่งขาย' : 'sales order'),
  say: (key: SentenceKey) => key.split('.').reduce<unknown>((at, part) => (at as Record<string, unknown>)[part], (locale === 'th' ? thMessages : enMessages).automation.say) as string,
});
const order: RuleDraft = {
  version: 1, name: 'ใบใหญ่', kind: 'event', model: 'x_sale_order', event: 'state', stateValue: 'sale', match: 'all',
  conditions: [{ field: 'x_total', op: '>=', value: 50_000 }, { field: 'x_partner', op: '=', value: 3 }],
  steps: [{ type: 'todo', summary: 'ตรวจ', user: { kind: 'user', id: 7 }, days: 0 }, { type: 'message', text: 'ok' }],
};

describe('rule sentences', () => {
  it('reads as one Thai sentence', () => {
    expect(plain(sentence(order, words('th')))).toBe('เมื่อใบสั่งขายเปลี่ยนเป็น ยืนยันแล้ว ถ้ายอดรวมตั้งแต่ 50,000 ขึ้นไป และลูกค้าเป็น ร้านเอ ให้สร้างงานให้ สมชาย และเขียนข้อความในเอกสาร');
  });
  it('reads as one English sentence', () => {
    expect(plain(sentence({ ...order, conditions: order.conditions.slice(0, 1), steps: order.steps.slice(0, 1) }, words('en')))).toBe('When a sales order becomes ยืนยันแล้ว, if ยอดรวม is at least 50,000, then create a to-do for สมชาย');
  });
  it('joins "any" conditions with or, and names dates, ticks and payment', () => {
    const text = plain(sentence({ ...order, match: 'any', conditions: [{ field: 'x_hot', op: '=', value: true }, { field: 'unpaid', op: '=', value: true }, { field: 'x_date', op: '>', value: '2026-12-01' }] }, words('th')));
    expect(text).toContain('ถ้าด่วนถูกติ๊กไว้ หรือยังรับเงินไม่ครบ หรือวันที่หลัง 1 ธ.ค. 2569');
  });
  it('describes date and schedule rules', () => {
    const date = (offsetDays: number) => plain(sentence({ ...order, kind: 'date', date: { field: 'x_date', offsetDays }, conditions: [], steps: [] }, words('th')));
    expect([date(3), date(0), date(-2)]).toEqual(['เมื่อผ่านวันที่ของใบสั่งขายไป 3 วัน', 'เมื่อถึงวันที่ของใบสั่งขาย', 'ก่อนถึงวันที่ของใบสั่งขาย 2 วัน']);
    expect(plain(sentence({ ...order, kind: 'schedule', schedule: { every: 'week', weekday: 0, time: '09:00' }, steps: [] }, words('th')))).toBe('ทุกวันอาทิตย์ เวลา 09:00 น.');
  });
  it('shows a gap for what is not chosen yet', () => {
    expect(plain(sentence(blankDraft('x'), words('th')))).toBe('เมื่อมี…ใหม่');
    expect(plain(conditionParts({ field: 'x_total', op: '>' }, 'x_sale_order', words('th')))).toBe('ยอดรวมมากกว่า …');
  });
  it('describes rules without a draft', () => {
    expect(plain(triggerParts({ trigger: 'on_change_fields', model: 'x_sale_order', watched: ['x_total', 'x_date'] }, words('th')))).toBe('เมื่อยอดรวม, วันที่ในใบสั่งขายถูกแก้');
    expect(plain(triggerParts({ trigger: 'on_unlink', model: 'x_sale_order', watched: [] }, words('th')))).toBe('เมื่อลบใบสั่งขาย');
  });
  it('keeps unknown tokens and never fills a value twice', () => {
    expect(phrase('{a} {b}', { a: '{b}' })).toEqual([{ text: '{b}', strong: true }, { text: ' {b}' }]);
  });
  it('has every operator word in both languages', () => {
    for (const type of ['float', 'date']) for (const op of ['=', '!=', '>', '>=', '<', '<=', 'contains', 'set', 'unset'] as const) {
      const key = operatorKey(op, type);
      for (const locale of ['th', 'en'] as const) {
        expect(words(locale).say(key)).toContain('{field}');
        expect((locale === 'th' ? thMessages : enMessages).automation.ops).toHaveProperty(key.slice(3));
      }
    }
  });
});

describe('fields in a text', () => {
  const map = tokenLabels([field('x_name', 'char', 'เลขที่'), field('x_other', 'char', 'เลขที่'), field('x_odd', 'char', 'ก{ข}')], 'ชื่อเอกสาร');
  it('goes to labels and back unchanged', () => {
    const stored = 'ดู {x_name} กับ {x_other} {x_odd} {display_name} {unknown}';
    expect(showTokens(stored, map)).toBe('ดู {เลขที่} กับ {เลขที่ (x_other)} {กข} {ชื่อเอกสาร} {unknown}');
    expect(storeTokens(showTokens(stored, map), map)).toBe(stored);
  });
});

describe('drafts', () => {
  it('names the first thing missing', () => {
    expect(draftProblem(blankDraft('x'))).toBe('model');
    expect(draftProblem(order)).toBeNull();
    expect(draftProblem({ ...order, stateValue: undefined })).toBe('state');
    expect(draftProblem({ ...order, conditions: [{ field: 'x_total', op: '>' }] })).toBe('condition');
    expect(draftProblem({ ...order, conditions: [{ field: 'x_total', op: 'set' }, { field: 'x_total', op: '=', value: 0 }] })).toBeNull();
    expect(draftProblem({ ...order, steps: [] })).toBe('noSteps');
    expect(draftProblem({ ...order, steps: [{ type: 'todo', summary: 'a', user: { kind: 'actor' }, days: NaN }] })).toBe('todoDays');
    expect(draftProblem({ ...order, steps: [{ type: 'set', field: 'x_hot', value: false }] })).toBeNull();
  });
  it('sends only what the kind of rule uses', () => {
    const mixed: RuleDraft = { ...order, changeField: 'x_total', date: { field: 'x_date', offsetDays: 1 }, schedule: { every: 'day', weekday: 2, time: '08:00' } };
    expect(Object.keys(cleanDraft(mixed)).sort()).toEqual(['conditions', 'event', 'kind', 'match', 'model', 'name', 'stateValue', 'steps', 'version']);
    expect(cleanDraft({ ...mixed, kind: 'schedule' })).toMatchObject({ schedule: { every: 'day', time: '08:00' }, conditions: [] });
    expect(cleanDraft({ ...mixed, kind: 'schedule' })).not.toHaveProperty('model');
  });
});

it('tells today from yesterday', () => {
  const now = new Date(2026, 11, 24, 8);
  expect(runMoment(new Date(2026, 11, 24, 7, 5).toISOString(), now, 'th')).toMatchObject({ day: 'today', time: '07:05' });
  expect(runMoment(new Date(2026, 11, 23, 23, 59).toISOString(), now, 'th').day).toBe('yesterday');
});

it('names every rule the packs ship, in both languages', () => {
  const packs = join(__dirname, '..', '..', 'api', 'packs');
  const keys = new Set<string>();
  for (const file of readdirSync(packs).filter((name) => name.endsWith('.json'))) {
    const pack = JSON.parse(readFileSync(join(packs, file), 'utf8')) as { steps?: Array<{ record?: { model: string; values?: { key?: string } } }> };
    for (const step of pack.steps ?? []) if (step.record?.model === 'ir.automation' && step.record.values?.key) keys.add(step.record.values.key);
  }
  expect(keys.size).toBeGreaterThan(50);
  expect([...keys].filter((key) => !/[\u0E00-\u0E7F]/.test(systemRule(key, 'th')?.name ?? '') || !systemRule(key, 'en')?.name)).toEqual([]);
});
