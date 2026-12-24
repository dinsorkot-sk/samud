import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { ActivityService, ButtonService, flushAutomationHistory, SchedulerService, TransitionService, type EnvImpl, type SqlDriver, type TenantHandle } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { nextRun, quote } from '../src/engine/automation/automation-draft';
import { RULE_TEMPLATES } from '../src/engine/automation/automation-templates';
import { configureBodyParsers } from '../src/engine/body-limits';
import { EngineService } from '../src/engine/engine.service';
import { PacksService } from '../src/engine/packs.service';

const TENANT = 'auto_t';
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- response bodies are read field by field in assertions
type Body = Record<string, any>;

let app: INestApplication;
let base: URL;
let handle: TenantHandle;
let company: number;
let customer: number;
let currency: number;
let admin: number;
let seller: number;
let driver: number;

const su = () => handle.env({ uid: 1 });
const as = (uid: number) => handle.env({ uid, companyIds: [company] });
const query = (text: string, params: unknown[] = []) => (handle as TenantHandle & { driver: SqlDriver }).driver.query<Record<string, unknown>>({ text, params });
const count = async (table: string) => Number((await query(`SELECT count(*) AS n FROM ${table}`))[0]!.n);

async function call(uid: number, method: string, path: string, body?: Body) {
  const response = await fetch(new URL(`/api/${path}`, base), {
    method, headers: { 'x-samud-tenant': TENANT, 'x-samud-uid': String(uid), ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : {}) as Body };
}
const get = (path: string) => call(admin, 'GET', `automation/${path}`);
const post = (path: string, body: Body) => call(admin, 'POST', `automation/${path}`, body);

const order = async (name: string, uid = 1) => (await as(uid).model('x_sale_order').create({
  x_name: name, x_partner_id: customer, x_user_id: seller, x_currency_id: currency, x_company_id: company,
})).ids[0]!;
const todosOf = async (uid: number) => (await call(uid, 'GET', 'todos')).body.todos as Body[];

const todo = (summary: string, user: Body = { kind: 'user', id: admin }) => ({ type: 'todo', summary, user, days: 0 });
const orderRule = (values: Body = {}): Body => ({
  version: 1, name: 'ตรวจใบขาย', kind: 'event', model: 'x_sale_order', event: 'state', stateValue: 'sale', match: 'all', conditions: [], steps: [todo('ตรวจ {x_name} ของ {x_partner_id}')], ...values,
});

beforeAll(async () => {
  vi.stubEnv('SAMUD_DB', 'pglite');
  vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
  vi.stubEnv('SAMUD_TENANTS', TENANT);
  vi.stubEnv('SAMUD_MODULES', 'base,mail');
  vi.stubEnv('SAMUD_DEV_AUTH', '1');
  const nest = await NestFactory.create<NestExpressApplication>(AppModule, { logger: false, abortOnError: false, bodyParser: false });
  configureBodyParsers(nest);
  app = nest;
  await app.listen(0, '127.0.0.1');
  base = new URL(await app.getUrl());
  handle = await app.get(EngineService).tenant(TENANT);
  const packs = app.get(PacksService);
  company = (await su().model('res.company').search([], { limit: 1, order: 'id' })).ids[0]!;
  for (const name of ['th_accounting', 'th_product', 'th_inventory', 'th_sales', 'th_wholesale_delivery', 'th_field_tracking']) {
    await packs.apply(handle, async () => su(), await packs.load(name), { company });
  }
  const groups = new Map((await su().model('res.groups').searchRead([], ['id', 'code'])).map((row) => [String(row.code), Number(row.id)]));
  const make = async (name: string, ...codes: string[]) => (await su().model('res.users').create({
    name, login: `${name}@auto.test`, company_id: company, company_ids: [company], group_ids: ['base.group_user', ...codes].map((code) => groups.get(code)!),
  })).ids[0]!;
  admin = await make('owner', 'base.group_system');
  seller = await make('seller', 'th_sales.user');
  driver = await make('driver', 'th_field_tracking.driver');
  customer = (await su().model('res.partner').create({ name: 'ร้านหมูทอง', company_id: company })).ids[0]!;
  currency = Number((await su().model('res.company').browse([company]).read(['currency_id']))[0]!.currency_id);
}, 480_000);

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
});

