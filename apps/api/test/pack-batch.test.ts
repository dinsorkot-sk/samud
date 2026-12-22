import 'reflect-metadata';
import {
  MetadataStore,
  ModelRegistry,
  ValidationError,
  type Env,
  type TenantHandle,
} from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineService } from '../src/engine/engine.service';
import {
  PacksService,
  parseStarterPack,
  type PackResult,
  type StarterPack,
} from '../src/engine/packs.service';

const MAIN_TENANT = `pack_batch_${process.pid}`;
const OFFICIAL_TENANT = `pack_batch_th_${process.pid}`;

const OFFICIAL_TH_PACKS = [
  'th_accounting',
  'th_product',
  'th_inventory',
  'th_sales',
  'th_crm',
  'th_purchasing',
] as const;

type ApplyLockedFn = (
  handle: TenantHandle,
  freshEnv: () => Promise<Env>,
  pack: StarterPack,
  params: Record<string, number>,
  assertLocked?: () => Promise<void>,
) => Promise<PackResult>;

function makePack(name: string, steps: unknown[], version = '1.0.0'): StarterPack {
  return parseStarterPack(
    JSON.stringify({
      name,
      version,
      title: `${name} fixture`,
      description: 'Focused metadata batch test fixture',
      modules: ['base'],
      params: {},
      steps,
    }),
    `${name}.json`,
  );
}

async function chronologicalRevisions(handle: TenantHandle) {
  const { activeRevisionId, revisions } = await MetadataStore.for(handle).listRevisions();
  return { activeRevisionId, revisions: [...revisions].reverse() };
}

async function tableColumns(handle: TenantHandle, table: string): Promise<string[]> {
  const rows = await handle.driver.query<{ column_name: string }>({
    text: `SELECT column_name
           FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = $1
           ORDER BY column_name ASC`,
    params: [table],
  });
  return rows.map((r) => r.column_name);
}

async function studioSideRows(handle: TenantHandle, model: string) {
  const actions = await handle.driver.query<{ xml_id: string; type: string; model: string }>({
    text: `SELECT xml_id, type, model FROM nx_action WHERE module = 'studio' AND xml_id = $1`,
    params: [`studio.action_${model}`],
  });
  const menus = await handle.driver.query<{ xml_id: string; parent: string; action: string }>({
    text: `SELECT xml_id, parent, action FROM nx_menu WHERE module = 'studio' AND xml_id = $1`,
    params: [`studio.menu_${model}`],
  });
  const access = await handle.driver.query<{
    model: string;
    group_code: string;
    perm_read: boolean;
    perm_write: boolean;
    perm_create: boolean;
    perm_unlink: boolean;
  }>({
    text: `SELECT model, group_code, perm_read, perm_write, perm_create, perm_unlink
           FROM nx_access WHERE module = 'studio' AND model = $1`,
    params: [model],
  });
  return { actions, menus, access };
}

const INTERLEAVED_PACK = makePack('batch_interleaved', [
  // Schema run 1: steps 1-3 (3 steps -> 1 batch revision)
  { model: { name: 'x_bi_item', description: 'Interleaved Item' } },
  { field: { model: 'x_bi_item', name: 'x_name', type: 'char', required: true } },
  { field: { model: 'x_bi_item', name: 'x_qty', type: 'integer', default: 1 } },
  // Data step 4
  { record: { id: 'item_one', model: 'x_bi_item', values: { x_name: 'First', x_qty: 4 } } },
  // Schema run 2: steps 5-7 (3 steps -> 1 batch revision)
  { model: { name: 'x_bi_tag', description: 'Interleaved Tag' } },
  { field: { model: 'x_bi_tag', name: 'x_label', type: 'char', required: true } },
  { recName: { model: 'x_bi_tag', field: 'x_label' } },
  // Data & UI steps 8-10
  { record: { id: 'tag_one', model: 'x_bi_tag', values: { x_label: 'Priority' } } },
  { menu: { id: 'items', slug: 'batch-interleaved-items', name: 'Items', model: 'x_bi_item', parent: 'base.menu_settings' } },
  {
    view: {
      id: 'items_list',
      model: 'x_bi_item',
      type: 'list',
      arch: {
        tag: 'list',
        children: [
          { tag: 'field', attrs: { name: 'x_name' } },
          { tag: 'field', attrs: { name: 'x_qty' } },
        ],
      },
    },
  },
  // Schema run 3: steps 11-12 (2 steps -> 1 batch revision)
  { field: { model: 'x_bi_item', name: 'x_tag_id', type: 'many2one', comodel: 'x_bi_tag' } },
  {
    expressions: {
      model: 'x_bi_item',
      constraints: [{ name: 'x_qty_nonneg', expression: 'x_qty >= 0', fields: ['x_qty'], message: 'Quantity cannot be negative' }],
    },
  },
  // Data step 13
  { update: { model: 'x_bi_item', target: { $ref: 'item_one' }, values: { x_tag_id: { $ref: 'tag_one' } } } },
]);

