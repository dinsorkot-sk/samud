import 'reflect-metadata';
import { ButtonService, type Env, type TenantHandle } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineService } from '../src/engine/engine.service';
import { PacksService } from '../src/engine/packs.service';

describe('th_mrp V09-T2 starter pack flow', { timeout: 180_000 }, () => {
  const TENANT = `mrp_flow_${Date.now().toString(36)}`;
  let engine: EngineService;
  let packs: PacksService;
  let handle: TenantHandle;
  let su: Env;
  let companyA: number;
  let companyB: number;
  let userA: Env;
  let managerA: Env;
  let managerB: Env;
  let locStockA: number;
  let locVendA: number;
  let uomUnitId: number;
  let wcAssyA: number;
  let wcAssyB: number;
  let legProductId: number;
  let seatProductId: number;
  let chairProductId: number;
  let chairBomId: number;

  const idOf = (v: unknown): number | null => {
    if (Array.isArray(v)) return typeof v[0] === 'number' ? v[0] : null;
    return typeof v === 'number' ? v : null;
  };

  async function createProduct(name: string, sku: string, companyId: number): Promise<number> {
    const [tmplId] = (await su.model('x_product_template').create({
      x_name: name,
      x_uom_id: uomUnitId,
      x_tracking: 'none',
      x_company_id: companyId,
    })).ids;
    const [prodId] = (await su.model('x_product').create({
      x_name: name,
      x_sku: sku,
      x_template_id: tmplId,
      x_company_id: companyId,
    })).ids;
    return prodId!;
  }

  async function receiveStock(productId: number, qty: number, unitCost: number): Promise<void> {
    const [pickId] = (await su.model('x_stock_picking').create({
      x_picking_type: 'incoming',
      x_location_id: locVendA,
      x_location_dest_id: locStockA,
      x_company_id: companyA,
    })).ids;
    await su.model('x_stock_move').create({
      x_picking_id: pickId,
      x_name: `Initial receipt ${productId}`,
      x_product_id: productId,
      x_uom_id: uomUnitId,
      x_qty: qty,
      x_price_unit: unitCost,
      x_location_id: locVendA,
      x_location_dest_id: locStockA,
      x_company_id: companyA,
    });
    await new ButtonService(su).execute('x_stock_picking', [pickId!], { action: 'th_inventory.picking_validate' });
  }

  async function onHandQty(productId: number): Promise<{ qty: number; avgCost: number }> {
    const [q] = await su.model('x_stock_quant').searchRead(
      [['x_product_id', '=', productId], ['x_location_id', '=', locStockA]],
      ['x_qty', 'x_avg_cost'],
      { limit: 1 },
    );
    return { qty: Number(q?.x_qty ?? 0), avgCost: Number(q?.x_avg_cost ?? 0) };
  }

  beforeAll(async () => {
    vi.stubEnv('SAMUD_DB', 'pglite');
    vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
    vi.stubEnv('SAMUD_TENANTS', TENANT);
    vi.stubEnv('SAMUD_MODULES', 'base');

    engine = new EngineService();
    packs = new PacksService();
    handle = await engine.tenant(TENANT);
    su = handle.env({ uid: 1 });

    [companyA] = (await su.model('res.company').search([], { limit: 1, order: 'id' })).ids;
    const [thbId] = (await su.withContext({ activeTest: false }).model('res.currency').search([['name', '=', 'THB']], { limit: 1 })).ids;
    expect(thbId).toBeGreaterThan(0);
    await su.withContext({ activeTest: false }).model('res.currency').browse(thbId!).write({ active: true });
    await su.model('res.company').browse(companyA!).write({ currency_id: thbId });

    [companyB] = (await su.model('res.company').create({
      name: 'Rayong Factory Co., Ltd.',
      currency_id: thbId,
    })).ids;

    const freshEnv = async () => handle.env({ uid: 1 });
    for (const packName of ['th_accounting', 'th_product', 'th_inventory', 'th_mrp'] as const) {
      await packs.apply(handle, freshEnv, await packs.load(packName), { company: companyA! });
    }
    // Apply th_inventory + th_mrp to companyB for multi-company isolation tests
    for (const packName of ['th_inventory', 'th_mrp'] as const) {
      await packs.apply(handle, freshEnv, await packs.load(packName), { company: companyB! });
    }

    const [mrpUserGroupId] = (await su.model('res.groups').search([['code', '=', 'th_mrp.user']], { limit: 1 })).ids;
    const [mrpMgrGroupId] = (await su.model('res.groups').search([['code', '=', 'th_mrp.manager']], { limit: 1 })).ids;
    expect(mrpUserGroupId).toBeGreaterThan(0);
    expect(mrpMgrGroupId).toBeGreaterThan(0);

    const [uidUserA] = (await su.model('res.users').create({
      name: 'MRP Operator A',
      login: 'mrp.user.a@samud.test',
      company_id: companyA,
      company_ids: [companyA!],
      group_ids: [{ op: 'set', ids: [mrpUserGroupId!] }],
    })).ids;
    const [uidMgrA] = (await su.model('res.users').create({
      name: 'MRP Manager A',
      login: 'mrp.mgr.a@samud.test',
      company_id: companyA,
      company_ids: [companyA!],
      group_ids: [{ op: 'set', ids: [mrpMgrGroupId!] }],
    })).ids;
    const [uidMgrB] = (await su.model('res.users').create({
      name: 'MRP Manager B',
      login: 'mrp.mgr.b@samud.test',
      company_id: companyB,
      company_ids: [companyB!],
      group_ids: [{ op: 'set', ids: [mrpMgrGroupId!] }],
    })).ids;

    userA = handle.env({ uid: uidUserA!, companyIds: [companyA!] });
    managerA = handle.env({ uid: uidMgrA!, companyIds: [companyA!] });
    managerB = handle.env({ uid: uidMgrB!, companyIds: [companyB!] });

    const locsA = await su.model('x_stock_location').searchRead(
      [['x_company_id', '=', companyA]],
      ['id', 'x_usage', 'x_code'],
    );
    locStockA = locsA.find((l) => l.x_usage === 'internal')!.id as number;
    locVendA = locsA.find((l) => l.x_usage === 'supplier')!.id as number;
    expect(locsA.find((l) => l.x_code === 'PROD')).toBeTruthy();

    const [wcA] = await su.model('x_mrp_workcenter').searchRead(
      [['x_company_id', '=', companyA], ['x_code', '=', 'WC-ASSY']],
      ['id', 'x_name'],
      { limit: 1 },
    );
    expect(wcA?.x_name).toBe('Assembly Line');
    wcAssyA = Number(wcA!.id);

    const [wcB] = await su.model('x_mrp_workcenter').searchRead(
      [['x_company_id', '=', companyB], ['x_code', '=', 'WC-ASSY']],
      ['id', 'x_name'],
      { limit: 1 },
    );
    expect(wcB?.x_name).toBe('Assembly Line');
    wcAssyB = Number(wcB!.id);

    [uomUnitId] = (await su.model('x_uom').search([], { limit: 1 })).ids;
    legProductId = await createProduct('Chair Leg', 'RAW-LEG', companyA!);
    seatProductId = await createProduct('Chair Seat', 'RAW-SEAT', companyA!);
    chairProductId = await createProduct('Wooden Chair', 'FG-CHAIR', companyA!);

    // Seed raw materials in stock: 50 Legs @ 50 THB, 20 Seats @ 200 THB
    await receiveStock(legProductId, 50, 50);
    await receiveStock(seatProductId, 20, 200);

    // Create BoM: 1 Chair = 4 Legs + 1 Seat
    [chairBomId] = (await managerA.model('x_mrp_bom').create({
      x_name: 'Wooden Chair BoM',
      x_product_id: chairProductId,
      x_qty: 1,
      x_company_id: companyA,
    })).ids;
    await managerA.model('x_mrp_bom_line').create({
      x_bom_id: chairBomId,
      x_component_id: legProductId,
      x_qty: 4,
      x_company_id: companyA,
    });
    await managerA.model('x_mrp_bom_line').create({
      x_bom_id: chairBomId,
      x_component_id: seatProductId,
      x_qty: 1,
      x_company_id: companyA,
    });
  }, 360_000);

  afterAll(async () => {
    await engine?.onApplicationShutdown();
    vi.unstubAllEnvs();
  });

  it('runs full BoM -> MO confirm (explode + WO) -> start -> produce & consume -> stock update and locks done MO', async () => {
    const [bom] = await managerA.model('x_mrp_bom').browse(chairBomId).read(['x_code', 'x_name']);
    expect(String(bom?.x_code)).toMatch(/^BOM\/\d{4}$/);

    // 1. Operator creates MO for 5 Chairs
    const [moId] = (await userA.model('x_mrp_production').create({
      x_bom_id: chairBomId,
      x_product_id: chairProductId,
      x_qty_planned: 5,
      x_workcenter_id: wcAssyA,
      x_date_planned: '2026-12-31',
      x_company_id: companyA,
    })).ids;

    const [moDraft] = await userA.model('x_mrp_production').browse(moId!).read(['x_name', 'x_state', 'x_qty_produced']);
    expect(String(moDraft?.x_name)).toMatch(/^MO\/\d{4}$/);
    expect(moDraft?.x_state).toBe('draft');
    expect(moDraft?.x_qty_produced).toBe(0);

    // 2. Confirm MO -> explodes BoM (20 Legs + 5 Seats) & creates Work Order
    await new ButtonService(userA).execute('x_mrp_production', [moId!], { action: 'th_mrp.mo_confirm' });

    const [moConfirmed] = await userA.model('x_mrp_production').browse(moId!).read(['x_state']);
    expect(moConfirmed?.x_state).toBe('confirmed');

    const moveLines = await userA.model('x_mrp_move_line').searchRead(
      [['x_production_id', '=', moId]],
      ['x_component_id', 'x_qty_required', 'x_qty_consumed', 'x_state'],
      { order: 'id asc' },
    );
    expect(moveLines).toHaveLength(2);
    const legLine = moveLines.find((l) => idOf(l.x_component_id) === legProductId);
    const seatLine = moveLines.find((l) => idOf(l.x_component_id) === seatProductId);
    expect(legLine?.x_qty_required).toBe(20);
    expect(legLine?.x_qty_consumed).toBe(0);
    expect(legLine?.x_state).toBe('draft');
    expect(seatLine?.x_qty_required).toBe(5);
    expect(seatLine?.x_qty_consumed).toBe(0);
    expect(seatLine?.x_state).toBe('draft');

    const workorders = await userA.model('x_mrp_workorder').searchRead(
      [['x_production_id', '=', moId]],
      ['x_name', 'x_workcenter_id', 'x_state'],
    );
    expect(workorders).toHaveLength(1);
    expect(String(workorders[0]?.x_name)).toMatch(/^WO\/\d{4}$/);
    expect(idOf(workorders[0]?.x_workcenter_id)).toBe(wcAssyA);
    expect(workorders[0]?.x_state).toBe('pending');

    // 3. Start Production -> MO & WO become in_progress
    await new ButtonService(userA).execute('x_mrp_production', [moId!], { action: 'th_mrp.mo_start' });
    const [moStarted] = await userA.model('x_mrp_production').browse(moId!).read(['x_state']);
    expect(moStarted?.x_state).toBe('in_progress');
    const [woStarted] = await userA.model('x_mrp_workorder').browse(Number(workorders[0]!.id)).read(['x_state']);
    expect(woStarted?.x_state).toBe('in_progress');

    // 4. Non-manager RBAC cannot complete production
    await expect(
      new ButtonService(userA).execute('x_mrp_production', [moId!], { action: 'th_mrp.mo_produce' }),
    ).rejects.toThrow();

    // 5. Manager completes Produce & Consume
    await new ButtonService(managerA).execute('x_mrp_production', [moId!], { action: 'th_mrp.mo_produce' });

    const [moDone] = await managerA.model('x_mrp_production').browse(moId!).read([
      'x_state', 'x_qty_produced', 'x_date_finished', 'x_consume_picking_id', 'x_produce_picking_id',
    ]);
    expect(moDone?.x_state).toBe('done');
    expect(moDone?.x_qty_produced).toBe(5);
    expect(moDone?.x_date_finished).toBeTruthy();
    expect(idOf(moDone?.x_consume_picking_id)).toBeGreaterThan(0);
    expect(idOf(moDone?.x_produce_picking_id)).toBeGreaterThan(0);

    // Component lines marked consumed
    const consumedLines = await managerA.model('x_mrp_move_line').searchRead(
      [['x_production_id', '=', moId]],
      ['x_component_id', 'x_qty_required', 'x_qty_consumed', 'x_state'],
    );
    expect(consumedLines.find((l) => idOf(l.x_component_id) === legProductId)).toMatchObject({
      x_qty_consumed: 20,
      x_state: 'consumed',
    });
    expect(consumedLines.find((l) => idOf(l.x_component_id) === seatProductId)).toMatchObject({
      x_qty_consumed: 5,
      x_state: 'consumed',
    });

    // Work order marked done
    const [woDone] = await managerA.model('x_mrp_workorder').browse(Number(workorders[0]!.id)).read(['x_state']);
    expect(woDone?.x_state).toBe('done');

    // Stock levels updated: Legs 50 - 20 = 30, Seats 20 - 5 = 15, Chairs 0 + 5 = 5 (AVCO 400 THB)
    expect((await onHandQty(legProductId)).qty).toBe(30);
    expect((await onHandQty(seatProductId)).qty).toBe(15);
    const chairStock = await onHandQty(chairProductId);
    expect(chairStock.qty).toBe(5);
    expect(chairStock.avgCost).toBeCloseTo(400, 2);

    // 6. Done MO is locked against double production, edits, and deletion
    await expect(
      new ButtonService(managerA).execute('x_mrp_production', [moId!], { action: 'th_mrp.mo_produce' }),
    ).rejects.toThrow();
    await expect(
      managerA.model('x_mrp_production').browse(moId!).write({ x_qty_planned: 99 }),
    ).rejects.toThrow();
    await expect(
      managerA.model('x_mrp_production').browse(moId!).unlink(),
    ).rejects.toThrow();
  });

  it('flags overdue confirmed/in_progress MOs via ir.cron run_now', async () => {
    // Create an overdue MO (past date) and an on-time MO (future date)
    const [overdueMoId] = (await userA.model('x_mrp_production').create({
      x_bom_id: chairBomId,
      x_product_id: chairProductId,
      x_qty_planned: 1,
      x_workcenter_id: wcAssyA,
      x_date_planned: '2020-01-15',
      x_company_id: companyA,
    })).ids;
    const [futureMoId] = (await userA.model('x_mrp_production').create({
      x_bom_id: chairBomId,
      x_product_id: chairProductId,
      x_qty_planned: 1,
      x_workcenter_id: wcAssyA,
      x_date_planned: '2099-12-31',
      x_company_id: companyA,
    })).ids;

    await new ButtonService(userA).execute('x_mrp_production', [overdueMoId!], { action: 'th_mrp.mo_confirm' });
    await new ButtonService(userA).execute('x_mrp_production', [futureMoId!], { action: 'th_mrp.mo_confirm' });

    const cronRecs = await su.model('ir.cron').search([['key', '=', 'th_mrp.cron_flag_overdue_mo']]);
    expect(cronRecs.ids).toHaveLength(1);

    const results = (await cronRecs.call('run_now')) as Array<{ id: number; key: string; ok: boolean; error: string | null }>;
    expect(results).toHaveLength(1);
    expect(results[0]?.ok).toBe(true);
    expect(results[0]?.error).toBeNull();

    const [overdueAfter] = await su.model('x_mrp_production').browse(overdueMoId!).read(['x_is_overdue']);
    const [futureAfter] = await su.model('x_mrp_production').browse(futureMoId!).read(['x_is_overdue']);
    expect(overdueAfter?.x_is_overdue).toBe(true);
    expect(futureAfter?.x_is_overdue).toBe(false);

    // Also verify cancelling a confirmed MO cancels its move lines and work order
    await new ButtonService(userA).execute('x_mrp_production', [futureMoId!], { action: 'th_mrp.mo_cancel' });
    const [cancelledMo] = await userA.model('x_mrp_production').browse(futureMoId!).read(['x_state']);
    expect(cancelledMo?.x_state).toBe('cancelled');
    const cancelledLines = await userA.model('x_mrp_move_line').searchRead(
      [['x_production_id', '=', futureMoId]],
      ['x_state'],
    );
    expect(cancelledLines.every((l) => l.x_state === 'cancelled')).toBe(true);
    const cancelledWos = await userA.model('x_mrp_workorder').searchRead(
      [['x_production_id', '=', futureMoId]],
      ['x_state'],
    );
    expect(cancelledWos.every((w) => w.x_state === 'cancelled')).toBe(true);
  });

  it('enforces multi-company isolation across all 6 MRP models', async () => {
    const productB = await createProduct('Company B Table', 'FG-TBL-B', companyB!);
    const compB = await createProduct('Company B Wood', 'RAW-WOOD-B', companyB!);
    const [bomBId] = (await managerB.model('x_mrp_bom').create({
      x_name: 'Table BoM B',
      x_product_id: productB,
      x_qty: 1,
      x_company_id: companyB,
    })).ids;
    const [bomLineBId] = (await managerB.model('x_mrp_bom_line').create({
      x_bom_id: bomBId,
      x_component_id: compB,
      x_qty: 2,
      x_company_id: companyB,
    })).ids;
    const [moBId] = (await managerB.model('x_mrp_production').create({
      x_bom_id: bomBId,
      x_product_id: productB,
      x_qty_planned: 2,
      x_workcenter_id: wcAssyB,
      x_company_id: companyB,
    })).ids;
    await new ButtonService(managerB).execute('x_mrp_production', [moBId!], { action: 'th_mrp.mo_confirm' });

    // Manager A cannot see any of Company B's MRP records
    expect((await managerA.model('x_mrp_workcenter').search([['id', '=', wcAssyB]])).ids).toEqual([]);
    expect((await managerA.model('x_mrp_bom').search([['id', '=', bomBId]])).ids).toEqual([]);
    expect((await managerA.model('x_mrp_bom_line').search([['id', '=', bomLineBId]])).ids).toEqual([]);
    expect((await managerA.model('x_mrp_production').search([['id', '=', moBId]])).ids).toEqual([]);
    expect((await managerA.model('x_mrp_move_line').search([['x_production_id', '=', moBId]])).ids).toEqual([]);
    expect((await managerA.model('x_mrp_workorder').search([['x_production_id', '=', moBId]])).ids).toEqual([]);

    // Manager B cannot see Company A's BoM or work center
    expect((await managerB.model('x_mrp_workcenter').search([['id', '=', wcAssyA]])).ids).toEqual([]);
    expect((await managerB.model('x_mrp_bom').search([['id', '=', chairBomId]])).ids).toEqual([]);
  });
});