describe('draft helpers', () => {
  it('finds the next local time and writes safe literals', () => {
    const now = new Date('2026-12-24T03:00:00Z'); // Thursday 10:00 in Bangkok
    expect(nextRun({ every: 'day', time: '09:00' }, 'Asia/Bangkok', now).toISOString()).toBe('2026-12-25T02:00:00.000Z');
    expect(nextRun({ every: 'day', time: '10:01' }, 'Asia/Bangkok', now).toISOString()).toBe('2026-12-24T03:01:00.000Z');
    expect(nextRun({ every: 'week', weekday: 1, time: '00:30' }, 'Asia/Bangkok', now).toISOString()).toBe('2026-12-27T17:30:00.000Z');
    expect(nextRun({ every: 'day', time: '09:00' }, 'Europe/Berlin', new Date('2026-03-28T09:00:00Z')).toISOString()).toBe('2026-03-29T07:00:00.000Z');
    expect(quote("a'b\\\n")).toBe("'a\\'b\\\\\\n'");
  });
});

describe('who may use it', () => {
  it('is for administrators, and every user has to-dos', async () => {
    for (const path of ['meta', 'rules', 'templates', 'history', 'fields/x_sale_order', 'records/x_sale_order']) expect((await call(seller, 'GET', `automation/${path}`)).status).toBe(403);
    expect((await call(seller, 'POST', 'automation/rules', { draft: orderRule(), active: true })).status).toBe(403);
    expect((await call(seller, 'POST', 'automation/try', { draft: orderRule(), record: 1 })).status).toBe(403);
    expect((await fetch(new URL('/api/automation/rules', base))).status).toBe(401);
    expect((await call(seller, 'GET', 'todos')).body).toEqual({ todos: [] });
  });
});

describe('templates and fields', () => {
  it('offers only what is installed, and each one can be saved', async () => {
    const { body } = await get('templates?lang=th');
    const ids = (body.templates as Body[]).map((item) => item.id);
    expect(ids).toEqual(expect.arrayContaining(['big_order', 'overdue_invoice', 'failed_delivery', 'new_customer', 'low_stock', 'weekly_routine', 'quotation_follow_up']));
    expect(ids).not.toContain('urgent_ticket');
    expect(new Set(RULE_TEMPLATES.map((item) => item.id)).size).toBe(RULE_TEMPLATES.length);
    for (const item of body.templates as Body[]) {
      const saved = await post('rules', { draft: item.draft, active: true });
      expect([item.id, saved.status, saved.body.rule?.customised, saved.body.rule?.problem]).toEqual([item.id, 200, false, null]);
      expect((await call(admin, 'DELETE', `automation/rules/${saved.body.rule.id}`)).status).toBe(200);
    }
    expect(await query(`SELECT key FROM nx_automation WHERE key LIKE 'company_%' UNION SELECT key FROM nx_scheduled_job WHERE key LIKE 'company_%'`)).toEqual([]);
    expect(await su().model('ir.actions.server').searchCount([['key', '=like', 'company_%']])).toBe(0);
    // date rules need the job that looks at the clock
    expect(await query(`SELECT 1 FROM nx_scheduled_job WHERE builtin = 'automation.on_time'`)).toHaveLength(1);
  });

  it('describes documents in the words of the company and hides technical ones', async () => {
    const meta = (await get('meta')).body;
    expect(meta.models.map((item: Body) => item.model)).toEqual(expect.arrayContaining(['x_sale_order', 'x_sale_invoice', 'x_field_job']));
    expect(meta.models.some((item: Body) => /^(ir|mail)\./.test(item.model) || item.model === 'res.users')).toBe(false);
    expect(meta).toMatchObject({ todos: true, mailReady: false, me: admin });
    const fields = (await get('fields/x_sale_order')).body;
    expect(fields.stateField).toBe('x_state');
    const by = Object.fromEntries((fields.fields as Body[]).map((item) => [item.name, item]));
    expect(by.x_state.settable).toBe(false);
    expect(by.x_note?.settable ?? true).toBe(true);
    expect(by.create_uid).toBeUndefined();
    expect((await get('fields/ir.cron')).status).toBe(422);
    expect((await get(`records/x_sale_order?q=nothing-like-this`)).body.records).toEqual([]);
  });
});

