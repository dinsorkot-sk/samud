import 'reflect-metadata';
import { ButtonService, type Env, type TenantHandle } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineService } from '../src/engine/engine.service';
import { PacksService } from '../src/engine/packs.service';

describe('th_inventory V06-T4 T3 core inventory', { timeout: 180_000 }, () => {
  const TENANT = `inv_core_${Date.now().toString(36)}`;
  const TENANT_DEP = `${TENANT}_dep`;
  let engine: EngineService;
  let packs: PacksService;
  let handle: TenantHandle;
  let su: Env;
  let companyA: number;
  let companyB: number;
  let invUserA: Env;
  let invManagerA: Env;
  let invUserB: Env;
  let locStockA: number;
  let locVendA: number;
  let locCustA: number;
  let locAdjA: number;
  let uomUnitId: number;
  let productAvcoId: number;
  let productSerialId: number;

  beforeAll(async () => {
    vi.stubEnv('SAMUD_DB', 'pglite');
    vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
    vi.stubEnv('SAMUD_TENANTS', `${TENANT},${TENANT_DEP}`);
    vi.stubEnv('SAMUD_MODULES', 'base');

    engine = new EngineService();
    packs = new PacksService();
    handle = await engine.tenant(TENANT);
    su = handle.env({ uid: 1 });

    [companyA] = (await su.model('res.company').search([], { limit: 1, order: 'id' })).ids;
    const [thbId] = (await su.model('res.currency').search([['name', '=', 'THB']], { limit: 1 })).ids;
    if (thbId) await su.model('res.company').browse(companyA!).write({ currency_id: thbId });

    [companyB] = (await su.model('res.company').create({
      name: 'Inventory Branch B',
      ...(thbId ? { currency_id: thbId } : {}),
    })).ids;

    const freshEnv = async () => handle.env({ uid: 1 });
    for (const packName of ['th_accounting', 'th_product', 'th_inventory'] as const) {
      await packs.apply(handle, freshEnv, await packs.load(packName), { company: companyA! });
    }

    const [invUserGroupId] = (await su.model('res.groups').search([['code', '=', 'th_inventory.user']], { limit: 1 })).ids;
    const [invMgrGroupId] = (await su.model('res.groups').search([['code', '=', 'th_inventory.manager']], { limit: 1 })).ids;
    const [accUserGroupId] = (await su.model('res.groups').search([['code', '=', 'th_accounting.user']], { limit: 1 })).ids;
    expect(invUserGroupId).toBeGreaterThan(0);
    expect(invMgrGroupId).toBeGreaterThan(0);
    expect(accUserGroupId).toBeGreaterThan(0);

    const [uidUserA] = (await su.model('res.users').create({
      name: 'Warehouse Staff A',
      login: 'wh.user.a@samud.test',
      company_id: companyA,
      company_ids: [companyA!],
      group_ids: [{ op: 'set', ids: [invUserGroupId!] }],
    })).ids;
    const [uidMgrA] = (await su.model('res.users').create({
      name: 'Warehouse Manager A',
      login: 'wh.mgr.a@samud.test',
      company_id: companyA,
      company_ids: [companyA!],
      group_ids: [{ op: 'set', ids: [invMgrGroupId!] }],
    })).ids;
    const [uidUserB] = (await su.model('res.users').create({
      name: 'Warehouse Staff B',
      login: 'wh.user.b@samud.test',
      company_id: companyB,
      company_ids: [companyB!],
      group_ids: [{ op: 'set', ids: [invUserGroupId!] }],
    })).ids;

    invUserA = handle.env({ uid: uidUserA!, companyIds: [companyA!] });
    invManagerA = handle.env({ uid: uidMgrA!, companyIds: [companyA!] });
    invUserB = handle.env({ uid: uidUserB!, companyIds: [companyB!] });

    const locs = await su.model('x_stock_location').searchRead(
      [['x_company_id', '=', companyA]],
      ['id', 'x_usage'],
    );
    locStockA = locs.find((l) => l.x_usage === 'internal')!.id as number;
    locVendA = locs.find((l) => l.x_usage === 'supplier')!.id as number;
    locCustA = locs.find((l) => l.x_usage === 'customer')!.id as number;
    locAdjA = locs.find((l) => l.x_usage === 'inventory')!.id as number;
    expect(locAdjA).toBeGreaterThan(0);

    [uomUnitId] = (await su.model('x_uom').search([], { limit: 1 })).ids;
    const [tmplAvcoId] = (await su.model('x_product_template').create({
      x_name: 'Widget AVCO',
      x_uom_id: uomUnitId,
      x_tracking: 'none',
      x_company_id: companyA,
    })).ids;
    [productAvcoId] = (await su.model('x_product').create({
      x_name: 'Widget AVCO',
      x_sku: 'WDG-AVCO',
      x_template_id: tmplAvcoId,
      x_company_id: companyA,
    })).ids;

    const [tmplSerialId] = (await su.model('x_product_template').create({
      x_name: 'Router Serial',
      x_uom_id: uomUnitId,
      x_tracking: 'serial',
      x_company_id: companyA,
    })).ids;
    [productSerialId] = (await su.model('x_product').create({
      x_name: 'Router Serial',
      x_sku: 'RTR-SER',
      x_template_id: tmplSerialId,
      x_tracking: 'serial',
      x_company_id: companyA,
    })).ids;
  }, 180_000);

  afterAll(async () => {
    await engine?.onApplicationShutdown();
    vi.unstubAllEnvs();
  });

  it('rejects applying th_inventory without th_product and th_accounting', async () => {
    const depHandle = await engine.tenant(TENANT_DEP);
    const invPack = await packs.load('th_inventory');
    await expect(
      packs.apply(depHandle, async () => depHandle.env({ uid: 1 }), invPack, { company: 1 }),
    ).rejects.toThrow(/requires th_product >= 1\.0\.0, th_accounting >= 1\.6\.0/i);
  });

  it('updates quant on receipt, recomputes AVCO with last-unit rule, and blocks negative stock', async () => {
    // 1. Receipt 100 @ 10 -> qty 100, value 1000, avg_cost 10
    const [in1] = (await invUserA.model('x_stock_picking').create({
      x_picking_type: 'incoming',
      x_location_id: locVendA,
      x_location_dest_id: locStockA,
      x_company_id: companyA,
    })).ids;
    await invUserA.model('x_stock_move').create({
      x_picking_id: in1,
      x_name: 'Receive 100 @ 10',
      x_product_id: productAvcoId,
      x_uom_id: uomUnitId,
      x_qty: 100,
      x_price_unit: 10,
      x_location_id: locVendA,
      x_location_dest_id: locStockA,
      x_company_id: companyA,
    });
    await new ButtonService(invUserA).execute('x_stock_picking', [in1!], { action: 'th_inventory.picking_validate' });

    const [q1] = await invUserA.model('x_stock_quant').searchRead(
      [['x_product_id', '=', productAvcoId], ['x_location_id', '=', locStockA]],
      ['x_qty', 'x_value', 'x_avg_cost'],
    );
    expect(q1?.x_qty).toBeCloseTo(100, 4);
    expect(q1?.x_value).toBeCloseTo(1000, 2);
    expect(q1?.x_avg_cost).toBeCloseTo(10, 4);

    // Cost method is AVCO
    const [settings] = await invUserA.model('x_stock_settings').searchRead(
      [['x_company_id', '=', companyA]],
      ['x_cost_method'],
    );
    expect(settings?.x_cost_method).toBe('avco');

    // 2. Receipt 50 @ 16 -> qty 150, value 1800, avg_cost 12
    const [in2] = (await invUserA.model('x_stock_picking').create({
      x_picking_type: 'incoming',
      x_location_id: locVendA,
      x_location_dest_id: locStockA,
      x_company_id: companyA,
    })).ids;
    await invUserA.model('x_stock_move').create({
      x_picking_id: in2,
      x_name: 'Receive 50 @ 16',
      x_product_id: productAvcoId,
      x_uom_id: uomUnitId,
      x_qty: 50,
      x_price_unit: 16,
      x_location_id: locVendA,
      x_location_dest_id: locStockA,
      x_company_id: companyA,
    });
    await new ButtonService(invUserA).execute('x_stock_picking', [in2!], { action: 'th_inventory.picking_validate' });

    const [q2] = await invUserA.model('x_stock_quant').searchRead(
      [['x_product_id', '=', productAvcoId], ['x_location_id', '=', locStockA]],
      ['x_qty', 'x_value', 'x_avg_cost'],
    );
    expect(q2?.x_qty).toBeCloseTo(150, 4);
    expect(q2?.x_value).toBeCloseTo(1800, 2);
    expect(q2?.x_avg_cost).toBeCloseTo(12, 4);

    // 3. Deliver 120 -> remaining qty 30, value 360, avg_cost 12
    const [out1] = (await invUserA.model('x_stock_picking').create({
      x_picking_type: 'outgoing',
      x_location_id: locStockA,
      x_location_dest_id: locCustA,
      x_company_id: companyA,
    })).ids;
    const [outMove1] = (await invUserA.model('x_stock_move').create({
      x_picking_id: out1,
      x_name: 'Deliver 120',
      x_product_id: productAvcoId,
      x_uom_id: uomUnitId,
      x_qty: 120,
      x_location_id: locStockA,
      x_location_dest_id: locCustA,
      x_company_id: companyA,
    })).ids;
    await new ButtonService(invUserA).execute('x_stock_picking', [out1!], { action: 'th_inventory.picking_validate' });

    const [mOut] = await invUserA.model('x_stock_move').browse(outMove1!).read(['x_value', 'x_unit_cost', 'x_qty_out', 'x_qty_balance']);
    expect(mOut?.x_value).toBeCloseTo(1440, 2);
    expect(mOut?.x_unit_cost).toBeCloseTo(12, 4);
    expect(mOut?.x_qty_out).toBeCloseTo(120, 4);
    expect(mOut?.x_qty_balance).toBeCloseTo(30, 4);

    const [q3] = await invUserA.model('x_stock_quant').searchRead(
      [['x_product_id', '=', productAvcoId], ['x_location_id', '=', locStockA]],
      ['x_qty', 'x_value', 'x_avg_cost'],
    );
    expect(q3?.x_qty).toBeCloseTo(30, 4);
    expect(q3?.x_value).toBeCloseTo(360, 2);
    expect(q3?.x_avg_cost).toBeCloseTo(12, 4);

    // 4. Negative stock is blocked: delivering 31 fails and leaves quant at 30
    const [outBad] = (await invUserA.model('x_stock_picking').create({
      x_picking_type: 'outgoing',
      x_location_id: locStockA,
      x_location_dest_id: locCustA,
      x_company_id: companyA,
    })).ids;
    await invUserA.model('x_stock_move').create({
      x_picking_id: outBad,
      x_name: 'Deliver 31 (negative)',
      x_product_id: productAvcoId,
      x_uom_id: uomUnitId,
      x_qty: 31,
      x_location_id: locStockA,
      x_location_dest_id: locCustA,
      x_company_id: companyA,
    });
    await expect(
      new ButtonService(invUserA).execute('x_stock_picking', [outBad!], { action: 'th_inventory.picking_validate' }),
    ).rejects.toThrow(/negative stock is not allowed/i);

    const [qAfterFail] = await invUserA.model('x_stock_quant').searchRead(
      [['x_product_id', '=', productAvcoId], ['x_location_id', '=', locStockA]],
      ['x_qty', 'x_value'],
    );
    expect(qAfterFail?.x_qty).toBeCloseTo(30, 4);
    expect(qAfterFail?.x_value).toBeCloseTo(360, 2);
  });

  it('posts inventory adjustment to GL 5120 and enforces manager/reason/retention locks', async () => {
    // Missing reason rejected
    const [adjNoReason] = (await invManagerA.model('x_stock_picking').create({
      x_picking_type: 'adjustment',
      x_location_id: locStockA,
      x_location_dest_id: locAdjA,
      x_company_id: companyA,
    })).ids;
    await invManagerA.model('x_stock_move').create({
      x_picking_id: adjNoReason,
      x_name: 'Shrinkage without reason',
      x_product_id: productAvcoId,
      x_uom_id: uomUnitId,
      x_qty: 5,
      x_location_id: locStockA,
      x_location_dest_id: locAdjA,
      x_company_id: companyA,
    });
    await expect(
      new ButtonService(invManagerA).execute('x_stock_picking', [adjNoReason!], { action: 'th_inventory.picking_validate_adjustment' }),
    ).rejects.toThrow(/reason is required/i);

    // Non-manager user cannot validate adjustment
    await invManagerA.model('x_stock_picking').browse(adjNoReason!).write({ x_reason: 'Cycle count loss' });
    await expect(
      new ButtonService(invUserA).execute('x_stock_picking', [adjNoReason!], { action: 'th_inventory.picking_validate_adjustment' }),
    ).rejects.toThrow(/not allowed|group/i);

    // Manager validates adjustment -> reduces stock 30 -> 25 and posts GL 5120 / 1130
    await new ButtonService(invManagerA).execute('x_stock_picking', [adjNoReason!], { action: 'th_inventory.picking_validate_adjustment' });

    const [qAfterAdj] = await invManagerA.model('x_stock_quant').searchRead(
      [['x_product_id', '=', productAvcoId], ['x_location_id', '=', locStockA]],
      ['x_qty', 'x_value'],
    );
    expect(qAfterAdj?.x_qty).toBeCloseTo(25, 4);
    expect(qAfterAdj?.x_value).toBeCloseTo(300, 2);

    const [adjPick] = await invManagerA.model('x_stock_picking').browse(adjNoReason!).read(['x_state', 'x_gl_move_id']);
    expect(adjPick?.x_state).toBe('done');
    const glMoveId = Array.isArray(adjPick?.x_gl_move_id) ? (adjPick.x_gl_move_id[0] as number) : (adjPick?.x_gl_move_id as number);
    expect(glMoveId).toBeGreaterThan(0);

    const [glMove] = await su.model('x_move').browse(glMoveId).read(['x_state']);
    expect(glMove?.x_state).toBe('posted');
    const glLines = await su.model('x_move_line').searchRead([['x_move_id', '=', glMoveId]], ['x_account_id', 'x_debit', 'x_credit']);
    expect(glLines).toHaveLength(2);
    const totalDebit = glLines.reduce((s, l) => s + Number(l.x_debit || 0), 0);
    const totalCredit = glLines.reduce((s, l) => s + Number(l.x_credit || 0), 0);
    expect(totalDebit).toBeCloseTo(60, 2);
    expect(totalCredit).toBeCloseTo(60, 2);

    // Done picking cannot be unlinked
    await expect(invManagerA.model('x_stock_picking').browse(adjNoReason!).unlink()).rejects.toThrow(/lock|unlink|not allowed/i);

    // M3: clearing x_gl_move_id on done adjustment does NOT post a duplicate GL entry.
    // x_gl_move_id is system-only (writeGroups), so the clear is done as system.
    await expect(invManagerA.model('x_stock_picking').browse(adjNoReason!).write({ x_gl_move_id: false })).rejects.toThrow(/read-only/i);
    await su.model('x_stock_picking').browse(adjNoReason!).write({ x_gl_move_id: false });
    const glMovesForPick = await su.model('x_move').search([['x_stock_picking_id', '=', adjNoReason!]]);
    expect(glMovesForPick.ids).toHaveLength(1);

    // H1: plain user cannot bypass adjustment rules via internal picking to inventory-usage location
    const [bypassPick] = (await invUserA.model('x_stock_picking').create({
      x_picking_type: 'internal',
      x_location_id: locStockA,
      x_location_dest_id: locAdjA,
      x_company_id: companyA,
    })).ids;
    await invUserA.model('x_stock_move').create({
      x_picking_id: bypassPick,
      x_name: 'Bypass attempt',
      x_product_id: productAvcoId,
      x_uom_id: uomUnitId,
      x_qty: 2,
      x_location_id: locStockA,
      x_location_dest_id: locAdjA,
      x_company_id: companyA,
    });
    await expect(
      new ButtonService(invUserA).execute('x_stock_picking', [bypassPick!], { action: 'th_inventory.picking_validate' }),
    ).rejects.toThrow(/adjustment location|validate adjustment/i);

    // M4: positive adjustment with x_price_unit=0 defaults to current AVCO (12) when stock exists
    const [adjGain] = (await invManagerA.model('x_stock_picking').create({
      x_picking_type: 'adjustment',
      x_reason: 'Found extra units',
      x_location_id: locAdjA,
      x_location_dest_id: locStockA,
      x_company_id: companyA,
    })).ids;
    await invManagerA.model('x_stock_move').create({
      x_picking_id: adjGain,
      x_name: 'Count gain 5 @ 0 (AVCO)',
      x_product_id: productAvcoId,
      x_uom_id: uomUnitId,
      x_qty: 5,
      x_price_unit: 0,
      x_location_id: locAdjA,
      x_location_dest_id: locStockA,
      x_company_id: companyA,
    });
    await new ButtonService(invManagerA).execute('x_stock_picking', [adjGain!], { action: 'th_inventory.picking_validate_adjustment' });
    const [qAfterGain] = await invManagerA.model('x_stock_quant').searchRead(
      [['x_product_id', '=', productAvcoId], ['x_location_id', '=', locStockA]],
      ['x_qty', 'x_value'],
    );
    expect(qAfterGain?.x_qty).toBeCloseTo(30, 4);
    expect(qAfterGain?.x_value).toBeCloseTo(360, 2);

    // M4: positive adjustment with x_price_unit=0 and no existing stock is rejected
    const [tmplZeroId] = (await su.model('x_product_template').create({
      x_name: 'Zero Stock Product',
      x_uom_id: uomUnitId,
      x_tracking: 'none',
      x_company_id: companyA,
    })).ids;
    const [prodZeroId] = (await su.model('x_product').create({
      x_name: 'Zero Stock Product',
      x_sku: 'ZERO-STK',
      x_template_id: tmplZeroId,
      x_company_id: companyA,
    })).ids;
    const [adjZeroBad] = (await invManagerA.model('x_stock_picking').create({
      x_picking_type: 'adjustment',
      x_reason: 'Zero cost check',
      x_location_id: locAdjA,
      x_location_dest_id: locStockA,
      x_company_id: companyA,
    })).ids;
    await invManagerA.model('x_stock_move').create({
      x_picking_id: adjZeroBad,
      x_name: 'Gain 1 @ 0 with no stock',
      x_product_id: prodZeroId,
      x_uom_id: uomUnitId,
      x_qty: 1,
      x_price_unit: 0,
      x_location_id: locAdjA,
      x_location_dest_id: locStockA,
      x_company_id: companyA,
    });
    await expect(
      new ButtonService(invManagerA).execute('x_stock_picking', [adjZeroBad!], { action: 'th_inventory.picking_validate_adjustment' }),
    ).rejects.toThrow(/unit cost > 0/i);

    // M2: adjustment in companyB (no GL 1130/5120/MISC) throws Thai+English error and rolls back
    const [invMgrGroupId] = (await su.model('res.groups').search([['code', '=', 'th_inventory.manager']], { limit: 1 })).ids;
    const [uidMgrB] = (await su.model('res.users').create({
      name: 'Warehouse Manager B',
      login: 'wh.mgr.b@samud.test',
      company_id: companyB,
      company_ids: [companyB!],
      group_ids: [{ op: 'set', ids: [invMgrGroupId!] }],
    })).ids;
    const invManagerB = handle.env({ uid: uidMgrB!, companyIds: [companyB!] });
    const [locStockB] = (await su.model('x_stock_location').create({
      x_name: 'WH/Stock B',
      x_usage: 'internal',
      x_company_id: companyB,
    })).ids;
    const [locAdjB] = (await su.model('x_stock_location').create({
      x_name: 'Adj B',
      x_usage: 'inventory',
      x_company_id: companyB,
    })).ids;
    const [tmplB] = (await su.model('x_product_template').create({
      x_name: 'Widget B',
      x_uom_id: uomUnitId,
      x_tracking: 'none',
      x_company_id: companyB,
    })).ids;
    const [prodB] = (await su.model('x_product').create({
      x_name: 'Widget B',
      x_sku: 'WDG-B',
      x_template_id: tmplB,
      x_company_id: companyB,
    })).ids;
    const [adjB] = (await invManagerB.model('x_stock_picking').create({
      x_picking_type: 'adjustment',
      x_reason: 'Missing GL test',
      x_location_id: locAdjB,
      x_location_dest_id: locStockB,
      x_company_id: companyB,
    })).ids;
    await invManagerB.model('x_stock_move').create({
      x_picking_id: adjB,
      x_name: 'Gain B',
      x_product_id: prodB,
      x_uom_id: uomUnitId,
      x_qty: 2,
      x_price_unit: 10,
      x_location_id: locAdjB,
      x_location_dest_id: locStockB,
      x_company_id: companyB,
    });
    await expect(
      new ButtonService(invManagerB).execute('x_stock_picking', [adjB!], { action: 'th_inventory.picking_validate_adjustment' }),
    ).rejects.toThrow(/1130\/5120/);
    const quantsBAfter = await su.model('x_stock_quant').search([['x_company_id', '=', companyB]]);
    expect(quantsBAfter.ids).toEqual([]);
  });

  it('enforces serial uniqueness, creates returns, refreshes reorder rules, and isolates companies', async () => {
    const [lotId] = (await invUserA.model('x_stock_lot').create({
      x_name: 'SN-001',
      x_product_id: productSerialId,
      x_company_id: companyA,
    })).ids;

    const [serBad] = (await invUserA.model('x_stock_picking').create({
      x_picking_type: 'incoming',
      x_location_id: locVendA,
      x_location_dest_id: locStockA,
      x_company_id: companyA,
    })).ids;
    await invUserA.model('x_stock_move').create({
      x_picking_id: serBad,
      x_name: 'Serial qty 2',
      x_product_id: productSerialId,
      x_uom_id: uomUnitId,
      x_lot_id: lotId,
      x_qty: 2,
      x_price_unit: 500,
      x_location_id: locVendA,
      x_location_dest_id: locStockA,
      x_company_id: companyA,
    });
    await expect(
      new ButtonService(invUserA).execute('x_stock_picking', [serBad!], { action: 'th_inventory.picking_validate' }),
    ).rejects.toThrow(/serial-tracked/i);

    // M5: tracked product without a lot is rejected on validate
    const [serNoLot] = (await invUserA.model('x_stock_picking').create({
      x_picking_type: 'incoming',
      x_location_id: locVendA,
      x_location_dest_id: locStockA,
      x_company_id: companyA,
    })).ids;
    await invUserA.model('x_stock_move').create({
      x_picking_id: serNoLot,
      x_name: 'Serial without lot',
      x_product_id: productSerialId,
      x_uom_id: uomUnitId,
      x_qty: 1,
      x_price_unit: 500,
      x_location_id: locVendA,
      x_location_dest_id: locStockA,
      x_company_id: companyA,
    });
    await expect(
      new ButtonService(invUserA).execute('x_stock_picking', [serNoLot!], { action: 'th_inventory.picking_validate' }),
    ).rejects.toThrow(/lot or serial number is required/i);

    // M5: serial uniqueness across locations in the same company
    const [serGood] = (await invUserA.model('x_stock_picking').create({
      x_picking_type: 'incoming',
      x_location_id: locVendA,
      x_location_dest_id: locStockA,
      x_company_id: companyA,
    })).ids;
    await invUserA.model('x_stock_move').create({
      x_picking_id: serGood,
      x_name: 'Serial SN-001 into Stock A',
      x_product_id: productSerialId,
      x_uom_id: uomUnitId,
      x_lot_id: lotId,
      x_qty: 1,
      x_price_unit: 500,
      x_location_id: locVendA,
      x_location_dest_id: locStockA,
      x_company_id: companyA,
    });
    await new ButtonService(invUserA).execute('x_stock_picking', [serGood!], { action: 'th_inventory.picking_validate' });

    const [locStockA2] = (await su.model('x_stock_location').create({
      x_name: 'WH/Stock-2',
      x_usage: 'internal',
      x_company_id: companyA,
    })).ids;
    const [serDupLoc] = (await invUserA.model('x_stock_picking').create({
      x_picking_type: 'incoming',
      x_location_id: locVendA,
      x_location_dest_id: locStockA2,
      x_company_id: companyA,
    })).ids;
    await invUserA.model('x_stock_move').create({
      x_picking_id: serDupLoc,
      x_name: 'Duplicate SN-001 into Stock A2',
      x_product_id: productSerialId,
      x_uom_id: uomUnitId,
      x_lot_id: lotId,
      x_qty: 1,
      x_price_unit: 500,
      x_location_id: locVendA,
      x_location_dest_id: locStockA2,
      x_company_id: companyA,
    });
    await expect(
      new ButtonService(invUserA).execute('x_stock_picking', [serDupLoc!], { action: 'th_inventory.picking_validate' }),
    ).rejects.toThrow(/already on hand in another location/i);

    // L5: lot product mismatch rejected on validate
    const [lotMismatchPick] = (await invUserA.model('x_stock_picking').create({
      x_picking_type: 'incoming',
      x_location_id: locVendA,
      x_location_dest_id: locStockA2,
      x_company_id: companyA,
    })).ids;
    await invUserA.model('x_stock_move').create({
      x_picking_id: lotMismatchPick,
      x_name: 'Wrong product for lot',
      x_product_id: productAvcoId,
      x_uom_id: uomUnitId,
      x_lot_id: lotId,
      x_qty: 1,
      x_location_id: locVendA,
      x_location_dest_id: locStockA2,
      x_company_id: companyA,
    });
    await expect(
      new ButtonService(invUserA).execute('x_stock_picking', [lotMismatchPick!], { action: 'th_inventory.picking_validate' }),
    ).rejects.toThrow(/different product/i);

    // L6: internal transfer carries AVCO value from locStockA (30@12) to locStockA2
    const [intPick] = (await invUserA.model('x_stock_picking').create({
      x_picking_type: 'internal',
      x_location_id: locStockA,
      x_location_dest_id: locStockA2,
      x_company_id: companyA,
    })).ids;
    await invUserA.model('x_stock_move').create({
      x_picking_id: intPick,
      x_name: 'Internal move 10 units',
      x_product_id: productAvcoId,
      x_uom_id: uomUnitId,
      x_qty: 10,
      x_location_id: locStockA,
      x_location_dest_id: locStockA2,
      x_company_id: companyA,
    });
    await new ButtonService(invUserA).execute('x_stock_picking', [intPick!], { action: 'th_inventory.picking_validate' });
    const [qLoc2] = await invUserA.model('x_stock_quant').searchRead(
      [['x_product_id', '=', productAvcoId], ['x_location_id', '=', locStockA2]],
      ['x_qty', 'x_value', 'x_avg_cost'],
    );
    expect(qLoc2?.x_qty).toBeCloseTo(10, 4);
    expect(qLoc2?.x_value).toBeCloseTo(120, 2);
    expect(qLoc2?.x_avg_cost).toBeCloseTo(12, 4);

    // M6: returns can be created once, second return rejected, and adjustment return rejected
    const [retReceipt] = (await invUserA.model('x_stock_picking').create({
      x_picking_type: 'incoming',
      x_location_id: locVendA,
      x_location_dest_id: locStockA,
      x_company_id: companyA,
    })).ids;
    await invUserA.model('x_stock_move').create({
      x_picking_id: retReceipt,
      x_name: 'Receipt for return test',
      x_product_id: productAvcoId,
      x_uom_id: uomUnitId,
      x_qty: 5,
      x_price_unit: 12,
      x_location_id: locVendA,
      x_location_dest_id: locStockA,
      x_company_id: companyA,
    });
    await new ButtonService(invUserA).execute('x_stock_picking', [retReceipt!], { action: 'th_inventory.picking_validate' });
    await new ButtonService(invUserA).execute('x_stock_picking', [retReceipt!], { action: 'th_inventory.picking_return' });
    const retPickings = await invUserA.model('x_stock_picking').searchRead(
      [['x_origin_picking_id', '=', retReceipt!]],
      ['x_picking_type'],
    );
    expect(retPickings).toHaveLength(1);
    expect(retPickings[0]?.x_picking_type).toBe('return_out');
    await expect(
      new ButtonService(invUserA).execute('x_stock_picking', [retReceipt!], { action: 'th_inventory.picking_return' }),
    ).rejects.toThrow(/already been returned/i);
    await expect(
      new ButtonService(invUserA).execute('x_stock_picking', [intPick!], { action: 'th_inventory.picking_return' }),
    ).rejects.toThrow(/not allowed|current state|only incoming receipts/i);

    // Reorder rule refresh: on-hand in locStockA is 25 (30 - 10 + 5); min 40, max 100 -> suggested 75
    const [ruleId] = (await invManagerA.model('x_stock_reorder_rule').create({
      x_product_id: productAvcoId,
      x_location_id: locStockA,
      x_min_qty: 40,
      x_max_qty: 100,
      x_company_id: companyA,
    })).ids;
    await new ButtonService(invManagerA).execute('x_stock_reorder_rule', [ruleId!], { action: 'th_inventory.reorder_refresh' });
    const [rule] = await invManagerA.model('x_stock_reorder_rule').browse(ruleId!).read(['x_on_hand_qty', 'x_suggested_qty']);
    expect(rule?.x_on_hand_qty).toBeCloseTo(25, 4);
    expect(rule?.x_suggested_qty).toBeCloseTo(75, 4);

    // Company B user cannot see Company A quants or write Company A picking
    const quantsB = await invUserB.model('x_stock_quant').search([]);
    expect(quantsB.ids).toEqual([]);
    await expect(
      invUserB.model('x_stock_picking').browse(intPick!).write({ x_note: 'Cross-company write' }),
    ).rejects.toThrow(/not found|access|denied|rule/i);
  });

  it('enforces #67 follow-ups: stock-posting group, multi-line AVCO, VAT 89 locks, return qty guard, link protection, and reorder access', async () => {
    // D1: invManagerA has th_accounting.stock_posting (not th_accounting.user), so cannot create/post manual JEs, payments, or bank statements
    await expect(
      invManagerA.model('x_move').create({ x_move_type: 'entry', x_company_id: companyA }),
    ).rejects.toThrow(/access|permission|create|not allowed/i);
    await expect(
      invManagerA.model('x_payment').create({ x_amount: 100, x_company_id: companyA }),
    ).rejects.toThrow(/access|permission|create|not allowed/i);
    await expect(
      invManagerA.model('x_bank_statement').create({ x_name: 'STMT-1', x_company_id: companyA }),
    ).rejects.toThrow(/access|permission|create|not allowed/i);
    // Still can read accounts and journals for stock settings
    const accs = await invManagerA.model('x_account').search([['x_company_id', '=', companyA]], { limit: 1 });
    expect(accs.ids.length).toBeGreaterThan(0);

    // L11: invUserA cannot edit reorder min/max
    const [existingRuleId] = (await invManagerA.model('x_stock_reorder_rule').search([['x_company_id', '=', companyA]], { limit: 1 })).ids;
    await expect(
      invUserA.model('x_stock_reorder_rule').browse(existingRuleId!).write({ x_min_qty: 999 }),
    ).rejects.toThrow(/access|permission|write|not allowed/i);

    // L6: multi-line, same-product running AVCO (L3 per-type numbering is deferred to #141)
    const [tmplMultiId] = (await su.model('x_product_template').create({
      x_name: 'Multi-Line AVCO Item',
      x_uom_id: uomUnitId,
      x_tracking: 'none',
      x_company_id: companyA,
    })).ids;
    const [prodMultiId] = (await su.model('x_product').create({
      x_name: 'Multi-Line AVCO Item',
      x_sku: 'MLT-AVCO',
      x_template_id: tmplMultiId,
      x_company_id: companyA,
    })).ids;

    const [multiIn] = (await invUserA.model('x_stock_picking').create({
      x_picking_type: 'incoming',
      x_location_id: locVendA,
      x_location_dest_id: locStockA,
      x_company_id: companyA,
    })).ids;
    await invUserA.model('x_stock_move').create([
      {
        x_picking_id: multiIn,
        x_name: 'Line 1: 10 @ 20',
        x_product_id: prodMultiId,
        x_uom_id: uomUnitId,
        x_qty: 10,
        x_price_unit: 20,
        x_location_id: locVendA,
        x_location_dest_id: locStockA,
        x_company_id: companyA,
      },
      {
        x_picking_id: multiIn,
        x_name: 'Line 2: 10 @ 30',
        x_product_id: prodMultiId,
        x_uom_id: uomUnitId,
        x_qty: 10,
        x_price_unit: 30,
        x_location_id: locVendA,
        x_location_dest_id: locStockA,
        x_company_id: companyA,
      },
    ]);
    await new ButtonService(invUserA).execute('x_stock_picking', [multiIn!], { action: 'th_inventory.picking_validate' });

    const [qMultiIn] = await invUserA.model('x_stock_quant').searchRead(
      [['x_product_id', '=', prodMultiId], ['x_location_id', '=', locStockA]],
      ['x_qty', 'x_value', 'x_avg_cost'],
    );
    expect(qMultiIn?.x_qty).toBeCloseTo(20, 4);
    expect(qMultiIn?.x_value).toBeCloseTo(500, 2);
    expect(qMultiIn?.x_avg_cost).toBeCloseTo(25, 4);

    // Multi-line outgoing delivery of the same product: 5 + 15 = 20 -> AVCO 25, value 125 + 375 = 500, remaining 0
    const [multiOut] = (await invUserA.model('x_stock_picking').create({
      x_picking_type: 'outgoing',
      x_location_id: locStockA,
      x_location_dest_id: locCustA,
      x_company_id: companyA,
    })).ids;
    const outMoveIds = (await invUserA.model('x_stock_move').create([
      {
        x_picking_id: multiOut,
        x_name: 'Out line 1: 5',
        x_product_id: prodMultiId,
        x_uom_id: uomUnitId,
        x_qty: 5,
        x_location_id: locStockA,
        x_location_dest_id: locCustA,
        x_company_id: companyA,
      },
      {
        x_picking_id: multiOut,
        x_name: 'Out line 2: 15',
        x_product_id: prodMultiId,
        x_uom_id: uomUnitId,
        x_qty: 15,
        x_location_id: locStockA,
        x_location_dest_id: locCustA,
        x_company_id: companyA,
      },
    ])).ids;
    await new ButtonService(invUserA).execute('x_stock_picking', [multiOut!], { action: 'th_inventory.picking_validate' });

    const outMoves = await invUserA.model('x_stock_move').browse([...outMoveIds]).read(['x_value', 'x_unit_cost', 'x_qty_balance']);
    expect(outMoves[0]?.x_unit_cost).toBeCloseTo(25, 4);
    expect(outMoves[0]?.x_value).toBeCloseTo(125, 2);
    expect(outMoves[0]?.x_qty_balance).toBeCloseTo(15, 4);
    expect(outMoves[1]?.x_unit_cost).toBeCloseTo(25, 4);
    expect(outMoves[1]?.x_value).toBeCloseTo(375, 2);
    expect(outMoves[1]?.x_qty_balance).toBeCloseTo(0, 4);

    const [qMultiOut] = await invUserA.model('x_stock_quant').searchRead(
      [['x_product_id', '=', prodMultiId], ['x_location_id', '=', locStockA]],
      ['x_qty', 'x_value'],
    );
    expect(qMultiOut?.x_qty).toBeCloseTo(0, 4);
    expect(qMultiOut?.x_value).toBeCloseTo(0, 2);

    // L4: x_late_entry_warning is derived (the done-move hook recomputes it on every write of a done move),
    // and done moves cannot be archived for 5 years
    const doneMoveId = outMoveIds[0]!;
    // moves of a done transfer are frozen, so the flag cannot be written at all
    await expect(
      invManagerA.model('x_stock_move').browse(doneMoveId).write({ x_late_entry_warning: true }),
    ).rejects.toThrow(/frozen/i);
    await expect(
      invManagerA.model('x_stock_move').browse(doneMoveId).write({ x_active: false }),
    ).rejects.toThrow(/5 years|vat no\. 89|frozen/i);

    // L9: x_move.x_stock_picking_id cannot be written by non-system users (even th_accounting.user with x_move write access)
    const [accUserGroupId] = (await su.model('res.groups').search([['code', '=', 'th_accounting.user']], { limit: 1 })).ids;
    const [uidAccUser] = (await su.model('res.users').create({
      name: 'Accountant A',
      login: 'acc.user.a@samud.test',
      company_id: companyA,
      company_ids: [companyA!],
      group_ids: [{ op: 'set', ids: [accUserGroupId!] }],
    })).ids;
    const accUserA = handle.env({ uid: uidAccUser!, companyIds: [companyA!] });
    // L9 (link guard automation): a journal entry can only link a done transfer of its own company
    const [draftPickId] = (await invUserA.model('x_stock_picking').create({
      x_picking_type: 'internal',
      x_location_id: locStockA,
      x_location_dest_id: locStockA,
      x_company_id: companyA,
    })).ids;
    const [companyRow] = await su.model('res.company').browse(companyA!).read(['currency_id']);
    const companyCurrency = Array.isArray(companyRow?.currency_id) ? companyRow.currency_id[0] : companyRow?.currency_id;
    const [journalId] = (await su.model('x_journal').search([['x_company_id', '=', companyA]], { limit: 1 })).ids;
    await expect(
      accUserA.model('x_move').create({
        x_journal_id: journalId, x_date: '2026-12-15', x_company_id: companyA, x_currency_id: companyCurrency, x_company_currency_id: companyCurrency, x_stock_picking_id: draftPickId!,
      }),
    ).rejects.toThrow(/only link a done stock transfer/i);

    // L10: draft return x_qty cannot be raised above the original move quantity
    await new ButtonService(invUserA).execute('x_stock_picking', [multiOut!], { action: 'th_inventory.picking_return' });
    const [retPickId] = (await invUserA.model('x_stock_picking').search([['x_origin_picking_id', '=', multiOut!]], { limit: 1 })).ids;
    const retMoves = await invUserA.model('x_stock_move').searchRead([['x_picking_id', '=', retPickId!]], ['id', 'x_qty'], { order: 'id' });
    expect(retMoves.length).toBe(2);
    const firstRetMove = retMoves.find((m) => Number(m.x_qty) === 5)!;
    await expect(
      invUserA.model('x_stock_move').browse(firstRetMove.id as number).write({ x_qty: 6 }),
    ).rejects.toThrow(/return quantity|exceed/i);
  });
});
