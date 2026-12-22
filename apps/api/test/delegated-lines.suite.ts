import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { ModuleManifest } from '@samud/engine';
import { TENANT_HEADER, UID_HEADER } from '@samud/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { EngineService, MODULES } from '../src/engine/engine.service';

const fixture: ModuleManifest = {
  name: 'version_fixture', version: '1.0.0', depends: ['base'],
  models: [
    { name: 'vf.source', origin: 'module', fields: { qty: { type: 'float' } } },
    { name: 'vf.middle', origin: 'module', delegates: { 'vf.source': 'source_id' }, fields: {
      source_id: { type: 'many2one', comodel: 'vf.source', required: true },
    } },
    { name: 'vf.line', origin: 'module', delegates: { 'vf.middle': 'middle_id' }, fields: {
      middle_id: { type: 'many2one', comodel: 'vf.middle', required: true },
      order_id: { type: 'many2one', comodel: 'vf.order', required: true }, note: { type: 'char' },
    } },
    { name: 'vf.order', origin: 'module', fields: {
      name: { type: 'char' }, lines: { type: 'one2many', comodel: 'vf.line', inverseName: 'order_id' },
    } },
  ],
  views: [{ xmlId: 'version_fixture.line_list', model: 'vf.line', type: 'list', arch: {
    tag: 'list', children: ['middle_id', 'qty', 'note'].map(name => ({ tag: 'field', attrs: { name } })),
  } }],
  access: ['vf.source', 'vf.middle', 'vf.line', 'vf.order'].map(model => ({
    model, group: model === 'vf.source' ? 'base.group_system' : null,
    perms: { read: true, write: true, create: true, unlink: true },
  })),
};

