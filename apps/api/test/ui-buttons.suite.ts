/**
 * `POST /api/ui/buttons/:model` (T8, G3): the buttons of a model with their guards and, per record, whether the
 * caller can press each one now. Runs on a business-neutral inline pack (test/fixtures/role-pack.ts: real guards
 * and group-restricted transitions). The answer comes from a rolled-back run of the real button, so it must agree with a real press
 * and leave no trace.
 */
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ButtonService } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it, vi, type MockInstance } from 'vitest';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/engine/auth.service';
import { EngineService } from '../src/engine/engine.service';
import { uiButtons } from '../src/engine/ui-buttons';
import { PacksService } from '../src/engine/packs.service';
import { ROLE_PACK, rolePack } from './fixtures/role-pack';

type Json = Record<string, unknown>;
interface Res { status: number; body: Json }

export function uiButtonsSuite(pgUrl?: string): void {
  const TENANT = pgUrl ? `uibtn_${Date.now().toString(36)}` : 'uibtn';
  type Login = 'admin' | 'acct' | 'alice' | 'mgr';
  type SuEnv = ReturnType<Awaited<ReturnType<EngineService['tenant']>>['env']>;
  let app: INestApplication;
  let suEnv: SuEnv;
  let base: URL;
  let load: MockInstance | undefined;
  const tokens = {} as Record<Login, string>;
  const ids: Record<string, number> = {};

  async function call(method: 'GET' | 'POST', path: string, body: unknown, token?: string): Promise<Res> {
    const response = await fetch(new URL(`/api/${path}`, base), {
      method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : {}) as Json };
  }
  const post = (path: string, body: unknown, who: Login) => call('POST', path, body, tokens[who]);
  const ok = async (path: string, body: unknown, who: Login) => {
    const res = await post(path, body, who);
    if (res.status !== 200) throw new Error(`${path} as ${who}: HTTP ${res.status} ${JSON.stringify(res.body).slice(0, 400)}`);
    return res.body;
  };
  const buttons = async (model: string, who: Login, recordIds?: number[]) => {
    const res = await post(`ui/buttons/${model}`, recordIds === undefined ? {} : { ids: recordIds }, who);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const list = res.body.buttons as { action: string | null; guard: string | null; records?: Record<string, { enabled: boolean; reason?: string }> }[];
    return (action: string) => list.find((b) => b.action === action)!;
  };
  const stateOf = async (id: number) => ((await ok('model/x_rd_order/read', { ids: [id], fields: ['x_state'] }, 'admin')).records as Json[])[0]!.x_state;
  const invoicesOf = async (order: number) => ((await ok('model/x_rd_bill/search_read', { domain: [['x_order_id', '=', order]], fields: ['id'] }, 'admin')).records as Json[]).length;

  beforeAll(async () => {
    vi.stubEnv('NODE_ENV', 'production');
    if (pgUrl) { vi.stubEnv('SAMUD_DB', 'postgres'); vi.stubEnv('SAMUD_PG_URL', pgUrl); } else { vi.stubEnv('SAMUD_DB', 'pglite'); vi.stubEnv('SAMUD_DATA_DIR', ':memory:'); }
    vi.stubEnv('SAMUD_TENANTS', TENANT);
    vi.stubEnv('SAMUD_MODULES', 'base');
    app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
    await app.listen(0, '127.0.0.1');
    base = new URL(await app.getUrl());
    load = vi.spyOn(app.get(PacksService), 'load').mockImplementation(async () => rolePack());
    suEnv = (await app.get(EngineService).tenant(TENANT)).env({ uid: 1 });
    const su = suEnv;
    const find = async (model: string, domain: unknown[]) => (await su.model(model).search(domain as never, { limit: 1, order: 'id' })).ids[0]!;
    ids.company = (await su.model('res.company').search([], { limit: 1, order: 'id' })).ids[0]!;
    ids.admin = await find('res.users', [['login', '=', 'admin']]);
    const auth = app.get(AuthService);
    const login = async (l: Login) => {
      const password = `${l}-buttons-password-unique`;
      await auth.provisionPassword(TENANT, l, password);
      const res = await call('POST', 'auth/login', { tenant: TENANT, login: l, password });
      tokens[l] = (res.body as { accessToken: string }).accessToken;
    };
    await login('admin');
    const applied = await post(`packs/${ROLE_PACK}/apply`, { params: {} }, 'admin');
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    const roles: Record<string, string> = { acct: 'rd.billing', alice: 'rd.seller', mgr: 'rd.lead' };
    for (const [l, code] of Object.entries(roles)) {
      ids[l] = (await su.model('res.users').create({
        name: l, login: l, company_id: ids.company, company_ids: [ids.company], group_ids: [await find('res.groups', [['code', '=', code]])],
      })).ids[0]!;
      await login(l as Login);
    }
    const order = async (user: number) => (await su.model('x_rd_order').create({
      x_name: 'Order', x_user_id: user, x_line_ids: [{ op: 'create', values: { x_amount: 100 } }],
    })).ids[0]!;
    ids.order = await order(ids.alice!);
    // the lead's own order: alice may not read it
    ids.hidden = await order(ids.mgr!);
  }, 240_000);

  afterAll(async () => {
    load?.mockRestore();
    await app?.close();
    vi.unstubAllEnvs();
  });

  describe(`ui/buttons (${pgUrl ? 'PostgreSQL' : 'PGlite'})`, { timeout: 60_000 }, () => {
    it('needs a login, read access to the model and a known model', async () => {
      expect((await call('POST', 'ui/buttons/x_rd_order', {})).status).toBe(401);
      expect((await call('POST', 'ui/buttons/x_rd_order', {}, 'not-a-token')).status).toBe(401);
      // the seller has no rights on bills: refused, not an empty list
      expect((await post('ui/buttons/x_rd_bill', {}, 'alice')).status).toBe(403);
      const unknown = await post('ui/buttons/x_nope', {}, 'admin');
      expect(unknown.status, JSON.stringify(unknown.body)).toBeGreaterThanOrEqual(400);
      expect(unknown.status).toBeLessThan(500);
    });

    it('lists the buttons of a model with their guards and no records when no ids are given', async () => {
      const list = await buttons('x_rd_order', 'alice');
      expect(list('rd.order_confirm').guard).toBe("x_state == 'draft' && x_line_ids.count() > 0");
      expect(list('rd.order_bill').guard).toBe("x_state == 'sale'");
      expect(list('rd.order_confirm').records).toBeUndefined();
      const empty = await buttons('x_rd_order', 'alice', []);
      expect(empty('rd.order_confirm').records).toBeUndefined();
    });

    it('says per record whether the caller can press now: guard, missing right, or fine', async () => {
      const alice = await buttons('x_rd_order', 'alice', [ids.order!]);
      expect(alice('rd.order_confirm').records![ids.order!]).toMatchObject({ enabled: true });
      expect(alice('rd.order_bill').records![ids.order!]).toMatchObject({ enabled: false, reason: 'guard' });
      // billing is no seller: the confirm transition is refused for the group (and the order is visible to them)
      const acct = await buttons('x_rd_order', 'acct', [ids.order!]);
      expect(acct('rd.order_confirm').records![ids.order!]).toMatchObject({ enabled: false, reason: 'access' });
      // probing leaves nothing behind
      expect(await stateOf(ids.order!)).toBe('draft');
    });

    it('checks rights and guard only, without running the action, when dryRun is false', async () => {
      const light = async (who: Login) => {
        const res = await post('ui/buttons/x_rd_order', { ids: [ids.order], dryRun: false }, who);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        const list = res.body.buttons as { action: string; records: Record<string, { enabled: boolean; reason?: string }> }[];
        return (action: string) => list.find((b) => b.action === action)!.records[ids.order!]!;
      };
      const run = vi.spyOn(ButtonService.prototype, 'execute');
      try {
        const alice = await light('alice');
        expect(alice('rd.order_confirm')).toEqual({ enabled: true });
        expect(alice('rd.order_bill')).toMatchObject({ enabled: false, reason: 'guard' });
        expect(run).not.toHaveBeenCalled();
      } finally { run.mockRestore(); }
      // a record the caller may not read is refused here too
      expect((await post('ui/buttons/x_rd_order', { ids: [ids.hidden], dryRun: false }, 'alice')).status).toBe(403);
      expect((await post('ui/buttons/x_rd_order', { ids: [ids.order], dryRun: 'no' }, 'alice')).status).toBe(400);
      expect(await stateOf(ids.order!)).toBe('draft');
    });

    it('agrees with a real press, and leaves no order state or invoice behind', async () => {
      expect((await post('model/x_rd_order/button', { ids: [ids.order], action: 'rd.order_confirm' }, 'alice')).status).toBe(200);
      expect(await stateOf(ids.order!)).toBe('sale');
      const mgr = await buttons('x_rd_order', 'mgr', [ids.order!]);
      const acct = await buttons('x_rd_order', 'acct', [ids.order!]);
      expect(mgr('rd.order_bill').records![ids.order!]).toMatchObject({ enabled: false, reason: 'access' });
      expect(acct('rd.order_bill').records![ids.order!]).toMatchObject({ enabled: true });
      expect(mgr('rd.order_confirm').records![ids.order!]).toMatchObject({ enabled: false, reason: 'guard' });
      // the billing probe ran the whole bill action and rolled it back
      expect(await stateOf(ids.order!)).toBe('sale');
      expect(await invoicesOf(ids.order!)).toBe(0);
      // real presses give the same answers
      expect((await post('model/x_rd_order/button', { ids: [ids.order], action: 'rd.order_bill' }, 'mgr')).status).toBe(403);
      expect(await invoicesOf(ids.order!)).toBe(0);
      expect((await post('model/x_rd_order/button', { ids: [ids.order], action: 'rd.order_bill' }, 'acct')).status).toBe(200);
      expect(await stateOf(ids.order!)).toBe('done');
      expect(await invoicesOf(ids.order!)).toBe(1);
      // and now nobody can invoice it again
      const again = await buttons('x_rd_order', 'acct', [ids.order!]);
      expect(again('rd.order_bill').records![ids.order!]).toMatchObject({ enabled: false, reason: 'guard' });
    });

    it('refuses records the caller cannot read, missing ids and oversized or malformed id lists', async () => {
      // an order of somebody else's, and one that does not exist: the same refusal, nothing about them is told
      const foreign = await post('ui/buttons/x_rd_order', { ids: [ids.hidden] }, 'alice');
      const missing = await post('ui/buttons/x_rd_order', { ids: [999_999] }, 'alice');
      expect(foreign.status, JSON.stringify(foreign.body)).toBe(403);
      expect(missing.status, JSON.stringify(missing.body)).toBe(403);
      expect(JSON.stringify(foreign.body)).toBe(JSON.stringify(missing.body));
      // one unreadable id spoils the whole call (no partial answer about readable ones)
      expect((await post('ui/buttons/x_rd_order', { ids: [ids.order, ids.hidden] }, 'alice')).status).toBe(403);
      expect((await post('ui/buttons/x_rd_order', { ids: Array.from({ length: 21 }, (_, i) => i + 1) }, 'admin')).status).toBe(400);
      expect((await post('ui/buttons/x_rd_order', { ids: [1.5] }, 'admin')).status).toBe(400);
      expect((await post('ui/buttons/x_rd_order', { ids: 'all' }, 'admin')).status).toBe(400);
      expect((await post('ui/buttons/x_rd_order', { other: true }, 'admin')).status).toBe(400);
    });
    describe('load and safety', () => {
      const teams = async () => (await suEnv.model('x_rd_bill').search([['x_note', '=', 'probe']])).ids.length;

      it('rolls a probe back completely when the button fails half way', async () => {
        const env = suEnv;
        await env.model('ir.actions.server').create({ key: 'test.probe_make', model_name: 'x_rd_order', type: 'create_record', target_model: 'x_rd_bill', values_json: JSON.stringify({ x_note: "'probe'", x_order_id: 'record.id' }) });
        await env.model('ir.actions.server').create({ key: 'test.probe_bad', model_name: 'x_rd_order', type: 'update_record', values_json: JSON.stringify({ x_state: "'nope'" }) });
        await env.model('ir.actions.server').create({ key: 'test.probe_fail', model_name: 'x_rd_order', type: 'multi', child_keys: 'test.probe_make,test.probe_bad' });
        await env.model('ir.button').create({ model_name: 'x_rd_order', action: 'test.probe_fail' });
        const res = await buttons('x_rd_order', 'admin', [ids.hidden!]);
        const state = res('test.probe_fail').records![ids.hidden!]!;
        expect(state.enabled).toBe(false);
        expect(['blocked', 'access']).toContain(state.reason);
        // the bill the first step created is gone, whatever the second step did
        expect(await teams()).toBe(0);
        // a real press fails and leaves nothing as well
        expect((await post('model/x_rd_order/button', { ids: [ids.hidden], action: 'test.probe_fail' }, 'admin')).status).toBeGreaterThanOrEqual(400);
        expect(await teams()).toBe(0);
      });

      it('does not run a button whose guard fails: the guard answers first', async () => {
        const env = suEnv;
        // the same failing action behind a guard that never holds: if it ran, the reason would be blocked, not guard
        await env.model('ir.actions.server').create({ key: 'test.probe_guarded', model_name: 'x_rd_order', type: 'multi', child_keys: 'test.probe_make,test.probe_bad' });
        await env.model('ir.button').create({ model_name: 'x_rd_order', action: 'test.probe_guarded', guard: "x_state == 'never'" });
        const res = await buttons('x_rd_order', 'admin', [ids.hidden!]);
        expect(res('test.probe_guarded').records![ids.hidden!]).toMatchObject({ enabled: false, reason: 'guard' });
        expect(await teams()).toBe(0);
      });

      it('answers for a method button without running anything it should not', async () => {
        const env = suEnv;
        const before = (await env.model('x_rd_order').search([])).ids.length;
        await env.model('ir.button').create({ model_name: 'x_rd_order', method: 'unlink' });
        const res = await post('ui/buttons/x_rd_order', { ids: [ids.hidden] }, 'admin');
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        const method = (res.body.buttons as { method: string | null; action: string | null; records?: Record<string, { enabled: boolean }> }[]).find((b) => b.method === 'unlink')!;
        expect(method.action).toBeNull();
        expect(method.records![ids.hidden!]!.enabled).toBe(false);
        expect((await env.model('x_rd_order').search([])).ids.length).toBe(before);
      });

      it('turns an unexpected failure of one probe into an error entry, not a 500, and keeps going', async () => {
        const spy = vi.spyOn(ButtonService.prototype, 'execute').mockRejectedValueOnce(new Error('boom: connection to 10.1.2.3 lost'));
        try {
          const env = await app.get(EngineService).env(TENANT, ids.admin!);
          const result = await uiButtons(env, 'x_rd_order', [ids.hidden!]);
          const states = result.buttons.map((b) => b.records![ids.hidden!]!);
          expect(states[0]).toMatchObject({ enabled: false, reason: 'error' });
          expect(JSON.stringify(states[0])).not.toMatch(/boom|10\.1\.2\.3/);
          // the other buttons were still probed
          expect(states.slice(1).every((s) => typeof s.enabled === 'boolean')).toBe(true);
        } finally {
          spy.mockRestore();
        }
      });

      it('refuses to probe more than the allowed records x buttons, with a clear 400, and probes nothing', async () => {
        const env = suEnv;
        // six buttons on bills, each of which would write the bill: 20 records x 6 = 120 > 100
        for (let i = 0; i < 6; i++) {
          await env.model('ir.actions.server').create({ key: `test.bill_mark_${i}`, model_name: 'x_rd_bill', type: 'update_record', values_json: JSON.stringify({ x_note: `'ran ${i}'` }) });
          await env.model('ir.button').create({ model_name: 'x_rd_bill', action: `test.bill_mark_${i}` });
        }
        const bills: number[] = [];
        for (let i = 0; i < 20; i++) bills.push((await env.model('x_rd_bill').create({ x_order_id: ids.hidden })).ids[0]!);
        const marked = async () => (await env.model('x_rd_bill').search([['id', 'in', bills], ['x_note', '!=', false]])).ids.length;
        const res = await post('ui/buttons/x_rd_bill', { ids: bills }, 'admin');
        expect(res.status, JSON.stringify(res.body)).toBe(400);
        expect(JSON.stringify(res.body)).toMatch(/เกินที่อนุญาต/);
        expect(JSON.stringify(res.body)).toMatch(/exceeds the limit of 100/);
        // nothing was run: no bill was written
        expect(await marked()).toBe(0);
        // a smaller request is answered, and its probes are rolled back
        const ok10 = await post('ui/buttons/x_rd_bill', { ids: bills.slice(0, 10) }, 'admin');
        expect(ok10.status, JSON.stringify(ok10.body)).toBe(200);
        expect(await marked()).toBe(0);
      });

      it('gives up after the time budget instead of running on, and keeps nothing', async () => {
        const env = await app.get(EngineService).env(TENANT, ids.admin!);
        await expect(uiButtons(env, 'x_rd_order', [ids.hidden!], { timeoutMs: 0 })).rejects.toMatchObject({ status: 408 });
        expect(await teams()).toBe(0);
      });
    });
  });
}
