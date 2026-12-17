/**
 * A write in another env on the same driver drops rows from every cache of the group. When that happens while a
 * read awaits its load, the read must still return the rows instead of failing on a missing cache entry
 * (seen as "Cannot read properties of undefined" 500s under parallel E2E load).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgliteTenantManager, type ModelDef, type TenantHandle } from '../src/index.js';

const models: ModelDef[] = [
  { name: 'cr.item', origin: 'module', recName: 'name', fields: { name: { type: 'char', required: true }, qty: { type: 'integer' } } },
];

let manager: PgliteTenantManager;
let handle: TenantHandle;

beforeAll(async () => {
  manager = new PgliteTenantManager({ models: async () => models });
  handle = await manager.open('cache-race-read');
});

afterAll(async () => {
  await manager.closeAll();
});

describe('read while another env invalidates the shared cache', () => {
  it('returns every row when the cache entry is dropped right after the load', async () => {
    const writer = handle.env({ uid: 1 });
    const ids = (await writer.model('cr.item').create([{ name: 'A', qty: 1 }, { name: 'B', qty: 2 }])).ids;
    const reader = handle.env({ uid: 1 });
    type Internals = { db: { query: (...args: unknown[]) => Promise<unknown> }; cache: { get: (model: string, id: number) => unknown; invalidate: (model: string, ids: number[]) => void } };
    const r = reader as unknown as Internals;
    const w = writer as unknown as Internals;
    const query = r.db.query.bind(r.db);
    const get = r.cache.get.bind(r.cache);
    let loaded = false;
    let dropped = 0;
    r.db.query = async (...args: unknown[]) => {
      const result = await query(...args);
      if (String((args[0] as { text?: string })?.text ?? '').includes('"cr_item"')) loaded = true;
      return result;
    };
    // emulate another env's write landing after the load and before the rows are taken from the cache
    r.cache.get = (model: string, id: number) => {
      if (loaded && model === 'cr.item' && dropped === 0) {
        dropped++;
        w.cache.invalidate('cr.item', [...ids]);
      }
      return get(model, id);
    };
    try {
      const rows = await reader.model('cr.item').browse(ids).read(['name', 'qty', 'display_name']);
      expect(dropped).toBe(1);
      expect(rows.map((r) => [r.name, r.qty, r.display_name])).toEqual([['A', 1, 'A'], ['B', 2, 'B']]);
    } finally {
      r.db.query = query;
      r.cache.get = get;
    }
  });
});
