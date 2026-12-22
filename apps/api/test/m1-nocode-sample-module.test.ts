/**
 * M1 End-to-End No-Code Sample Module Proof (Issue #32):
 * Builds a complete "Expense Claim" module (x_expense_claim + x_expense_line) using ONLY
 * generic engine / Studio HTTP endpoints:
 *   - Studio models, fields (char, text, selection, float, monetary, many2one, one2many,
 *     required, defaultExpr, stored & non-stored computeExpr, tracking), recName, mixins
 *   - Studio expressions (onchange, constraints)
 *   - Access controls & record rules (ir.model.access, ir.rule)
 *   - Sequence, server actions, automation, guarded/group-scoped buttons
 *   - Views (list, form, search) & menus / window actions
 *   - End-to-end CRUD, workflow execution, and permission verification as non-admin users
 */
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/engine/auth.service';
import { EngineService } from '../src/engine/engine.service';

const TENANT = 'm1expense';
const CLAIM = 'x_expense_claim';
const LINE = 'x_expense_line';

const PASSWORDS = {
  admin: 'm1exp-admin-password-unique',
  alice: 'm1exp-alice-password-unique',
  bob: 'm1exp-bob-password-unique',
  carol: 'm1exp-carol-password-unique',
  dave: 'm1exp-dave-password-unique',
};

type Json = Record<string, unknown>;
interface Res { status: number; body: Json }
interface MenuNode { xmlId: string; name: string; action?: string; sequence: number; slug: string; children: MenuNode[] }

let app: INestApplication;
let base: URL;
const tokens: Record<string, string> = {};
const ids: Record<string, number> = {};

async function call(method: 'GET' | 'POST', path: string, body?: unknown, token?: string): Promise<Res> {
  const response = await fetch(new URL(`/api/${path}`, base), {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let parsed: Json = {};
  if (text) {
    try { parsed = JSON.parse(text) as Json; } catch { parsed = { raw: text.slice(0, 200) }; }
  }
  return { status: response.status, body: parsed };
}

const get = (path: string, token = tokens.admin!) => call('GET', path, undefined, token);
const post = (path: string, body: unknown, token = tokens.admin!) => call('POST', path, body, token);

function expectStatus(res: Res, status = 200): Json {
  if (res.status !== status) {
    throw new Error(`expected HTTP ${status}, got ${res.status}: ${JSON.stringify(res.body).slice(0, 600)}`);
  }
  return res.body;
}

async function ok(path: string, body?: unknown, token = tokens.admin!): Promise<Json> {
  return expectStatus(await (body === undefined ? get(path, token) : post(path, body, token)));
}

async function create(model: string, values: Json, token = tokens.admin!): Promise<number> {
  return ((await ok(`model/${model}/create`, { values }, token)).ids as number[])[0]!;
}

async function read(model: string, id: number, fields: string[], token = tokens.admin!): Promise<Json> {
  return ((await ok(`model/${model}/read`, { ids: [id], fields }, token)).records as Json[])[0]!;
}

async function searchRead(model: string, domain: unknown[], fields: string[], token = tokens.admin!): Promise<Json[]> {
  return (await ok(`model/${model}/search_read`, { domain, fields }, token)).records as Json[];
}

async function studioField(model: string, name: string, def: Json): Promise<void> {
  await ok('studio/field', { model, name, ...def });
}

async function login(user: string, password: string): Promise<string> {
  return expectStatus(await post('auth/login', { tenant: TENANT, login: user, password }, '')).accessToken as string;
}

const flatMenus = (menus: MenuNode[]): MenuNode[] => menus.flatMap((m) => [m, ...flatMenus(m.children)]);
const year = () => new Date().toISOString().slice(0, 4);

beforeAll(async () => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
  vi.stubEnv('SAMUD_TENANTS', TENANT);
  vi.stubEnv('SAMUD_MODULES', 'base,mail');

  app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  await app.listen(0, '127.0.0.1');
  base = new URL(await app.getUrl());
  await app.get(EngineService).tenant(TENANT);

  // Test-harness-only step: provision initial admin password, then configure everything via HTTP
  await app.get(AuthService).provisionPassword(TENANT, 'admin', PASSWORDS.admin);
  tokens.admin = await login('admin', PASSWORDS.admin);
}, 120_000);

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
});