describe('a rule about a document', () => {
  let id = '';

  it('gives work to the owner when an ordinary user confirms the order', async () => {
    const saved = await post('rules', { draft: orderRule({ conditions: [{ field: 'x_partner_id', op: '=', value: customer }] }), active: true });
    expect(saved.status).toBe(200);
    id = saved.body.rule.id;
    expect(saved.body.labels.records[`res.partner:${customer}`]).toBe('ร้านหมูทอง');
    const so = await order('SO-A1', seller);
    await new TransitionService(as(seller)).run('x_sale_order', [so], 'th_sales.confirm').catch(() => new ButtonService(as(seller)).execute('x_sale_order', [so], { action: 'th_sales.confirm' }));
    const mine = await todosOf(admin);
    expect(mine).toMatchObject([{ summary: 'ตรวจ SO-A1 ของ ร้านหมูทอง', model: 'x_sale_order', recordId: so, state: 'today' }]);
    expect(mine[0]!.record).toContain('SO-A1');
    expect(typeof mine[0]!.action).toBe('string');
    await flushAutomationHistory();
    const { body } = await get(`history?rule=${id}`);
    expect(body.runs).toMatchObject([{ ok: true, count: 1, user: 'seller', rule: { id }, records: [{ id: so }] }]);
    expect((await get('rules')).body.rules.find((rule: Body) => rule.id === id).lastRun).toMatchObject({ ok: true, count: 1 });
    // somebody else cannot finish it
    expect((await call(driver, 'POST', `todos/${mine[0]!.id}/done`, {})).status).not.toBe(200);
    expect((await call(admin, 'POST', `todos/${mine[0]!.id}/done`, {})).status).toBe(200);
    expect(await todosOf(admin)).toEqual([]);
  });

  it('is edited in place, drops steps that are gone, and pauses', async () => {
    const draft = orderRule({ name: 'ใหม่', steps: [{ type: 'message', text: 'ยืนยันแล้ว {x_name}' }, todo('สอง')] });
    const url = `automation/rules/${id}`;
    expect((await call(admin, 'PUT', url, { draft, active: true })).body.rule).toMatchObject({ id, name: 'ใหม่', customised: false, active: true });
    const { key } = (await call(admin, 'PUT', url, { draft: { ...draft, steps: draft.steps.slice(0, 1) }, active: true })).body.rule;
    expect((await su().model('ir.actions.server').searchRead([['key', '=like', `${key}%`]], ['key'])).map((row) => row.key).sort()).toEqual([`${key}.run`, `${key}.s1`]);
    expect((await post(`rules/${id}/active`, { active: false })).body.rule.active).toBe(false);
    expect((await query('SELECT enabled FROM nx_automation WHERE key = $1', [key]))[0]!.enabled).toBe(false);
    // changed on the advanced page: this editor would lose that change, so it refuses
    const [action] = (await su().model('ir.actions.server').search([['key', '=', `${key}.s1`]])).ids;
    await as(admin).model('ir.actions.server').browse(action!).write({ message: "'other'" });
    expect((await call(admin, 'GET', url)).body.rule.customised).toBe(true);
    expect((await call(admin, 'PUT', url, { draft, active: true })).status).toBe(409);
  });

  it('becomes a routine and back without leaving anything behind', async () => {
    const made = (await post('rules', { draft: orderRule(), active: false })).body.rule;
    const routine = { version: 1, name: 'นับสต็อก', kind: 'schedule', schedule: { every: 'day', time: '09:00' }, match: 'all', conditions: [], steps: [todo('นับสต็อก')] };
    const cron = (await call(admin, 'PUT', `automation/rules/${made.id}`, { draft: routine, active: true })).body.rule;
    expect(cron).toMatchObject({ id: expect.stringMatching(/^c/), key: made.key, customised: false });
    expect((await call(admin, 'GET', `automation/rules/${made.id}`)).status).toBe(404);
    const due = new Date(Date.parse(cron.nextRun) + 60_000);
    await new SchedulerService(su()).runDue(new Map(), 50, due);
    const mine = await todosOf(admin);
    expect(mine).toMatchObject([{ summary: 'นับสต็อก', record: null, action: null }]);
    await call(admin, 'POST', `todos/${mine[0]!.id}/done`, {});
    expect((await call(admin, 'DELETE', `automation/rules/${cron.id}`)).status).toBe(200);
  });

  it('refuses what cannot work', async () => {
    const bad = async (values: Body, status = 422) => expect((await post('rules', { draft: orderRule(values), active: true })).status, JSON.stringify(values)).toBe(status);
    await bad({ model: 'res.users', stateValue: 'x' });
    await bad({ stateValue: 'nope' });
    await bad({ conditions: [{ field: 'x_missing', op: '=', value: 1 }] });
    await bad({ conditions: [{ field: 'x_partner_id', op: '=', value: 999_999 }] });
    await bad({ steps: [todo('{x_missing}')] });
    await bad({ steps: [todo('x', { kind: 'user', id: 999_999 })] });
    await bad({ steps: [{ type: 'set', field: 'x_state', value: 'sale' }] });
    await bad({ steps: [{ type: 'email', template: 999_999 }] });
    const watched = (await get('fields/x_sale_order')).body.fields as Body[];
    const computed = watched.find((field) => !field.watchable && field.operators.length)!;
    await bad({ event: 'change', stateValue: undefined, changeField: computed.name });
    await bad({ steps: [] }, 400);
    await bad({ name: '' }, 400);
  });
});