export function delegatedLinesSuite(pgUrl?: string) {
  describe('delegated line versions over HTTP', () => {
    const tenant = pgUrl ? `vftest_${Date.now().toString(36)}` : 'vftest';
    let app: INestApplication;
    let url: string;
    let admin: number, employee: number, source: number, order: number, line: number;
    beforeAll(async () => {
      vi.stubEnv('SAMUD_DB', pgUrl ? 'postgres' : 'pglite');
      if (pgUrl) vi.stubEnv('SAMUD_PG_URL', pgUrl);
      vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
      vi.stubEnv('SAMUD_TENANTS', tenant);
      vi.stubEnv('SAMUD_DEV_AUTH', '1');
      vi.stubEnv('SAMUD_MODULES', 'base,version_fixture');
      MODULES.push(fixture);
      try { app = await NestFactory.create(AppModule, { logger: false, abortOnError: false }); }
      finally { MODULES.splice(MODULES.indexOf(fixture), 1); }
      await app.listen(0, '127.0.0.1');
      url = await app.getUrl();
      const env = (await app.get(EngineService).tenant(tenant)).env({ uid: 1 });
      [admin] = (await env.model('res.users').search([['login', '=', 'admin']])).ids;
      const [group] = (await env.model('res.groups').search([['code', '=', 'base.group_user']])).ids;
      const [company] = (await env.model('res.company').search([], { limit: 1 })).ids;
      [employee] = (await env.model('res.users').create({ name: 'Worker', login: 'vf_worker', company_id: company, group_ids: [group] })).ids;
    }, 120_000);
    beforeEach(async () => {
      const env = (await app.get(EngineService).tenant(tenant)).env({ uid: 1 });
      [source] = (await env.model('vf.source').create({ qty: 1 })).ids;
      const [middle] = (await env.model('vf.middle').create({ source_id: source })).ids;
      [order] = (await env.model('vf.order').create({ name: 'original' })).ids;
      [line] = (await env.model('vf.line').create({ order_id: order, middle_id: middle, note: 'line' })).ids;
    });
    afterAll(async () => { await app?.close(); vi.unstubAllEnvs(); });
    const post = (model: string, method: string, body: unknown, uid = admin) => fetch(
      new URL('/api/model/' + model + '/' + method, url), {
        method: 'POST', headers: { 'content-type': 'application/json', [TENANT_HEADER]: tenant, [UID_HEADER]: String(uid) },
        body: JSON.stringify(body),
      });
    const snapshot = async (fields: string[], uid = admin) => {
      const res = await post('vf.line', 'read', { ids: [line], fields, with_row_version: true }, uid);
      expect(res.status).toBe(200);
      return (await res.json()).records[0] as { _row_version: string; _source_versions?: Record<string, string>; qty?: number };
    };
    it('rolls back stale updates and deletes, accepts a fresh edit, and preserves unguarded writes', async () => {
      const plain = await post('vf.line', 'read', { ids: [line], fields: ['qty'] });
      expect((await plain.json()).records).toEqual([{ id: line, qty: 1 }]);
      const old = await snapshot(['qty']);
      expect(old.qty).toBe(1);
      expect(old._source_versions?.qty).toMatch(/^\d+:\d+\/\d+:\d+$/);
      const save = (op: string, row: typeof old) => post('vf.order', 'write', { ids: [order], values: { name: 'edited',
        lines: [{ op, id: line, check_version: row._row_version, check_sources: row._source_versions,
          ...(op === 'update' ? { values: { qty: 7, note: 'edited line' } } : {}) }],
      } });
      if (pgUrl) {
        const handle = await app.get(EngineService).tenant(tenant);
        let waiting!: Promise<Response>;
        await handle.env({ uid: admin }).transaction(async tx => {
          await tx.model('vf.source').browse(source).write({ qty: 5 });
          waiting = save('delete', old);
          await expect.poll(async () => (await handle.driver.query<{ blocked: boolean }>({
            text: `SELECT EXISTS (SELECT FROM pg_locks WHERE NOT granted
              AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS blocked`, params: [],
          }))[0].blocked, { timeout: 10_000 }).toBe(true);
        });
        expect((await waiting).status).toBe(409);
      } else {
        expect((await post('vf.source', 'write', { ids: [source], values: { qty: 5 } })).status).toBe(200);
      }
      const fresh = await snapshot(['qty']);
      expect(fresh.qty).toBe(5);
      expect(fresh._row_version).toBe(old._row_version);
      expect(fresh._source_versions).not.toEqual(old._source_versions);
      for (const op of ['update', 'delete']) {
        expect((await save(op, old)).status).toBe(409);
        expect(await snapshot(['qty', 'note'])).toMatchObject({ qty: 5, note: 'line' });
        const header = await post('vf.order', 'read', { ids: [order], fields: ['name', 'lines'] });
        expect((await header.json()).records[0]).toMatchObject({ name: 'original', lines: [line] });
      }
      expect((await save('update', fresh)).status).toBe(200);
      expect((await snapshot(['qty'])).qty).toBe(7);
      expect((await post('vf.order', 'write', { ids: [order], values: { lines: [{ op: 'update', id: line, values: { qty: 8 } }] } })).status).toBe(200);
      const latest = await snapshot(['qty']);
      expect(latest.qty).toBe(8);
      expect((await save('delete', latest)).status).toBe(200);
      const remaining = await post('vf.source', 'read', { ids: [source], fields: ['qty'] });
      expect((await remaining.json()).records).toEqual([{ id: source, qty: 8 }]);
    });
    it('compares a relink plus edit with the destination the command will write', async () => {
      const env = (await app.get(EngineService).tenant(tenant)).env({ uid: 1 });
      const [otherSource] = (await env.model('vf.source').create({ qty: 20 })).ids;
      const [otherMiddle] = (await env.model('vf.middle').create({ source_id: otherSource })).ids;
      const [otherLine] = (await env.model('vf.line').create({ order_id: order, middle_id: otherMiddle })).ids;
      const old = await snapshot(['qty']);
      const fromDestination = await post('vf.line', 'read', { ids: [otherLine], fields: ['qty'], with_row_version: true });
      const destination = (await fromDestination.json()).records[0];
      const relink = (checks: unknown) => post('vf.order', 'write', { ids: [order], values: { lines: [
        { op: 'update', id: line, values: { middle_id: otherMiddle, qty: 21 }, check_version: old._row_version, check_sources: checks },
      ] } });
      expect((await relink(old._source_versions)).status).toBe(409);
      expect((await relink(destination._source_versions)).status).toBe(200);
      expect((await snapshot(['qty'])).qty).toBe(21);
    });
    it.each([false, true])('applies the order and delegated line together (destination changed: %s)', async changed => {
      const env = (await app.get(EngineService).tenant(tenant)).env({ uid: 1 });
      const [target] = (await env.model('vf.source').create({ qty: 20 })).ids;
      const [middle] = (await env.model('vf.middle').create({ source_id: target })).ids;
      const [targetOrder] = (await env.model('vf.order').create({ name: 'destination fixture' })).ids;
      const [targetLine] = (await env.model('vf.line').create({ order_id: targetOrder, middle_id: middle })).ids;
      const old = await snapshot(['middle_id', 'qty', 'note']);
      const lineResponse = await post('vf.line', 'read', { ids: [targetLine], fields: ['qty'], with_row_version: true });
      expect(lineResponse.status).toBe(200);
      const [destination] = (await lineResponse.json()).records;
      expect(destination.qty).toBe(20);
      if (changed) expect((await post('vf.source', 'write', { ids: [target], values: { qty: 25 } })).status).toBe(200);
      const response = await post('vf.order', 'write', { ids: [order], values: {
        name: 'changed header',
        lines: [{
          op: 'update', id: line, values: { middle_id: middle, note: 'changed note', qty: 21 },
          check_version: old._row_version, check_sources: destination._source_versions,
        }],
      } });
      expect(response.status).toBe(changed ? 409 : 200);
      const header = await post('vf.order', 'read', { ids: [order], fields: ['name', 'lines'] });
      expect((await header.json()).records[0]).toMatchObject({ name: changed ? 'original' : 'changed header', lines: [line] });
      const updated = await snapshot(['middle_id', 'qty', 'note']);
      expect(updated).toMatchObject(changed ? old : { middle_id: middle, note: 'changed note' });
      const quantities = await post('vf.source', 'read', { ids: [source, target], fields: ['qty'] });
      expect((await quantities.json()).records).toEqual([{ id: source, qty: 1 }, { id: target, qty: changed ? 25 : 21 }]);
    });
    it('only returns source versions for readable fields, and checks source access before comparing a submitted token', async () => {
      const local = await snapshot(['note'], employee);
      expect(local).not.toHaveProperty('_source_versions');
      expect((await post('vf.line', 'read', { ids: [line], fields: ['qty'], with_row_version: true }, employee)).status).toBe(403);
      const granted = await snapshot(['qty']);
      for (const checks of [granted._source_versions, { qty: '1:0' }]) {
        expect((await post('vf.order', 'write', { ids: [order], values: { lines: [
          { op: 'delete', id: line, check_version: local._row_version, check_sources: checks },
        ] } }, employee)).status).toBe(403);
      }
      expect(await snapshot(['qty'])).toMatchObject(granted);
    });
  });
}