describe('M1 end-to-end no-code Expense Claim module', { timeout: 120_000 }, () => {
  it('provisions companies, custom groups and users via generic model API', async () => {
    const [companyA] = await searchRead('res.company', [], ['id', 'currency_id']);
    ids.companyA = companyA!.id as number;
    ids.currencyId = (Array.isArray(companyA!.currency_id) ? companyA!.currency_id[0] : companyA!.currency_id) as number;
    ids.companyB = await create('res.company', { name: 'Expense Branch B' });

    const group = async (code: string) => (await searchRead('res.groups', [['code', '=', code]], ['id']))[0]!.id as number;
    ids.groupBaseUser = await group('base.group_user');
    ids.groupExpUser = await create('res.groups', { name: 'Expense / Employee', code: 'x_expense.group_user' });
    ids.groupExpManager = await create('res.groups', {
      name: 'Expense / Manager',
      code: 'x_expense.group_manager',
      implied_ids: [{ op: 'set', ids: [ids.groupExpUser] }],
    });

    const auth = app.get(AuthService);
    const makeUser = async (name: string, userLogin: string, companyIds: number[], groupIds: number[]) => {
      const uid = await create('res.users', {
        name,
        login: userLogin,
        company_id: companyIds[0],
        company_ids: [{ op: 'set', ids: companyIds }],
        group_ids: [{ op: 'set', ids: groupIds }],
      });
      await auth.provisionPassword(TENANT, userLogin, PASSWORDS[userLogin as keyof typeof PASSWORDS]);
      tokens[userLogin] = await login(userLogin, PASSWORDS[userLogin as keyof typeof PASSWORDS]);
      return uid;
    };

    ids.alice = await makeUser('Alice Employee', 'alice', [ids.companyA], [ids.groupBaseUser, ids.groupExpUser]);
    ids.bob = await makeUser('Bob Employee', 'bob', [ids.companyA], [ids.groupBaseUser, ids.groupExpUser]);
    ids.carol = await makeUser('Carol Manager', 'carol', [ids.companyA, ids.companyB], [ids.groupBaseUser, ids.groupExpManager]);
    ids.dave = await makeUser('Dave Plain', 'dave', [ids.companyA], [ids.groupBaseUser]);
  });

  it('creates custom models, fields, computed expressions, constraints and onchange via Studio API', async () => {
    await ok('studio/model', { name: CLAIM, description: 'Expense Claim' });
    await ok('studio/model', { name: LINE, description: 'Expense Line' });
    await ok('studio/mixin/attach', { model: CLAIM, mixin: 'mail.thread' });

    // Expense Claim header fields
    await studioField(CLAIM, 'x_name', { type: 'char', label: 'Reference', defaultExpr: "sequence_next('x_expense.claim')" });
    await studioField(CLAIM, 'x_title', { type: 'char', label: 'Purpose', required: true });
    await ok('studio/rec-name', { model: CLAIM, field: 'x_title' });

    await studioField(CLAIM, 'x_employee_id', { type: 'many2one', comodel: 'res.users', label: 'Employee', required: true, defaultExpr: 'user.id' });
    await studioField(CLAIM, 'x_company_id', { type: 'many2one', comodel: 'res.company', label: 'Company', required: true, defaultExpr: 'company.id' });
    await studioField(CLAIM, 'x_currency_id', { type: 'many2one', comodel: 'res.currency', label: 'Currency', required: true });
    await studioField(CLAIM, 'x_category', {
      type: 'selection',
      label: 'Category',
      required: true,
      default: 'travel',
      selection: [['travel', 'Travel'], ['meals', 'Meals'], ['equipment', 'Equipment'], ['other', 'Other']],
    });
    await studioField(CLAIM, 'x_state', {
      type: 'selection',
      label: 'Status',
      tracking: true,
      default: 'draft',
      selection: [['draft', 'Draft'], ['submitted', 'Submitted'], ['approved', 'Approved'], ['rejected', 'Rejected']],
    });
    await studioField(CLAIM, 'x_approved_by', { type: 'many2one', comodel: 'res.users', label: 'Approved By' });
    await studioField(CLAIM, 'x_notes', { type: 'text', label: 'Notes' });

    // Expense Line fields
    await studioField(LINE, 'x_claim_id', { type: 'many2one', comodel: CLAIM, label: 'Expense Claim', required: true, ondelete: 'cascade' });
    await studioField(LINE, 'x_description', { type: 'char', label: 'Description', required: true });
    await studioField(LINE, 'x_qty', { type: 'float', label: 'Quantity', required: true, default: 1 });
    await studioField(LINE, 'x_unit_price', { type: 'float', label: 'Unit Price', required: true });
    await studioField(LINE, 'x_subtotal', {
      type: 'float',
      label: 'Subtotal',
      store: true,
      computeExpr: 'round((x_qty or 0) * (x_unit_price or 0), 2)',
    });

    // One2many on header + non-stored o2m sum compute on monetary field
    await studioField(CLAIM, 'x_line_ids', { type: 'one2many', comodel: LINE, inverseName: 'x_claim_id', label: 'Expense Lines' });
    await studioField(CLAIM, 'x_total_amount', {
      type: 'monetary',
      currencyField: 'x_currency_id',
      label: 'Total Amount',
      computeExpr: "round(x_line_ids.sum('x_subtotal'), 2)",
    });

    // Model-level onchange & constraints via studio/expressions
    await ok('studio/expressions', {
      model: CLAIM,
      onchange: {
        x_category: "[['x_notes', x_category == 'travel' ? 'Attach boarding pass or ticket' : 'Attach itemized receipt']]",
      },
    });
    await ok('studio/expressions', {
      model: LINE,
      constraints: [
        { name: 'x_positive_qty', expression: '(x_qty or 0) > 0', fields: ['x_qty'], message: 'Quantity must be greater than zero' },
        { name: 'x_non_negative_price', expression: '(x_unit_price or 0) >= 0', fields: ['x_unit_price'], message: 'Unit price cannot be negative' },
      ],
    });
  });

  it('configures access controls (ir.model.access) and record rules (ir.rule)', async () => {
    for (const model of [CLAIM, LINE]) {
      await create('ir.model.access', {
        name: `${model} employee`,
        model_name: model,
        group_id: ids.groupExpUser,
        perm_read: true,
        perm_write: true,
        perm_create: true,
        perm_unlink: true,
      });
      await create('ir.model.access', {
        name: `${model} manager`,
        model_name: model,
        group_id: ids.groupExpManager,
        perm_read: true,
        perm_write: true,
        perm_create: true,
        perm_unlink: true,
      });
    }

    // Employees see/edit only their own claims & lines; managers see all within allowed companies
    await create('ir.rule', {
      name: 'Own expense claims',
      model_name: CLAIM,
      group_ids: [{ op: 'set', ids: [ids.groupExpUser] }],
      domain_force: JSON.stringify([['x_employee_id', '=', { $ctx: 'uid' }]]),
    });
    await create('ir.rule', {
      name: 'All expense claims for managers',
      model_name: CLAIM,
      group_ids: [{ op: 'set', ids: [ids.groupExpManager] }],
      domain_force: '[]',
    });
    await create('ir.rule', {
      name: 'Expense claim company isolation',
      model_name: CLAIM,
      domain_force: "[['x_company_id', 'in', companyIds]]",
    });

    await create('ir.rule', {
      name: 'Own expense lines',
      model_name: LINE,
      group_ids: [{ op: 'set', ids: [ids.groupExpUser] }],
      domain_force: JSON.stringify([['x_claim_id.x_employee_id', '=', { $ctx: 'uid' }]]),
    });
    await create('ir.rule', {
      name: 'All expense lines for managers',
      model_name: LINE,
      group_ids: [{ op: 'set', ids: [ids.groupExpManager] }],
      domain_force: '[]',
    });
  });

  it('configures sequence, defaults, server actions, automation, buttons, views and menus', async () => {
    await create('ir.default', {
      model_name: CLAIM,
      field_name: 'x_currency_id',
      value_json: JSON.stringify(ids.currencyId),
    });
    await create('ir.sequence', {
      name: 'Expense Claims',
      code: 'x_expense.claim',
      prefix: 'EXP/%(year)s/',
      padding: 4,
      use_date_range: true,
      date_range_period: 'year',
    });

    // Server actions
    await create('ir.actions.server', {
      key: 'x_exp.submit',
      name: 'Submit',
      model_name: CLAIM,
      type: 'update_record',
      values_json: JSON.stringify({ x_state: "'submitted'" }),
    });
    await create('ir.actions.server', {
      key: 'x_exp.approve_set',
      name: 'Set Approved',
      model_name: CLAIM,
      type: 'update_record',
      values_json: JSON.stringify({ x_state: "'approved'", x_approved_by: 'user.id' }),
    });
    await create('ir.actions.server', {
      key: 'x_exp.approve_note',
      name: 'Approval Note',
      model_name: CLAIM,
      type: 'post_message',
      message: "'Expense claim approved.'",
    });
    await create('ir.actions.server', {
      key: 'x_exp.approve',
      name: 'Approve',
      model_name: CLAIM,
      type: 'multi',
      child_keys: 'x_exp.approve_set,x_exp.approve_note',
    });
    await create('ir.actions.server', {
      key: 'x_exp.reject',
      name: 'Reject',
      model_name: CLAIM,
      type: 'update_record',
      values_json: JSON.stringify({ x_state: "'rejected'" }),
    });
    await create('ir.actions.server', {
      key: 'x_exp.reset_draft',
      name: 'Reset to Draft',
      model_name: CLAIM,
      type: 'update_record',
      values_json: JSON.stringify({ x_state: "'draft'", x_approved_by: 'null' }),
    });
    await create('ir.actions.server', {
      key: 'x_exp.auto_created_note',
      name: 'Log Creation Note',
      model_name: CLAIM,
      type: 'post_message',
      message: "'Expense claim created: ' + x_title",
    });

    // Automation: post chatter note when a claim is created
    await create('ir.automation', {
      key: 'x_exp.on_claim_create',
      model_name: CLAIM,
      trigger: 'on_create',
      action: 'x_exp.auto_created_note',
    });

    // Guarded buttons (group access is enforced via the form view button `groups` attribute)
    await create('ir.button', {
      name: 'Submit',
      model_name: CLAIM,
      action: 'x_exp.submit',
      guard: "x_state == 'draft'",
    });
    await create('ir.button', {
      name: 'Approve',
      model_name: CLAIM,
      action: 'x_exp.approve',
      guard: "x_state == 'submitted'",
    });
    await create('ir.button', {
      name: 'Reject',
      model_name: CLAIM,
      action: 'x_exp.reject',
      guard: "x_state == 'submitted'",
    });
    await create('ir.button', {
      name: 'Reset to Draft',
      model_name: CLAIM,
      action: 'x_exp.reset_draft',
      guard: "x_state == 'rejected'",
    });

    // Views (list, form, search)
    await ok('studio/view', {
      model: CLAIM,
      name: 'x_expense_claim_list',
      type: 'list',
      arch: {
        tag: 'list',
        children: [
          { tag: 'field', attrs: { name: 'x_name' } },
          { tag: 'field', attrs: { name: 'x_title' } },
          { tag: 'field', attrs: { name: 'x_employee_id' } },
          { tag: 'field', attrs: { name: 'x_category' } },
          { tag: 'field', attrs: { name: 'x_total_amount' } },
          { tag: 'field', attrs: { name: 'x_state' } },
        ],
      },
    });

    await ok('studio/view', {
      model: CLAIM,
      name: 'x_expense_claim_form',
      type: 'form',
      arch: {
        tag: 'form',
        children: [
          {
            tag: 'group',
            attrs: { name: 'actions' },
            children: [
              { tag: 'button', attrs: { name: 'x_exp.submit', string: 'Submit', groups: ['x_expense.group_user'] } },
              { tag: 'button', attrs: { name: 'x_exp.approve', string: 'Approve', groups: ['x_expense.group_manager'] } },
              { tag: 'button', attrs: { name: 'x_exp.reject', string: 'Reject', groups: ['x_expense.group_manager'] } },
              { tag: 'button', attrs: { name: 'x_exp.reset_draft', string: 'Reset to Draft', groups: ['x_expense.group_user'] } },
              { tag: 'field', attrs: { name: 'x_state' } },
            ],
          },
          {
            tag: 'group',
            attrs: { name: 'main' },
            children: [
              { tag: 'field', attrs: { name: 'x_name' } },
              { tag: 'field', attrs: { name: 'x_title' } },
              { tag: 'field', attrs: { name: 'x_employee_id' } },
              { tag: 'field', attrs: { name: 'x_company_id' } },
              { tag: 'field', attrs: { name: 'x_currency_id' } },
              { tag: 'field', attrs: { name: 'x_category' } },
              { tag: 'field', attrs: { name: 'x_total_amount' } },
              { tag: 'field', attrs: { name: 'x_approved_by' } },
            ],
          },
          {
            tag: 'notebook',
            children: [
              {
                tag: 'page',
                attrs: { string: 'Lines' },
                children: [{ tag: 'field', attrs: { name: 'x_line_ids' } }],
              },
              {
                tag: 'page',
                attrs: { string: 'Notes' },
                children: [{ tag: 'field', attrs: { name: 'x_notes' } }],
              },
            ],
          },
        ],
      },
    });

    await ok('studio/view', {
      model: CLAIM,
      name: 'x_expense_claim_search',
      type: 'search',
      arch: {
        tag: 'search',
        children: [
          { tag: 'field', attrs: { name: 'x_title' } },
          { tag: 'filter', attrs: { name: 'submitted', string: 'Pending Approval', domain: [['x_state', '=', 'submitted']] } },
        ],
      },
    });

    await ok('studio/view', {
      model: LINE,
      name: 'x_expense_line_list',
      type: 'list',
      arch: {
        tag: 'list',
        children: [
          { tag: 'field', attrs: { name: 'x_description' } },
          { tag: 'field', attrs: { name: 'x_qty' } },
          { tag: 'field', attrs: { name: 'x_unit_price' } },
          { tag: 'field', attrs: { name: 'x_subtotal' } },
        ],
      },
    });

    // Menus & window actions
    await ok('studio/menu', {
      model: CLAIM,
      name: 'Expenses',
      groups: ['x_expense.group_user'],
      sequence: 20,
      slug: 'expenses',
    });
    await ok('studio/menu', {
      model: LINE,
      name: 'All Lines',
      parent: `studio.menu_app_${CLAIM}`,
      groups: ['x_expense.group_manager'],
      sequence: 10,
      slug: 'lines',
    });
  });

  it('serves menus, window actions and group-filtered views per user role', async () => {
    const daveMenus = flatMenus((await ok('ui/menus', undefined, tokens.dave!)).menus as MenuNode[]);
    expect(daveMenus.map((m) => m.xmlId)).not.toContain(`studio.menu_app_${CLAIM}`);

    const aliceMenus = flatMenus((await ok('ui/menus', undefined, tokens.alice!)).menus as MenuNode[]);
    expect(aliceMenus.map((m) => m.xmlId)).toContain(`studio.menu_app_${CLAIM}`);
    expect(aliceMenus.map((m) => m.xmlId)).not.toContain(`studio.menu_app_${LINE}`);

    const carolMenus = flatMenus((await ok('ui/menus', undefined, tokens.carol!)).menus as MenuNode[]);
    expect(carolMenus.map((m) => m.xmlId)).toEqual(
      expect.arrayContaining([`studio.menu_app_${CLAIM}`, `studio.menu_app_${LINE}`]),
    );

    const action = await ok(`ui/action/studio.action_app_${CLAIM}`, undefined, tokens.alice!);
    expect(action).toMatchObject({ model: CLAIM, viewTypes: ['list', 'form'] });

    // Form view strips manager-only buttons for employee Alice, keeps all 4 for manager Carol
    const aliceForm = await ok(`ui/view/${CLAIM}/form`, undefined, tokens.alice!);
    const aliceHeader = ((aliceForm.arch as Json).children as Json[])[0]!;
    const aliceButtonNames = (aliceHeader.children as Json[])
      .filter((n) => n.tag === 'button')
      .map((n) => (n.attrs as Json).name);
    expect(aliceButtonNames).toEqual(['x_exp.submit', 'x_exp.reset_draft']);

    const carolForm = await ok(`ui/view/${CLAIM}/form`, undefined, tokens.carol!);
    const carolHeader = ((carolForm.arch as Json).children as Json[])[0]!;
    const carolButtonNames = (carolHeader.children as Json[])
      .filter((n) => n.tag === 'button')
      .map((n) => (n.attrs as Json).name);
    expect(carolButtonNames).toEqual(['x_exp.submit', 'x_exp.approve', 'x_exp.reject', 'x_exp.reset_draft']);
  });

  it('executes full CRUD, expressions, workflow and security isolation as non-admin users', async () => {
    // Plain user Dave has no ACL on Expense models
    expect((await post(`model/${CLAIM}/search_read`, { domain: [], fields: ['x_title'] }, tokens.dave!)).status).toBe(403);
    expect((await post(`model/${CLAIM}/create`, { values: { x_title: 'Blocked' } }, tokens.dave!)).status).toBe(403);

    // Alice previews default notes via onchange when category changes
    const onchangeRes = await ok(`model/${CLAIM}/onchange`, {
      values: { x_category: 'travel' },
      field: 'x_category',
    }, tokens.alice!);
    expect((onchangeRes.value as Json).x_notes).toBe('Attach boarding pass or ticket');

    // Constraint rejects non-positive quantity
    const badLine = await post(`model/${CLAIM}/create`, {
      values: {
        x_title: 'Invalid Claim',
        x_line_ids: [{ op: 'create', values: { x_description: 'Zero qty', x_qty: 0, x_unit_price: 10 } }],
      },
    }, tokens.alice!);
    expect(badLine.status).toBe(422);
    expect(JSON.stringify(badLine.body)).toMatch(/Quantity must be greater than zero/);

    // Alice creates a valid Expense Claim with nested one2many lines
    ids.aliceClaim = await create(CLAIM, {
      x_title: 'Client Visit Travel',
      x_category: 'travel',
      x_line_ids: [
        { op: 'create', values: { x_description: 'Train ticket', x_qty: 2, x_unit_price: 45.25 } },
        { op: 'create', values: { x_description: 'Hotel night', x_qty: 1, x_unit_price: 120.50 } },
      ],
    }, tokens.alice!);

    const aliceClaim = await read(CLAIM, ids.aliceClaim, [
      'x_name', 'x_title', 'x_state', 'x_total_amount', 'x_employee_id', 'x_company_id', 'x_currency_id', 'x_line_ids',
    ], tokens.alice!);
    expect(aliceClaim.x_name).toBe(`EXP/${year()}/0001`);
    expect(aliceClaim.x_state).toBe('draft');
    expect(aliceClaim.x_total_amount).toBe(211);
    expect((aliceClaim.x_line_ids as number[]).length).toBe(2);

    // Probe buttons as Alice in draft state
    const draftButtons = (await ok(`ui/buttons/${CLAIM}`, { ids: [ids.aliceClaim] }, tokens.alice!)).buttons as Json[];
    const submitBtn = draftButtons.find((b) => b.action === 'x_exp.submit')!;
    expect((submitBtn.records as Record<string, Json>)[String(ids.aliceClaim)]).toMatchObject({ enabled: true });

    // Alice submits the claim
    await ok(`model/${CLAIM}/button`, { ids: [ids.aliceClaim], action: 'x_exp.submit' }, tokens.alice!);
    expect((await read(CLAIM, ids.aliceClaim, ['x_state'], tokens.alice!)).x_state).toBe('submitted');

    // Alice cannot approve her own submitted claim (manager-only button)
    const forbiddenApprove = await post(`model/${CLAIM}/button`, { ids: [ids.aliceClaim], action: 'x_exp.approve' }, tokens.alice!);
    expect(forbiddenApprove.status).toBe(403);

    // Bob cannot read Alice's claim (record rule isolation)
    expect(await searchRead(CLAIM, [['id', '=', ids.aliceClaim]], ['x_title'], tokens.bob!)).toEqual([]);

    // Bob creates and submits his own claim
    ids.bobClaim = await create(CLAIM, {
      x_title: 'Team Lunch',
      x_category: 'meals',
      x_line_ids: [{ op: 'create', values: { x_description: 'Lunch', x_qty: 1, x_unit_price: 60 } }],
    }, tokens.bob!);
    await ok(`model/${CLAIM}/button`, { ids: [ids.bobClaim], action: 'x_exp.submit' }, tokens.bob!);

    // Manager Carol sees both Alice's and Bob's claims (and search filter works)
    const pending = await searchRead(CLAIM, [['x_state', '=', 'submitted']], ['x_title'], tokens.carol!);
    expect(pending.map((r) => r.x_title)).toEqual(expect.arrayContaining(['Client Visit Travel', 'Team Lunch']));

    // Carol approves Alice's claim
    await ok(`model/${CLAIM}/button`, { ids: [ids.aliceClaim], action: 'x_exp.approve' }, tokens.carol!);
    const approved = await read(CLAIM, ids.aliceClaim, ['x_state', 'x_approved_by'], tokens.carol!);
    expect(approved.x_state).toBe('approved');
    expect(approved.x_approved_by).toBe(ids.carol);

    // Guard blocks re-submitting an approved claim
    const guardFail = await post(`model/${CLAIM}/button`, { ids: [ids.aliceClaim], action: 'x_exp.submit' }, tokens.alice!);
    expect(guardFail.status).toBe(422);

    // Carol rejects Bob's claim; Bob resets it to draft
    await ok(`model/${CLAIM}/button`, { ids: [ids.bobClaim], action: 'x_exp.reject' }, tokens.carol!);
    expect((await read(CLAIM, ids.bobClaim, ['x_state'], tokens.bob!)).x_state).toBe('rejected');
    await ok(`model/${CLAIM}/button`, { ids: [ids.bobClaim], action: 'x_exp.reset_draft' }, tokens.bob!);
    const reset = await read(CLAIM, ids.bobClaim, ['x_state', 'x_approved_by'], tokens.bob!);
    expect(reset.x_state).toBe('draft');
    expect(reset.x_approved_by).toBeNull();

    // Multi-company isolation: Carol creates a claim in Company B (with Company B in her active companies);
    // Alice (Company A) cannot see it
    const carolCtx = { companyIds: [ids.companyA, ids.companyB] };
    ids.companyBClaim = ((await ok(`model/${CLAIM}/create`, {
      values: {
        x_title: 'Branch B Equipment',
        x_company_id: ids.companyB,
        x_category: 'equipment',
        x_line_ids: [{ op: 'create', values: { x_description: 'Monitor', x_qty: 1, x_unit_price: 300 } }],
      },
      context: carolCtx,
    }, tokens.carol!)).ids as number[])[0]!;
    expect(await searchRead(CLAIM, [['id', '=', ids.companyBClaim]], ['x_title'], tokens.alice!)).toEqual([]);
    const carolCompanyB = (await ok(`model/${CLAIM}/search_read`, {
      domain: [['id', '=', ids.companyBClaim]],
      fields: ['x_title'],
      context: carolCtx,
    }, tokens.carol!)).records as Json[];
    expect(carolCompanyB).toHaveLength(1);
  });
});