describe('a person who can only read the document', () => {
  it('still sets off the rule, and gains no other right', async () => {
    const made = (await post('rules', { draft: orderRule({
      name: 'ส่งไม่สำเร็จ', model: 'x_field_job', stateValue: 'failed', steps: [todo('ติดต่อ {x_title}: {x_fail_reason}'), { type: 'message', text: 'แจ้งแล้ว' }],
    }), active: true })).body.rule;
    expect((await call(driver, 'POST', 'field/notice', { accepted: true })).status).toBe(200);
    const [job] = (await call(admin, 'POST', 'field/jobs', { title: 'ร้านทดสอบ', driverId: driver })).body.ids as number[];
    await expect(new ActivityService(as(driver)).schedule('x_field_job', job!, { summary: 'x' })).rejects.toThrow();
    const values = { res_model: 'x_field_job', res_id: job!, activity_type_id: 1, summary: 'x', date_deadline: '2026-12-24', user_id: driver };
    await expect(as(driver).model('mail.activity').create(values)).rejects.toThrow();
    const ruled = (key: string) => (as(driver) as EnvImpl).withAutomation(key).model('mail.activity').create(values);
    await expect(ruled('th_sales.some_rule')).rejects.toThrow();
    await su().model('mail.activity').browse([...(await ruled('company_x')).ids]).unlink();
    expect((await call(driver, 'POST', 'field/depart', { ids: [job] })).status).toBe(200);
    const failed = await call(driver, 'POST', `field/jobs/${job}/fail`, { reason: 'ร้านปิด' });
    expect(failed.status).toBe(200);
    const mine = await todosOf(admin);
    expect(mine).toMatchObject([{ summary: 'ติดต่อ ร้านทดสอบ: ร้านปิด' }]);
    await call(admin, 'POST', `todos/${mine[0]!.id}/done`, {});
    await call(admin, 'DELETE', `automation/rules/${made.id}`);
  });
});