describe('PacksService batched schema runs (#57)', { timeout: 120_000 }, () => {
  let engine: EngineService;
  let packs: PacksService;
  let handle: TenantHandle;
  const freshEnv = async () => handle.env({ uid: 1 });

  beforeAll(async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('SAMUD_DB', 'pglite');
    vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
    vi.stubEnv('SAMUD_TENANTS', `${MAIN_TENANT},${OFFICIAL_TENANT}`);
    vi.stubEnv('SAMUD_MODULES', 'base');

    engine = new EngineService();
    packs = new PacksService();
    handle = await engine.tenant(MAIN_TENANT);
  }, 60_000);

  afterAll(async () => {
    await engine?.onApplicationShutdown();
    vi.unstubAllEnvs();
  });

  it('writes one nx_metadata_revision per contiguous schema batch across interleaved data and UI steps', async () => {
    await MetadataStore.for(handle).getActiveRevision();
    const before = await chronologicalRevisions(handle);

    const swapSpy = vi.spyOn(handle.registry as ModelRegistry, 'swap');
    try {
      const first = await packs.apply(handle, freshEnv, INTERLEAVED_PACK, {});
      expect(first).toEqual({
        pack: 'batch_interleaved',
        version: '1.0.0',
        created: { models: 2, fields: 4, records: 2, menus: 1, views: 1 },
        updated: 3,
        unchanged: 0,
      });

      const afterFirst = await chronologicalRevisions(handle);
      const added = afterFirst.revisions.slice(before.revisions.length);
      expect(added.map((r) => r.summary)).toEqual([
        'Pack batch_interleaved steps 1-3',
        'Pack batch_interleaved steps 5-7',
        'Pack batch_interleaved steps 11-12',
      ]);
      expect(added.every((r) => r.status === 'published')).toBe(true);
      expect(afterFirst.activeRevisionId).toBe(added.at(-1)!.id);
      expect(swapSpy).toHaveBeenCalledTimes(3);
    } finally {
      swapSpy.mockRestore();
    }
  });

  it('creates 0 new revisions and 0 registry swaps on idempotent re-apply when nothing changed', async () => {
    const beforeReapply = await chronologicalRevisions(handle);
    const modelsBeforeReapply = handle.registry.models;
    const swapSpy = vi.spyOn(handle.registry as ModelRegistry, 'swap');

    try {
      const second = await packs.apply(handle, freshEnv, INTERLEAVED_PACK, {});
      expect(second).toEqual({
        pack: 'batch_interleaved',
        version: '1.0.0',
        created: { models: 0, fields: 0, records: 0, menus: 0, views: 0 },
        updated: 0,
        unchanged: 13,
      });

      const afterReapply = await chronologicalRevisions(handle);
      expect(afterReapply.revisions).toEqual(beforeReapply.revisions);
      expect(afterReapply.activeRevisionId).toBe(beforeReapply.activeRevisionId);
      expect(swapSpy).not.toHaveBeenCalled();
      expect(handle.registry.models).toBe(modelsBeforeReapply);
    } finally {
      swapSpy.mockRestore();
    }
  });

  it('resolves intra-batch references, one2many inverse, recName, merged expressions, stored computeExpr backfill, and Studio side rows', async () => {
    await MetadataStore.for(handle).getActiveRevision();
    const before = await chronologicalRevisions(handle);

    const pack = makePack('batch_intra', [
      // Batch 1 (steps 1-12): two related models, o2m inverse, recName, and two merged expressions steps
      { model: { name: 'x_ib_order', description: 'Batch Order' } },
      { model: { name: 'x_ib_line', description: 'Batch Order Line' } },
      { field: { model: 'x_ib_order', name: 'x_title', type: 'char', required: true } },
      { field: { model: 'x_ib_order', name: 'x_code', type: 'char' } },
      { field: { model: 'x_ib_order', name: 'x_note', type: 'char' } },
      { field: { model: 'x_ib_order', name: 'x_base_amt', type: 'integer', default: 0 } },
      { field: { model: 'x_ib_line', name: 'x_order_id', type: 'many2one', comodel: 'x_ib_order', required: true, ondelete: 'cascade' } },
      { field: { model: 'x_ib_line', name: 'x_qty', type: 'integer', default: 1 } },
      { field: { model: 'x_ib_order', name: 'x_line_ids', type: 'one2many', comodel: 'x_ib_line', inverseName: 'x_order_id' } },
      { recName: { model: 'x_ib_order', field: 'x_title' } },
      {
        expressions: {
          model: 'x_ib_order',
          onchange: { x_title: "[['x_code', x_title]]" },
          constraints: [{ name: 'x_base_nonneg', expression: 'x_base_amt >= 0', fields: ['x_base_amt'], message: 'Base amount must be nonnegative' }],
        },
      },
      {
        expressions: {
          model: 'x_ib_order',
          onchange: { x_code: "[['x_note', x_code]]" },
          constraints: [{ name: 'x_base_cap', expression: 'x_base_amt <= 1000', fields: ['x_base_amt'], message: 'Base amount exceeds cap' }],
        },
      },
      // Data steps 13-15: seed rows prior to Batch 2 stored compute backfill
      { record: { id: 'ord_1', model: 'x_ib_order', values: { x_title: 'SO-001', x_base_amt: 7 } } },
      { record: { id: 'ord_2', model: 'x_ib_order', values: { x_title: 'SO-002', x_base_amt: 15 } } },
      { record: { id: 'line_1', model: 'x_ib_line', values: { x_order_id: { $ref: 'ord_1' }, x_qty: 3 } } },
      // Batch 2 (steps 16-17): stored computeExpr backfilled after batch DDL
      {
        field: {
          model: 'x_ib_order',
          name: 'x_scaled_amt',
          type: 'integer',
          computeExpr: 'x_base_amt * 10',
          store: true,
          depends: ['x_base_amt'],
        },
      },
      { field: { model: 'x_ib_order', name: 'x_status_tag', type: 'char', default: 'ready' } },
    ]);

    const applied = await packs.apply(handle, freshEnv, pack, {});
    expect(applied).toEqual({
      pack: 'batch_intra',
      version: '1.0.0',
      created: { models: 2, fields: 9, records: 3, menus: 0, views: 0 },
      updated: 3,
      unchanged: 0,
    });

    const afterApply = await chronologicalRevisions(handle);
    expect(afterApply.revisions.slice(before.revisions.length).map((r) => r.summary)).toEqual([
      'Pack batch_intra steps 1-12',
      'Pack batch_intra steps 16-17',
    ]);

    const env = handle.env({ uid: 1 });
    // recName + one2many inverse + stored computeExpr backfill
    const orders = await env
      .model('x_ib_order')
      .searchRead([], ['x_title', 'display_name', 'x_base_amt', 'x_scaled_amt', 'x_line_ids'], { order: 'id asc' });
    expect(orders).toHaveLength(2);
    expect(orders[0]).toMatchObject({
      x_title: 'SO-001',
      display_name: 'SO-001',
      x_base_amt: 7,
      x_scaled_amt: 70,
    });
    expect((orders[0]!.x_line_ids as number[]).length).toBe(1);
    expect(orders[1]).toMatchObject({
      x_title: 'SO-002',
      display_name: 'SO-002',
      x_base_amt: 15,
      x_scaled_amt: 150,
      x_line_ids: [],
    });

    // Verify stored column was physically backfilled in SQL, not just computed on read
    const sqlRows = await handle.driver.query<{ x_title: string; x_scaled_amt: number }>({
      text: `SELECT x_title, x_scaled_amt FROM x_ib_order ORDER BY id ASC`,
      params: [],
    });
    expect(sqlRows).toEqual([
      { x_title: 'SO-001', x_scaled_amt: 70 },
      { x_title: 'SO-002', x_scaled_amt: 150 },
    ]);

    // Verify both merged expressions steps took effect (onchange cascades x_title -> x_code -> x_note, and both constraints apply)
    expect(await env.model('x_ib_order').onchange({ x_title: 'ALPHA' }, 'x_title')).toEqual({
      x_code: 'ALPHA',
      x_note: 'ALPHA',
    });
    expect(await env.model('x_ib_order').onchange({ x_code: 'BETA' }, 'x_code')).toEqual({ x_note: 'BETA' });
    await expect(env.model('x_ib_order').create({ x_title: 'Neg', x_base_amt: -1 })).rejects.toThrow(
      'Base amount must be nonnegative',
    );
    await expect(env.model('x_ib_order').create({ x_title: 'Cap', x_base_amt: 1001 })).rejects.toThrow(
      'Base amount exceeds cap',
    );

    // Verify createStudioModel side rows (nx_action, nx_menu, nx_access) for both batched models
    for (const model of ['x_ib_order', 'x_ib_line'] as const) {
      const side = await studioSideRows(handle, model);
      expect(side.actions).toEqual([{ xml_id: `studio.action_${model}`, type: 'window', model }]);
      expect(side.menus).toEqual([
        { xml_id: `studio.menu_${model}`, parent: 'base.menu_settings', action: `studio.action_${model}` },
      ]);
      expect(side.access).toEqual([
        {
          model,
          group_code: 'base.group_system',
          perm_read: true,
          perm_write: true,
          perm_create: true,
          perm_unlink: true,
        },
      ]);
    }
  });

  it('replays step-by-step on mid-batch non-lock failure (staging and DDL/backfill), commits earlier steps, and resumes cleanly', async () => {
    // Part A: Mid-batch staging failure on step 4 of a 5-step schema batch
    const stagePack = makePack('batch_replay_stage', [
      { model: { name: 'x_brs_doc', description: 'Replay Doc' } },
      { field: { model: 'x_brs_doc', name: 'x_title', type: 'char' } },
      { recName: { model: 'x_brs_doc', field: 'x_title' } },
      { field: { model: 'x_brs_doc', name: 'x_fail_me', type: 'char' } },
      { field: { model: 'x_brs_doc', name: 'x_after_fail', type: 'char' } },
      {
        record: {
          id: 'doc_1',
          model: 'x_brs_doc',
          values: { x_title: 'Resumed', x_fail_me: 'Fixed', x_after_fail: 'Tail' },
        },
      },
    ]);

    const originalQuery = handle.driver.query.bind(handle.driver);
    const querySpy = vi.spyOn(handle.driver, 'query').mockImplementation((sql) => {
      if (
        sql.text.includes('INSERT INTO nx_field (') &&
        sql.params[0] === 'x_brs_doc' &&
        sql.params[1] === 'x_fail_me'
      ) {
        return Promise.reject(new ValidationError('injected x_fail_me failure'));
      }
      return originalQuery(sql);
    });
    const batchSpy = vi.spyOn(MetadataStore.prototype, 'batch');

    try {
      await expect(packs.apply(handle, freshEnv, stagePack, {})).rejects.toThrow(
        "Pack 'batch_replay_stage' failed at step 4 (field x_brs_doc.x_fail_me); completed steps 1-3 of 6: injected x_fail_me failure",
      );
      // 1 multi-step batch attempt (rolled back) + 4 per-step replay calls (steps 1-3 committed, step 4 failed)
      expect(batchSpy).toHaveBeenCalledTimes(5);

      // Registry and DB match with steps 1-3 committed and steps 4-6 absent
      expect(handle.registry.models.has('x_brs_doc')).toBe(true);
      const liveModel = handle.registry.get('x_brs_doc');
      expect(liveModel.def.recName).toBe('x_title');
      expect(liveModel.fields.has('x_title')).toBe(true);
      expect(liveModel.fields.has('x_fail_me')).toBe(false);
      expect(liveModel.fields.has('x_after_fail')).toBe(false);

      const dbFields = await handle.driver.query<{ name: string }>({
        text: `SELECT name FROM nx_field WHERE model = 'x_brs_doc' ORDER BY name ASC`,
        params: [],
      });
      expect(dbFields.map((f) => f.name)).toEqual(['x_title']);
      const colsBeforeRetry = await tableColumns(handle, 'x_brs_doc');
      expect(colsBeforeRetry).toContain('x_title');
      expect(colsBeforeRetry).not.toContain('x_fail_me');
      expect(colsBeforeRetry).not.toContain('x_after_fail');

      const side = await studioSideRows(handle, 'x_brs_doc');
      expect(side.actions).toHaveLength(1);
      expect(side.menus).toHaveLength(1);
      expect(side.access).toHaveLength(1);

      // Clear fault and retry: steps 1-3 are unchanged, steps 4-5 commit as a batch, step 6 creates record
      querySpy.mockRestore();
      const resumed = await packs.apply(handle, freshEnv, stagePack, {});
      expect(resumed).toEqual({
        pack: 'batch_replay_stage',
        version: '1.0.0',
        created: { models: 0, fields: 2, records: 1, menus: 0, views: 0 },
        updated: 0,
        unchanged: 3,
      });

      const colsAfterRetry = await tableColumns(handle, 'x_brs_doc');
      expect(colsAfterRetry).toEqual(expect.arrayContaining(['x_title', 'x_fail_me', 'x_after_fail']));
      expect(handle.registry.get('x_brs_doc').fields.has('x_fail_me')).toBe(true);
      expect(handle.registry.get('x_brs_doc').fields.has('x_after_fail')).toBe(true);
      const rows = await handle
        .env({ uid: 1 })
        .model('x_brs_doc')
        .searchRead([], ['x_title', 'x_fail_me', 'x_after_fail']);
      expect(rows).toMatchObject([{ x_title: 'Resumed', x_fail_me: 'Fixed', x_after_fail: 'Tail' }]);
    } finally {
      querySpy.mockRestore();
      batchSpy.mockRestore();
    }

    // Part B: Mid-batch flush-time failure (unique stored compute backfill collision on existing duplicate rows)
    const ddlPack = makePack('batch_replay_ddl', [
      { model: { name: 'x_brd_item' } },
      { field: { model: 'x_brd_item', name: 'x_key', type: 'char', required: true } },
      { record: { id: 'r1', model: 'x_brd_item', values: { x_key: 'DUP' }, noupdate: true } },
      { record: { id: 'r2', model: 'x_brd_item', values: { x_key: 'DUP' }, noupdate: true } },
      { field: { model: 'x_brd_item', name: 'x_ok_before', type: 'char' } },
      {
        field: {
          model: 'x_brd_item',
          name: 'x_uniq_copy',
          type: 'char',
          computeExpr: 'x_key',
          store: true,
          depends: ['x_key'],
          unique: true,
        },
      },
      { field: { model: 'x_brd_item', name: 'x_ok_after', type: 'char' } },
    ]);

    await expect(packs.apply(handle, freshEnv, ddlPack, {})).rejects.toThrow(
      /Pack 'batch_replay_ddl' failed at step 6 \(field x_brd_item\.x_uniq_copy\); completed steps 1-5 of 7/,
    );
    expect(handle.registry.get('x_brd_item').fields.has('x_ok_before')).toBe(true);
    expect(handle.registry.get('x_brd_item').fields.has('x_uniq_copy')).toBe(false);
    expect(handle.registry.get('x_brd_item').fields.has('x_ok_after')).toBe(false);
    expect(await tableColumns(handle, 'x_brd_item')).toContain('x_ok_before');
    expect(await tableColumns(handle, 'x_brd_item')).not.toContain('x_uniq_copy');
    expect(await tableColumns(handle, 'x_brd_item')).not.toContain('x_ok_after');

    // Resolve data collision and retry cleanly
    const env = handle.env({ uid: 1 });
    const existing = await env.model('x_brd_item').search([], { order: 'id asc' });
    await env.model('x_brd_item').browse(existing.ids[1]!).write({ x_key: 'UNIQ' });

    const ddlResumed = await packs.apply(handle, freshEnv, ddlPack, {});
    expect(ddlResumed).toEqual({
      pack: 'batch_replay_ddl',
      version: '1.0.0',
      created: { models: 0, fields: 2, records: 0, menus: 0, views: 0 },
      updated: 0,
      unchanged: 5,
    });
    const finalItems = await handle
      .env({ uid: 1 })
      .model('x_brd_item')
      .searchRead([], ['x_key', 'x_uniq_copy'], { order: 'id asc' });
    expect(finalItems.map((r) => [r.x_key, r.x_uniq_copy])).toEqual([
      ['DUP', 'DUP'],
      ['UNIQ', 'UNIQ'],
    ]);
  });

  it('neither commits nor replays on mid-batch lock loss, reporting completed = batchStart and keeping registry unchanged', async () => {
    const applyLocked = (packs as unknown as { applyLocked: ApplyLockedFn }).applyLocked.bind(packs);

    // Case 1: Lock lost mid-Batch 2 after Batch 1 (steps 1-2) and Record (step 3) already committed (batchStart = 3)
    const pack = makePack('batch_lock_loss', [
      { model: { name: 'x_bll_kept' } },
      { field: { model: 'x_bll_kept', name: 'x_name', type: 'char' } },
      { record: { id: 'kept_row', model: 'x_bll_kept', values: { x_name: 'Before lock loss' } } },
      { model: { name: 'x_bll_lost', description: 'Uncommitted model' } },
      { field: { model: 'x_bll_lost', name: 'x_one', type: 'char' } },
      { field: { model: 'x_bll_lost', name: 'x_two', type: 'char' } },
    ]);

    await MetadataStore.for(handle).getActiveRevision();
    const revisionsBefore = await chronologicalRevisions(handle);

    let lockCalls = 0;
    let modelsAtBatch2Start: TenantHandle['registry']['models'] | undefined;
    // Call sequence:
    // 1: version reservation
    // 2, 3, 4: Batch 1 (before step 1, before step 2, pre-commit Batch 1)
    // 5: before step 3 (record kept_row)
    // 6: Batch 2 start (before step 4: model x_bll_lost)
    // 7: Batch 2 (before step 5: field x_bll_lost.x_one) -> x_bll_lost + side rows already staged in tx
    // 8: Batch 2 (before step 6: field x_bll_lost.x_two) -> throw simulated lock loss!
    const assertLocked = async () => {
      lockCalls++;
      if (lockCalls === 6) {
        modelsAtBatch2Start = handle.registry.models;
      }
      if (lockCalls === 8) {
        throw new Error('simulated pack advisory lock lost');
      }
    };

    const batchSpy = vi.spyOn(MetadataStore.prototype, 'batch');
    try {
      await expect(applyLocked(handle, freshEnv, pack, {}, assertLocked)).rejects.toThrow(
        "Pack 'batch_lock_loss' failed at step 4 (model x_bll_lost); completed steps 1-3 of 6: Internal server error",
      );

      // Stopped immediately: no replay calls to assertLocked or MetadataStore.batch
      expect(lockCalls).toBe(8);
      expect(batchSpy).toHaveBeenCalledTimes(2);

      // Registry reference is identical to Batch 2 start; uncommitted model and side rows rolled back
      expect(modelsAtBatch2Start).toBeDefined();
      expect(handle.registry.models).toBe(modelsAtBatch2Start);
      expect(handle.registry.models.has('x_bll_kept')).toBe(true);
      expect(handle.registry.models.has('x_bll_lost')).toBe(false);

      expect(
        await handle.driver.query({ text: `SELECT 1 FROM nx_model WHERE name = 'x_bll_lost'`, params: [] }),
      ).toHaveLength(0);
      expect(
        await handle.driver.query({ text: `SELECT 1 FROM nx_field WHERE model = 'x_bll_lost'`, params: [] }),
      ).toHaveLength(0);
      expect(await tableColumns(handle, 'x_bll_lost')).toEqual([]);
      const side = await studioSideRows(handle, 'x_bll_lost');
      expect(side.actions).toHaveLength(0);
      expect(side.menus).toHaveLength(0);
      expect(side.access).toHaveLength(0);

      // Only Batch 1 wrote a revision; Batch 2 wrote none
      const revisionsAfterLoss = await chronologicalRevisions(handle);
      expect(revisionsAfterLoss.revisions.slice(revisionsBefore.revisions.length).map((r) => r.summary)).toEqual([
        'Pack batch_lock_loss steps 1-2',
      ]);
    } finally {
      batchSpy.mockRestore();
    }

    // Retry after lock recovery resumes cleanly from step 4
    const recovered = await packs.apply(handle, freshEnv, pack, {});
    expect(recovered).toEqual({
      pack: 'batch_lock_loss',
      version: '1.0.0',
      created: { models: 1, fields: 2, records: 0, menus: 0, views: 0 },
      updated: 0,
      unchanged: 3,
    });
    expect(handle.registry.models.has('x_bll_lost')).toBe(true);

    // Case 2: Lock lost at the final pre-commit check of Batch 1 (batchStart = 0, after all steps staged)
    const firstBatchPack = makePack('batch_lock_loss_zero', [
      { model: { name: 'x_bll_zero' } },
      { field: { model: 'x_bll_zero', name: 'x_code', type: 'char' } },
    ]);
    const modelsBeforeZero = handle.registry.models;
    const revsBeforeZero = await chronologicalRevisions(handle);
    let zeroCalls = 0;
    const batchZeroSpy = vi.spyOn(MetadataStore.prototype, 'batch');
    try {
      // 1: version reservation, 2: before step 1, 3: before step 2, 4: post-loop pre-commit check -> throw
      await expect(
        applyLocked(handle, freshEnv, firstBatchPack, {}, async () => {
          zeroCalls++;
          if (zeroCalls === 4) throw new Error('simulated pre-commit lock loss');
        }),
      ).rejects.toThrow(
        "Pack 'batch_lock_loss_zero' failed at step 1 (model x_bll_zero); no steps completed: Internal server error",
      );
      expect(zeroCalls).toBe(4);
      expect(batchZeroSpy).toHaveBeenCalledTimes(1);
      expect(handle.registry.models).toBe(modelsBeforeZero);
      expect(handle.registry.models.has('x_bll_zero')).toBe(false);
      expect((await chronologicalRevisions(handle)).revisions).toEqual(revsBeforeZero.revisions);
    } finally {
      batchZeroSpy.mockRestore();
    }
  });

  it('writes 8 schema-run revisions (9 total with Initial live state) across all 6 official Thai packs and 0 on re-apply', async () => {
    const thHandle = await engine.tenant(OFFICIAL_TENANT);
    const thFreshEnv = async () => thHandle.env({ uid: 1 });
    const [companyId] = (await thHandle.env({ uid: 1 }).model('res.company').search([], { limit: 1, order: 'id' })).ids;
    expect(companyId).toBeTypeOf('number');

    expect((await chronologicalRevisions(thHandle)).revisions).toEqual([]);

    const perPackCounts: Record<string, number> = {};
    for (const name of OFFICIAL_TH_PACKS) {
      const beforeCount = (await chronologicalRevisions(thHandle)).revisions.length;
      const loaded = await packs.load(name);
      await packs.apply(thHandle, thFreshEnv, loaded, { company: companyId! });
      const afterCount = (await chronologicalRevisions(thHandle)).revisions.length;
      // First metadata mutation on an untouched tenant also establishes 'Initial live state'
      perPackCounts[name] = beforeCount === 0 ? afterCount - 1 : afterCount - beforeCount;
    }

    expect(perPackCounts).toEqual({
      th_accounting: 1,
      th_product: 1,
      th_inventory: 1,
      th_sales: 3,
      th_crm: 1,
      th_purchasing: 1,
    });

    const afterAll6 = await chronologicalRevisions(thHandle);
    expect(afterAll6.revisions.map((r) => r.summary)).toEqual([
      'Initial live state',
      'Pack th_accounting steps 4-178',
      'Pack th_product steps 1-46',
      'Pack th_inventory steps 3-115',
      'Pack th_sales steps 3-79',
      'Pack th_sales steps 136-206',
      'Live metadata change',
      'Pack th_crm steps 2-47',
      'Pack th_purchasing steps 3-99',
    ]);

    // Re-applying th_sales (2 multi-step batches + 1 single-step schema run) writes 0 new revisions
    const salesPack = await packs.load('th_sales');
    const reapplied = await packs.apply(thHandle, thFreshEnv, salesPack, { company: companyId! });
    expect(reapplied.created).toEqual({ models: 0, fields: 0, records: 0, menus: 0, views: 0 });
    expect(reapplied.unchanged).toBeGreaterThan(0);
    const afterReapply = await chronologicalRevisions(thHandle);
    expect(afterReapply.revisions).toEqual(afterAll6.revisions);
    expect(afterReapply.activeRevisionId).toBe(afterAll6.activeRevisionId);
  }, 120_000);
});