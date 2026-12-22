import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { MetadataStore, type ViewNode } from '@samud/engine';
import { TENANT_HEADER, UID_HEADER } from '@samud/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { EngineService } from '../src/engine/engine.service';

const tenant = 'studio-view-elements';
const model = 'x_view_ticket';
const action = 'studio_test.close_ticket';
const unboundAction = 'studio_test.unbound';
const removedAction = 'studio_test.removed_before_publish';
const otherModelAction = 'studio_test.rename_company';
const field = { tag: 'field', attrs: { name: 'x_state' } };
const actionButton = { tag: 'button', attrs: { name: action, string: 'Close', groups: ['base.group_system'] } };
const methodButton = { tag: 'button', attrs: { name: 'message_post', type: 'object' } };
const methodGroup = { tag: 'group', attrs: { groups: ['base.group_system'] }, children: [methodButton] };
let app: INestApplication;
let base: URL;
let admin: number;
let member: number;

async function request(path: string, body?: unknown, uid = admin) {
  const response = await fetch(new URL(`/api/${path}`, base), {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', [TENANT_HEADER]: tenant, [UID_HEADER]: String(uid) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

async function ok(path: string, body?: unknown, uid = admin) {
  const response = await request(path, body, uid);
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return response.body;
}

async function openDraft() {
  const { revision } = await ok('studio/revisions/draft', {});
  return (revision as { id: number }).id;
}

function filter(domain: unknown) {
  return { tag: 'filter', attrs: { name: 'open_ticket', string: 'Open tickets', domain } };
}

beforeAll(async () => {
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
  vi.stubEnv('SAMUD_TENANTS', tenant);
  vi.stubEnv('SAMUD_MODULES', 'base');
  vi.stubEnv('SAMUD_DEV_AUTH', '1');
  app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  await app.listen(0, '127.0.0.1');
  base = new URL(await app.getUrl());
  const su = (await app.get(EngineService).tenant(tenant)).env({ uid: 1 });
  [admin] = (await su.model('res.users').search([['login', '=', 'admin']])).ids;
  const [company] = (await su.model('res.company').search([])).ids;
  const [group] = (await su.model('res.groups').search([['code', '=', 'base.group_user']])).ids;
  [member] = (await su.model('res.users').create({ name: 'Reader', login: 'reader', company_id: company, group_ids: [group] })).ids;

  await ok('studio/model', { name: model });
  await ok('studio/field', { model, name: 'x_state', type: 'char' });
  await addSearchFields('x_live_search', 'x_live_company');
  await ok('studio/mixin/attach', { model, mixin: 'mail.thread' });
  await ok('model/ir.model.access/create', {
    values: { name: 'Ticket editor', model_name: model, group_id: group, perm_read: true, perm_write: true, perm_create: true, perm_unlink: true },
  });
  for (const key of [action, unboundAction]) await ok('model/ir.actions.server/create', {
    values: { key, model_name: model, type: 'update_record', values_json: JSON.stringify({ x_state: "'closed'" }) },
  });
  await ok('model/ir.button/create', { values: { model_name: model, action } });
  await ok('model/ir.button/create', { values: { model_name: model, method: 'message_post' } });
  await ok('model/ir.actions.server/create', {
    values: { key: otherModelAction, model_name: 'res.company', type: 'update_record', values_json: JSON.stringify({ name: "'Renamed'" }) },
  });
  await ok('model/ir.button/create', { values: { model_name: 'res.company', action: otherModelAction } });
}, 60_000);

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
});

async function addSearchFields(computed: string, company: string, revisionId?: number) {
  await ok('studio/field', {
    model, name: computed, type: 'char', computeExpr: 'x_state', depends: ['x_state'],
    searchExpr: { '=': "[['x_state', '=', value]]" }, revisionId,
  });
  await ok('studio/field', { model, name: company, type: 'integer', companyDependent: true, default: 0, revisionId });
}

async function checkServedViews(suffix: string, domain: unknown[]) {
  const search = await ok(`ui/view/${model}/search`);
  expect(search).toMatchObject({ xmlId: `studio.x_ticket_search_${suffix}`, arch: { children: [filter(domain)] } });
  const form = await ok(`ui/view/${model}/form`);
  expect(form).toMatchObject({
    xmlId: `studio.x_ticket_form_${suffix}`,
    arch: { children: [field, { tag: 'button', attrs: { name: action, string: 'Close', type: 'action' } }, { tag: 'group', children: [methodButton] }] },
  });
  const asMember = await ok(`ui/view/${model}/form`, undefined, member);
  expect(asMember).toMatchObject({ xmlId: `studio.x_ticket_form_${suffix}`, arch: { children: [field] } });
}

async function checkButtonExecution(values: Record<string, unknown>, domain: unknown[]) {
  const { ids } = await ok(`model/${model}/create`, { values }, member);
  const [id] = ids as number[];
  await ok(`model/${model}/write`, { ids, values: { x_state: 'open' } }, member);
  expect((await ok(`model/${model}/search_read`, { domain, fields: ['x_state'] }, member)).records).toContainEqual({ id, x_state: 'open' });
  const denied = { status: 403, body: { error: { type: 'access', message: expect.stringContaining('configured groups') } } };
  expect(await request(`model/${model}/button`, { ids, action }, member)).toMatchObject(denied);
  expect(await request(`model/${model}/button`, { ids, method: 'message_post', args: [{ body: 'Blocked' }] }, member)).toMatchObject(denied);
  expect(await request(`model/${model}/call/message_post`, { ids, args: [{ body: 'Blocked' }] }, member)).toMatchObject(denied);
  const probe = await ok(`ui/buttons/${model}`, { ids }, member);
  expect(probe.buttons).toEqual(expect.arrayContaining([
    expect.objectContaining({ action, records: { [id]: expect.objectContaining({ enabled: false, reason: 'access', message: expect.stringContaining('configured groups') }) } }),
    expect.objectContaining({ method: 'message_post', records: { [id]: expect.objectContaining({ enabled: false, reason: 'access' }) } }),
  ]));
  expect(await ok(`model/${model}/button`, { ids, action })).toEqual({ result: true });
  expect((await ok(`model/${model}/read`, { ids, fields: ['x_state'] })).records).toEqual([{ id, x_state: 'closed' }]);
  expect((await ok(`model/${model}/search_read`, { domain, fields: ['x_state'] })).records).toEqual([]);
  const message = await ok(`model/${model}/button`, { ids, method: 'message_post', args: [{ body: 'Closed' }] });
  expect(message.result).toEqual([expect.any(Number)]);
}

describe('Studio view filters and buttons', () => {
  it('serves live filters and authorized buttons and runs the declared action and method', async () => {
    const domain = [['x_live_search', '=', 'open'], ['x_live_company', '=', 42]];
    await ok('studio/view', { model, name: 'x_ticket_search_live', type: 'search', arch: { tag: 'search', children: [filter(domain)] } });
    await ok('studio/view', { model, name: 'x_ticket_form_live', type: 'form', arch: { tag: 'form', children: [field, actionButton, methodGroup] } });
    await checkServedViews('live', domain);
    await checkButtonExecution({ x_state: 'open', x_live_company: 42 }, domain);
  }, 30_000);

  it('checks group membership again before returning an idempotent button result', async () => {
    const su = (await app.get(EngineService).tenant(tenant)).env({ uid: 1 });
    const account = su.model('res.users').browse(member);
    const [before] = await account.read(['group_ids']);
    const groups = before.group_ids as number[];
    const [settings] = (await su.model('res.groups').search([['code', '=', 'base.group_system']])).ids;
    const { ids } = await ok(`model/${model}/create`, { values: { x_state: 'open' } }, member);
    const input = { ids, action, idempotency_key: 'studio-role-change' };
    await account.write({ group_ids: [...groups, settings] });
    try {
      expect(await ok(`model/${model}/button`, input, member)).toEqual({ result: true });
    } finally {
      await account.write({ group_ids: groups });
    }
    expect(await request(`model/${model}/button`, input, member)).toMatchObject({
      status: 403, body: { error: { type: 'access', message: expect.stringContaining('configured groups') } },
    });
  }, 30_000);

  it('validates a relation to a draft-only model, then serves and executes the views after publish', async () => {
    const revisionId = await openDraft();
    const related = 'x_view_ticket_category';
    await ok('studio/model', { name: related, revisionId });
    await ok('studio/field', { model: related, name: 'x_code', type: 'char', revisionId });
    await ok('studio/field', { model, name: 'x_category_id', type: 'many2one', comodel: related, revisionId });
    await addSearchFields('x_draft_search', 'x_draft_company', revisionId);
    const domain = [['x_draft_search', '=', 'open'], ['x_draft_company', '=', 42], ['x_category_id.x_code', '=', 'support']];
    expect(await ok('studio/view', {
      model, name: 'x_ticket_search_draft', type: 'search', revisionId, arch: { tag: 'search', children: [filter(domain)] },
    })).toMatchObject({ draft: true, revisionId });
    await ok('studio/view', {
      model, name: 'x_ticket_form_draft', type: 'form', revisionId, arch: { tag: 'form', children: [field, actionButton, methodGroup] },
    });
    expect((await ok(`ui/view/${model}/search`)).xmlId).not.toBe('studio.x_ticket_search_draft');
    expect((await ok(`ui/view/${model}/form`)).xmlId).not.toBe('studio.x_ticket_form_draft');
    const draft = await MetadataStore.for(await app.get(EngineService).tenant(tenant)).getRevision(revisionId);
    expect(draft?.snapshot.views.find((view) => view.xml_id === 'studio.x_ticket_form_draft')?.arch).toMatchObject({
      children: [field, { ...actionButton, attrs: { ...actionButton.attrs, type: 'action' } }, methodGroup],
    });
    await ok(`studio/revisions/${revisionId}/publish`, {});
    await checkServedViews('draft', domain);
    const { ids } = await ok(`model/${related}/create`, { values: { x_code: 'support' } });
    await checkButtonExecution({ x_state: 'open', x_draft_company: 42, x_category_id: (ids as number[])[0] }, domain);
  }, 30_000);

  it.each(['live', 'draft'] as const)('rejects invalid filter domains and button references in %s views', async (mode) => {
    const revisionId = mode === 'draft' ? await openDraft() : undefined;
    const invalid = [
      { type: 'search', node: filter([['x_missing', '=', 'open']]), message: /Unknown field/ },
      { type: 'search', node: filter([['x_state', 'invalid', 'open']]), message: /operator/i },
      { type: 'search', node: filter("[['x_state', '=', 'open']]"), message: /domain array/ },
      { type: 'form', node: { tag: 'button', attrs: {} }, message: /requires a name/ },
      { type: 'form', node: { tag: 'button', attrs: { type: 'action', name: unboundAction } }, message: /Unknown Studio button action/ },
      { type: 'form', node: { tag: 'button', attrs: { name: otherModelAction } }, message: /Unknown Studio button action/ },
      { type: 'form', node: { tag: 'button', attrs: { type: 'object', name: 'missing_method' } }, message: /Unknown Studio button method/ },
      { type: 'form', node: { tag: 'button', attrs: { ...actionButton.attrs, groups: 'base.group_system' } }, message: /list of group codes/ },
    ];
    try {
      for (const { type, node, message } of invalid) {
        const result = await request('studio/view', {
          model, name: 'x_ticket_invalid', type, revisionId, arch: { tag: type, children: [node] },
        });
        expect(result.status).toBe(422);
        expect(result.body).toMatchObject({ error: { type: 'validation', message: expect.stringMatching(message) } });
      }
    } finally {
      if (revisionId !== undefined) await ok(`studio/revisions/${revisionId}/discard`, {});
    }
  }, 30_000);

  it('rechecks ACL and record rules before a cached button result without rerunning the action', async () => {
    const target = 'x_replay_ticket';
    const key = 'studio_test.replay_ticket';
    const su = (await app.get(EngineService).tenant(tenant)).env({ uid: 1 });
    const [group] = (await su.model('res.groups').search([['code', '=', 'base.group_user']])).ids;
    const user = su.model('res.users').browse(member);
    const groupMembership = await user.read(['group_ids']);
    await ok('studio/model', { name: target });
    await ok('studio/field', { model: target, name: 'x_state', type: 'char' });
    const acl = await su.model('ir.model.access').create({
      name: 'Replay ticket editor', model_name: target, group_id: group, perm_read: true, perm_write: true, perm_create: true,
    });
    await ok('model/ir.actions.server/create', {
      values: { key, model_name: target, type: 'update_record', values_json: JSON.stringify({ x_state: "'closed'" }) },
    });
    await ok('model/ir.button/create', { values: { model_name: target, action: key } });
    await ok('studio/view', { model: target, name: 'x_replay_form', type: 'form', arch: {
      tag: 'form', children: [field, { tag: 'button', attrs: { name: key, groups: ['base.group_user'] } }],
    } });
    const { ids } = await ok(`model/${target}/create`, { values: { x_state: 'open' } }, member);
    const input = { ids, action: key, idempotency_key: 'studio-replay-read' };
    expect(await ok(`model/${target}/button`, input, member)).toEqual({ result: true });
    const record = su.model(target).browse(ids as number[]);
    await record.write({ x_state: 'reopened' });
    expect(await ok(`model/${target}/button`, input, member)).toEqual({ result: true });
    const rule = await su.model('ir.rule').create({
      name: 'Hide replay ticket', model_name: target, domain_force: '[["id", "=", 0]]',
      perm_read: true, perm_write: false, perm_create: false, perm_unlink: false,
    });
    const denied = { status: 403, body: { error: { type: 'access' } } };
    expect(await request(`model/${target}/button`, input, member)).toMatchObject(denied);
    await rule.unlink();

    await acl.write({ perm_read: false });
    expect(await user.read(['group_ids'])).toEqual(groupMembership);
    expect(await request(`model/${target}/button`, input, member)).toMatchObject(denied);
    expect(await record.read(['x_state'])).toMatchObject([{ x_state: 'reopened' }]);
  }, 30_000);

  it('refuses conflicting group policies at live save, draft save and publish', async () => {
    const store = MetadataStore.for(await app.get(EngineService).tenant(tenant));
    const savedForm = await ok(`ui/view/${model}/form`);
    const listView = (groups: string[], revisionId?: number) => ({
      model, name: 'x_ticket_list_policy', type: 'list', revisionId,
      arch: { tag: 'list', children: [{ tag: 'button', attrs: { name: action, groups } }] },
    });
    const conflict = { status: 422, body: { error: { message: expect.stringContaining('Conflicting Studio groups') } } };
    expect(await request('studio/view', listView(['base.group_user']))).toMatchObject(conflict);
    const revisionId = await openDraft();
    try {
      expect(await request('studio/view', listView([], revisionId))).toMatchObject(conflict);
      await ok('studio/view', listView(['base.group_system', 'base.group_system'], revisionId));
      // Model a draft stored by a previous version with an inconsistent policy.
      await store.updateDraft(revisionId, (snapshot) => {
        const view = snapshot.views.find(({ xml_id }) => xml_id === 'studio.x_ticket_list_policy')!;
        (view.arch as ViewNode).children![0]!.attrs!.groups = ['base.group_user'];
      });
      expect(await request(`studio/revisions/${revisionId}/publish`, {})).toMatchObject(conflict);
      expect(await ok(`ui/view/${model}/form`)).toEqual(savedForm);
      expect((await ok(`ui/view/${model}/list`)).xmlId).toBeNull();
    } finally {
      await ok(`studio/revisions/${revisionId}/discard`, {});
    }
  }, 30_000);

  it('requires an explicit type for legacy and new buttons with both an action and a method', async () => {
    const handle = await app.get(EngineService).tenant(tenant);
    const key = 'message_post';
    await ok('model/ir.actions.server/create', {
      values: { key, model_name: model, type: 'update_record', values_json: JSON.stringify({ x_state: "'ambiguous-action'" }) },
    });
    await ok('model/ir.button/create', { values: { model_name: model, action: key } });
    const node = { tag: 'button', attrs: { name: key, groups: ['base.group_system'] } };
    const view = (attrs: Record<string, unknown>) => ({
      model, name: 'x_ticket_legacy_button', type: 'list', arch: { tag: 'list', children: [{ ...node, attrs }] },
    });
    const message = expect.stringContaining("specify type 'action' or 'object'");
    expect(await request('studio/view', view(node.attrs))).toMatchObject({ status: 422, body: { error: { message } } });
    await ok('studio/view', view({ ...node.attrs, type: 'action' }));
    const stored = await ok(`ui/view/${model}/list`);
    expect(stored.arch).toMatchObject({ children: [{ ...node, attrs: { name: key, type: 'action' } }] });
    const { ids } = await ok(`model/${model}/create`, { values: { x_state: 'open' } });
    expect(await ok(`model/${model}/button`, { ids, action: key })).toEqual({ result: true });
    await handle.driver.query({
      text: 'UPDATE nx_view SET arch = $1::jsonb WHERE xml_id = $2',
      params: [JSON.stringify(view(node.attrs).arch), 'studio.x_ticket_legacy_button'],
    });
    try {
      for (const call of [{ action: key }, { method: key, args: [{ body: 'Must fail' }] }]) {
        expect(await request(`model/${model}/button`, { ids, ...call })).toMatchObject({ status: 403, body: { error: { message } } });
      }
    } finally {
      await handle.driver.query({
        text: 'UPDATE nx_view SET arch = $1::jsonb WHERE xml_id = $2',
        params: [JSON.stringify(view({ ...node.attrs, type: 'action' }).arch), 'studio.x_ticket_legacy_button'],
      });
    }
  }, 30_000);

  it('leaves the live view in place if a draft button registration disappears before publish', async () => {
    await ok('model/ir.actions.server/create', {
      values: { key: removedAction, model_name: model, type: 'update_record', values_json: JSON.stringify({ x_state: "'closed'" }) },
    });
    const buttonValues = { model_name: model, action: removedAction };
    const { ids } = await ok('model/ir.button/create', { values: buttonValues });
    const before = await ok(`ui/view/${model}/form`);
    const revisionId = await openDraft();
    await ok('studio/view', {
      model, name: 'x_ticket_missing_button', type: 'form', revisionId,
      arch: { tag: 'form', children: [field, { tag: 'button', attrs: { name: removedAction, type: 'action' } }] },
    });
    await ok('model/ir.button/unlink', { ids });
    expect(await request(`studio/revisions/${revisionId}/publish`, {})).toMatchObject({
      status: 422, body: { error: { type: 'validation', message: expect.stringContaining(`Unknown Studio button action '${removedAction}'`) } },
    });
    expect(await ok(`ui/view/${model}/form`)).toEqual(before);
    await ok('model/ir.button/create', { values: buttonValues });
    await ok(`studio/revisions/${revisionId}/publish`, {});
    expect(await ok(`ui/view/${model}/form`)).toMatchObject({ xmlId: 'studio.x_ticket_missing_button' });
  }, 30_000);

  it('supports kanban, calendar, pivot, and graph studio view types', async () => {
    for (const type of ['kanban', 'calendar', 'pivot', 'graph'] as const) {
      const name = `x_ticket_${type}`;
      await ok('studio/view', {
        model, name, type,
        arch: { tag: type, children: [field] },
      });
      expect(await ok(`ui/view/${model}/${type}`)).toMatchObject({
        xmlId: `studio.${name}`,
        type,
      });
    }
  }, 30_000);

  it('allows header and sheet layout tags in form views and rejects them in non-form views', async () => {
    const target = 'x_layout_ticket';
    const key = 'studio_test.layout_close';
    await ok('studio/model', { name: target });
    await ok('studio/field', { model: target, name: 'x_state', type: 'char' });
    await ok('model/ir.actions.server/create', {
      values: { key, model_name: target, type: 'update_record', values_json: JSON.stringify({ x_state: "'closed'" }) },
    });
    await ok('model/ir.button/create', { values: { model_name: target, action: key } });

    const arch = {
      tag: 'form',
      children: [
        { tag: 'header', children: [{ tag: 'button', attrs: { name: key, string: 'Close' } }, field] },
        {
          tag: 'sheet',
          children: [
            { tag: 'group', attrs: { string: 'Details' }, children: [field] },
            { tag: 'notebook', children: [{ tag: 'page', attrs: { string: 'Notes' }, children: [field] }] },
          ],
        },
      ],
    };

    await ok('studio/view', { model: target, name: 'x_layout_ticket_form', type: 'form', arch });
    expect(await ok(`ui/view/${target}/form`)).toMatchObject({
      xmlId: 'studio.x_layout_ticket_form',
      type: 'form',
      arch: {
        tag: 'form',
        children: [
          { tag: 'header', children: [{ tag: 'button', attrs: { name: key, string: 'Close', type: 'action' } }, field] },
          { tag: 'sheet', children: arch.children[1]!.children },
        ],
      },
    });

    for (const tag of ['header', 'sheet'] as const) {
      expect(await request('studio/view', {
        model: target, name: `x_layout_ticket_${tag}_list`, type: 'list',
        arch: { tag: 'list', children: [{ tag, children: [field] }] },
      })).toMatchObject({
        status: 422,
        body: { error: { type: 'validation', message: `Unsupported Studio view element '${tag}'` } },
      });
    }
  }, 30_000);
});