describe('a to-do about a document its assignee cannot open', () => {
  it('is announced by the try-out and can still be finished', async () => {
    const draft = orderRule({ event: 'write', stateValue: undefined, steps: [todo('ดูใบขาย', { kind: 'user', id: driver })] });
    const id = await order('SO-BLIND');
    expect((await post('try', { draft, record: id })).body.effects).toMatchObject([{ ok: true, blind: true }]);
    expect((await post('try', { draft: { ...draft, steps: [todo('ดูใบขาย', { kind: 'user', id: seller })] }, record: id })).body.effects[0].blind).toBeUndefined();
    const { rule } = (await post('rules', { draft, active: true })).body;
    await as(seller).model('x_sale_order').browse(id).write({ x_name: 'SO-BLIND-2' });
    const mine = await todosOf(driver);
    expect(mine).toMatchObject([{ summary: 'ดูใบขาย', record: null, action: null }]);
    expect((await call(driver, 'POST', `todos/${mine[0]!.id}/done`, {})).status).toBe(200);
    expect(await todosOf(driver)).toEqual([]);
    // only the assignee may: somebody else who cannot open the document is still refused
    const theirs = await new ActivityService(as(admin)).schedule('x_sale_order', id, { summary: 'ของคนขาย', userId: seller });
    expect((await call(driver, 'POST', `todos/${theirs}/done`, {})).status).not.toBe(200);
    expect((await call(seller, 'POST', `todos/${theirs}/done`, {})).status).toBe(200);
    await call(admin, 'DELETE', `automation/rules/${rule.id}`);
  });

  it('of another company is on the same list', async () => {
    const other = (await su().model('res.company').create({ name: 'Second' })).ids[0]!;
    await su().model('res.users').browse(seller).write({ company_ids: [company, other] });
    const id = await order('SO-FIRST');
    await new ActivityService(as(admin)).schedule('x_sale_order', id, { summary: 'ข้ามบริษัท', userId: seller });
    const list = (await call(seller, 'GET', `todos?company=${other}`)).body.todos as Body[];
    expect(list).toMatchObject([{ summary: 'ข้ามบริษัท', record: 'SO-FIRST', action: null }]);
    expect((await call(seller, 'POST', `todos/${list[0]!.id}/done`, { company: other })).status).toBe(200);
  });
});

describe('history pages', () => {
  it('follow the time of the last failure', async () => {
    await query(`INSERT INTO nx_automation_run(rule, record_ids, record_count, ok, uid, system, created_at)
      SELECT 'company_pages', '[]', 0, false, 1, false, now() - n * interval '1 minute' FROM generate_series(1, 70) n`);
    await query(`UPDATE nx_automation_run SET created_at = now() + interval '1 minute' WHERE id = (SELECT min(id) + 65 FROM nx_automation_run WHERE rule = 'company_pages')`);
    const seen: Body[] = [];
    let next: string | null = null;
    do {
      const { body } = await get(`history?status=failed${next ? `&before=${next}` : ''}`);
      seen.push(...body.runs as Body[]);
      next = body.next as string | null;
    } while (next);
    const times = seen.map((run) => String(run.at));
    expect(times).toEqual([...times].sort().reverse());
    expect(new Set(seen.map((run) => run.id)).size).toBe(seen.length);
    expect(seen.filter((run) => run.key === 'company_pages')).toHaveLength(70);
    await query(`DELETE FROM nx_automation_run WHERE rule = 'company_pages'`);
  });
});

describe('unpaid invoices', () => {
  it('match while money is open on the receivable line', async () => {
    const accounts = Object.fromEntries((await su().model('x_account').searchRead([['x_company_id', '=', company]], ['x_code'])).map((row) => [row.x_code as string, row.id as number]));
    const line = (role: string | null, account: string, amount: number) => ({ op: 'create' as const, values: {
      x_name: account, x_account_id: accounts[account], ...(role ? { x_role: role } : {}), x_partner_id: customer, x_debit: Math.max(amount, 0), x_credit: Math.max(-amount, 0),
      x_currency_id: currency, x_company_currency_id: currency, x_company_id: company, x_amount_currency: amount,
    } });
    const env = su();
    const move = async (values: Body, lines: Body[]) => {
      const [id] = (await env.model('x_move').create({ x_company_id: company, x_currency_id: currency, x_company_currency_id: currency, ...values, x_line_ids: lines } as never)).ids;
      await new ButtonService(env).execute('x_move', [id!], { action: 'th_accounting.move_post' });
      return id!;
    };
    const bill = await move({ x_move_type: 'out_invoice', x_partner_id: customer, x_date: '2026-07-10', x_vat_rate: 7 }, [line('receivable', '1120', 1070), line('base', '4100', -1000), line('vat', '2150', -70)]);
    const [invoice] = (await env.model('x_sale_invoice').create({ x_name: 'INV-A', x_order_id: await order('SO-INV'), x_partner_id: customer, x_currency_id: currency, x_company_id: company, x_move_id: bill })).ids;
    const unpaid = async (value: boolean) => (await post('try', { record: invoice, draft: orderRule({
      kind: 'date', event: undefined, stateValue: undefined, model: 'x_sale_invoice', date: { field: 'x_date', offsetDays: 30 }, conditions: [{ field: 'unpaid', op: '=', value }],
    }) })).body;
    expect(await unpaid(true)).toMatchObject({ matched: true, checks: [{ ok: true }], effects: [{ type: 'todo', ok: true }] });
    expect(await unpaid(false)).toMatchObject({ matched: false, effects: [] });
    const [misc] = (await env.model('x_journal').search([['x_code', '=', 'MISC'], ['x_company_id', '=', company]])).ids;
    const paid = await move({ x_move_type: 'entry', x_journal_id: misc, x_date: '2026-07-15' }, [line(null, '1110', 1070), line('receivable', '1120', -1070)]);
    const open = async (id: number) => (await env.model('x_move_line').search([['x_move_id', '=', id], ['x_role', '=', 'receivable']])).ids[0]!;
    await new ButtonService(env).execute('x_move_line', [await open(bill), await open(paid)], { action: 'th_accounting.reconcile' });
    expect((await unpaid(true)).matched).toBe(false);
    expect((await unpaid(false)).matched).toBe(true);
  });
});

describe('trying a rule', () => {
  it('shows what would happen and leaves nothing', async () => {
    const so = await order('SO-TRY');
    const tables = ['mail_activity', 'mail_message', 'ir_actions_server', 'nx_automation_run', 'nx_audit_log'];
    const before = await Promise.all(tables.map(count));
    const draft = orderRule({ event: 'create', stateValue: undefined, conditions: [{ field: 'x_state', op: '=', value: 'draft' }], steps: [
      todo('ดู {x_name}', { kind: 'field', field: 'x_user_id' }), { type: 'message', text: 'สวัสดี {x_partner_id}' }, { type: 'set', field: 'x_date', value: { days: 1 } },
    ] });
    const { status, body } = await post('try', { draft, record: so });
    expect(status).toBe(200);
    expect(body).toMatchObject({
      matched: true, checks: [{ ok: true }], recent: { days: 30 },
      effects: [{ type: 'todo', ok: true, summary: 'ดู SO-TRY', user: 'seller' }, { type: 'message', ok: true, text: 'สวัสดี ร้านหมูทอง' }, { type: 'set', ok: true }],
    });
    expect(body.effects[2].after).not.toBe(body.effects[2].before);
    expect(body.recent.count).toBeGreaterThan(0);
    await flushAutomationHistory();
    expect(await Promise.all(tables.map(count))).toEqual(before);
    const waits = (await post('try', { draft: orderRule(), record: so })).body;
    expect(waits).toMatchObject({ matched: false, state: { ok: false }, effects: [] });
    expect((await post('try', { draft, record: 999_999 })).status).toBe(404);
  });
});

describe('system rules', () => {
  it('are listed apart, need a confirmation to stop, and cannot be deleted', async () => {
    const { rules } = (await get('rules')).body as { rules: Body[] };
    const system = rules.filter((rule) => rule.kind === 'system');
    expect(system.length).toBeGreaterThan(20);
    const rule = system.find((item) => item.active)!;
    expect((await post(`rules/${rule.id}/active`, { active: false })).status).toBe(409);
    expect((await call(admin, 'DELETE', `automation/rules/${rule.id}`)).status).toBe(403);
    expect((await post(`rules/${rule.id}/active`, { active: false, confirm: true })).body.rule.active).toBe(false);
    expect((await query(`SELECT event, uid FROM nx_audit_log WHERE event LIKE 'system_rule%'`))).toEqual([{ event: 'system_rule_off', uid: admin }]);
    expect((await post(`rules/${rule.id}/active`, { active: true })).body.rule.active).toBe(true);
  });
});
