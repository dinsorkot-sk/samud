import 'reflect-metadata';
import { ConfigParameterService, ServerActionService, type Env, type TenantHandle } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineService } from '../src/engine/engine.service';
import { PacksService } from '../src/engine/packs.service';

// V06-T5: confirmed PO -> incoming receipt -> validated receipt (stock in at PO price, GR/IR)
// -> vendor bill (GR/IR cleared at receipt value, price variance, AP). No stock revaluation on the bill.
describe('th_purchasing V06-T5 purchasing-to-stock bridge', { timeout: 240_000 }, () => {
  const TENANT = `purch_bridge_${Date.now().toString(36)}`;
  const TENANT_DEP = `${TENANT}_dep`;
  let engine: EngineService;
  let packs: PacksService;
  let handle: TenantHandle;
  let su: Env;
  let companyId: number;
  let depCompanyId: number;
  let buyerId: number;
  let buyerEnv: Env;
  let invEnv: Env;
  let vendorId: number;
  let currencyId: number | undefined;
  let uomUnitId: number;
  let productId: number;
  let locStock: number;

  // many2one reads come back as [id, name] or as a bare id depending on the path
  const oneId = (v: unknown): number => Number(Array.isArray(v) ? v[0] : v);
  // Fresh system env per post-action read: a shared env keeps the record it read before a system automation changed it
  const sys = () => handle.env({ uid: 1 });

  beforeAll(async () => {
    vi.stubEnv('SAMUD_DB', 'pglite');
    vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
    vi.stubEnv('SAMUD_TENANTS', `${TENANT},${TENANT_DEP}`);
    vi.stubEnv('SAMUD_MODULES', 'base');

    engine = new EngineService();
    packs = new PacksService();
    handle = await engine.tenant(TENANT);
    su = handle.env({ uid: 1 });

    [companyId] = (await su.model('res.company').search([], { limit: 1, order: 'id' })).ids;
    const [thbId] = (await su.model('res.currency').search([['name', '=', 'THB']], { limit: 1 })).ids;
    if (thbId) {
      await su.model('res.company').browse(companyId!).write({ currency_id: thbId });
    }
    // POs use the company currency: GL is posted in it without conversion
    const [compRow] = await su.model('res.company').browse(companyId!).read(['currency_id']);
    currencyId = oneId(compRow?.currency_id);

    const freshEnv = async () => handle.env({ uid: 1 });
    for (const name of ['th_accounting', 'th_product', 'th_inventory', 'th_purchasing'] as const) {
      await packs.apply(handle, freshEnv, await packs.load(name), { company: companyId! });
    }

    const [purchGroupId] = (await su.model('res.groups').search([['code', '=', 'th_purchasing.user']], { limit: 1 })).ids;
    expect(purchGroupId).toBeGreaterThan(0);
    [buyerId] = (await su.model('res.users').create({
      name: 'Buyer Bridge',
      login: 'bridge.buyer@samud.test',
      company_id: companyId,
      company_ids: [companyId!],
      group_ids: [{ op: 'set', ids: [purchGroupId!] }],
    })).ids;
    buyerEnv = handle.env({ uid: buyerId!, companyIds: [companyId!] });

    // Warehouse user for Inventory steps: th_inventory.user only. The buyer never gets an inventory group.
    const [invGroupId] = (await su.model('res.groups').search([['code', '=', 'th_inventory.user']], { limit: 1 })).ids;
    expect(invGroupId).toBeGreaterThan(0);
    const [invUserId] = (await su.model('res.users').create({
      name: 'Stock Only Bridge',
      login: 'bridge.stock@samud.test',
      company_id: companyId,
      company_ids: [companyId!],
      group_ids: [{ op: 'set', ids: [invGroupId!] }],
    })).ids;
    invEnv = handle.env({ uid: invUserId!, companyIds: [companyId!] });

    const locs = await su.model('x_stock_location').searchRead([['x_company_id', '=', companyId]], ['id', 'x_usage']);
    locStock = locs.find((l) => l.x_usage === 'internal')!.id as number;

    [uomUnitId] = (await su.model('x_uom').search([], { limit: 1 })).ids;
    const [tmplId] = (await su.model('x_product_template').create({
      x_name: 'Bridge Widget',
      x_uom_id: uomUnitId,
      x_tracking: 'none',
      x_type: 'product',
      x_company_id: companyId,
    })).ids;
    [productId] = (await su.model('x_product').create({
      x_name: 'Bridge Widget',
      x_sku: 'BRG-WDG',
      x_template_id: tmplId,
      x_company_id: companyId,
    })).ids;

    [vendorId] = (await su.model('res.partner').create({ name: 'Bridge Vendor Co.' })).ids;
  }, 360_000);

  afterAll(async () => {
    await engine?.onApplicationShutdown();
    vi.unstubAllEnvs();
  });

  async function quantOnStock() {
    // fresh env per read: a cached env can return the pre-validation quant
    const [q] = await handle.env({ uid: 1 }).model('x_stock_quant').searchRead(
      [['x_product_id', '=', productId], ['x_location_id', '=', locStock]],
      ['x_qty', 'x_value', 'x_avg_cost'],
    );
    return q;
  }

  async function glLinesByCode(moveId: number) {
    const accounts = await su.model('x_account').searchRead([['x_company_id', '=', companyId]], ['id', 'x_code']);
    const codeById = new Map(accounts.map((a) => [a.id as number, String(a.x_code)]));
    const lines = await su.model('x_move_line').searchRead([['x_move_id', '=', moveId]], ['x_account_id', 'x_debit', 'x_credit']);
    return { count: lines.length, byCode: Object.fromEntries(lines.map((l) => [codeById.get(oneId(l.x_account_id)), l])) };
  }

  it('rejects th_purchasing when installed th_inventory is older than 2.0.0', async () => {
    const depHandle = await engine.tenant(TENANT_DEP);
    const depEnv = depHandle.env({ uid: 1 });
    [depCompanyId] = (await depEnv.model('res.company').search([], { limit: 1, order: 'id' })).ids;
    const freshDep = async () => depHandle.env({ uid: 1 });
    for (const name of ['th_accounting', 'th_product'] as const) {
      await packs.apply(depHandle, freshDep, await packs.load(name), { company: depCompanyId! });
    }
    await new ConfigParameterService(depEnv).set('pack.th_inventory.version', '1.9.0');
    await expect(
      packs.apply(depHandle, freshDep, await packs.load('th_purchasing'), { company: depCompanyId! }),
    ).rejects.toThrow(/requires th_inventory >= 2\.1\.0 \(installed 1\.9\.0\)/);
  });

  it('PO 10 @ 100 -> receipt stock 1000 + GR/IR 1000; bill 10 @ 105 -> GR/IR 1000, variance 50, AP 1050, no revaluation', async () => {
    const [poId] = (await buyerEnv.model('x_purchase_order').create({
      x_name: 'PO-BR-001',
      x_partner_id: vendorId,
      x_user_id: buyerId,
      ...(currencyId ? { x_currency_id: currencyId } : {}),
      x_company_id: companyId,
      x_line_ids: [{
        op: 'create',
        values: {
          x_product_id: productId,
          x_name: 'Bridge Widget',
          x_product_sku: 'BRG-WDG',
          x_qty: 10,
          x_price_unit: 100,
          x_tax_rate: 0,
          x_company_id: companyId,
        },
      }],
    })).ids;

    // 1. Confirm PO -> incoming receipt and picking are created automatically
    await new ServerActionService(buyerEnv).run('th_purchasing.po_confirm', { model: 'x_purchase_order', ids: [poId!] });
    const [po] = await buyerEnv.model('x_purchase_order').browse(poId!).read(['x_state', 'x_receipt_id']);
    expect(po?.x_state).toBe('purchase');
    const recId = oneId(po?.x_receipt_id);
    expect(recId).toBeGreaterThan(0);

    const [rec] = await buyerEnv.model('x_purchase_receipt').browse(recId).read(['x_state', 'x_picking_id']);
    expect(rec?.x_state).toBe('draft');
    const pickId = oneId(rec?.x_picking_id);
    expect(pickId).toBeGreaterThan(0);
    const [pick] = await sys().model('x_stock_picking').browse(pickId).read(['x_picking_type', 'x_state']);
    expect(pick?.x_picking_type).toBe('incoming');
    expect(pick?.x_state).toBe('draft');
    const [inMove] = await su.model('x_stock_move').searchRead([['x_picking_id', '=', pickId]], ['x_qty', 'x_price_unit']);
    expect(inMove?.x_qty).toBeCloseTo(10, 4);
    expect(inMove?.x_price_unit).toBeCloseTo(100, 4);
    expect(await quantOnStock()).toBeUndefined();

    // 2. Validate receipt -> stock in at PO price 100, GR/IR credit 1000
    await new ServerActionService(buyerEnv).run('th_purchasing.receipt_validate', { model: 'x_purchase_receipt', ids: [recId] });
    const [recDone] = await buyerEnv.model('x_purchase_receipt').browse(recId).read(['x_state', 'x_gl_move_id']);
    expect(recDone?.x_state).toBe('done');
    const [pickDone] = await sys().model('x_stock_picking').browse(pickId).read(['x_state']);
    expect(pickDone?.x_state).toBe('done');

    const q1 = await quantOnStock();
    expect(q1?.x_qty).toBeCloseTo(10, 4);
    expect(q1?.x_value).toBeCloseTo(1000, 2);
    expect(q1?.x_avg_cost).toBeCloseTo(100, 4);

    const recGl = oneId(recDone?.x_gl_move_id);
    expect(recGl).toBeGreaterThan(0);
    const rg = await glLinesByCode(recGl);
    expect(rg.count).toBe(2);
    expect(rg.byCode['1130']?.x_debit).toBeCloseTo(1000, 2);
    expect(rg.byCode['1130']?.x_credit).toBeCloseTo(0, 2);
    expect(rg.byCode['2110']?.x_debit).toBeCloseTo(0, 2);
    expect(rg.byCode['2110']?.x_credit).toBeCloseTo(1000, 2);

    // 3. Vendor bill at 105 (5% above PO): 3-way match passes, price difference goes to variance
    await new ServerActionService(buyerEnv).run('th_purchasing.create_bill', { model: 'x_purchase_order', ids: [poId!] });
    const [poBill] = await buyerEnv.model('x_purchase_order').browse(poId!).read(['x_bill_id']);
    const billId = oneId(poBill?.x_bill_id);
    expect(billId).toBeGreaterThan(0);
    const [billLineId] = (await buyerEnv.model('x_purchase_bill_line').search([['x_bill_id', '=', billId]])).ids;
    await buyerEnv.model('x_purchase_bill_line').browse(billLineId!).write({ x_price_unit: 105 });

    await new ServerActionService(buyerEnv).run('th_purchasing.bill_check_match', { model: 'x_purchase_bill', ids: [billId] });
    const [matched] = await buyerEnv.model('x_purchase_bill').browse(billId).read(['x_match_status']);
    expect(matched?.x_match_status).toBe('matched');

    await new ServerActionService(buyerEnv).run('th_purchasing.bill_post', { model: 'x_purchase_bill', ids: [billId] });
    const [billDone] = await buyerEnv.model('x_purchase_bill').browse(billId).read(['x_state', 'x_gl_move_id', 'x_amount_total']);
    expect(billDone?.x_state).toBe('posted');
    expect(billDone?.x_amount_total).toBeCloseTo(1050, 2);

    const billGl = oneId(billDone?.x_gl_move_id);
    expect(billGl).toBeGreaterThan(0);
    const bg = await glLinesByCode(billGl);
    expect(bg.count).toBe(3);
    expect(bg.byCode['2110']?.x_debit).toBeCloseTo(1000, 2);
    expect(bg.byCode['2110']?.x_credit).toBeCloseTo(0, 2);
    expect(bg.byCode['5110']?.x_debit).toBeCloseTo(50, 2);
    expect(bg.byCode['5110']?.x_credit).toBeCloseTo(0, 2);
    expect(bg.byCode['2100']?.x_credit).toBeCloseTo(1050, 2);
    expect(bg.byCode['2100']?.x_debit).toBeCloseTo(0, 2);
    expect(bg.byCode['1130']).toBeUndefined();

    // No stock revaluation: quant value and AVCO are unchanged by the bill
    const q2 = await quantOnStock();
    expect(q2?.x_qty).toBeCloseTo(10, 4);
    expect(q2?.x_value).toBeCloseTo(1000, 2);
    expect(q2?.x_avg_cost).toBeCloseTo(100, 4);
  });

  async function receiveOrder(name: string, qty: number, price: number, tax: number) {
    const [poId] = (await buyerEnv.model('x_purchase_order').create({
      x_name: name,
      x_partner_id: vendorId,
      x_user_id: buyerId,
      x_currency_id: currencyId,
      x_company_id: companyId,
      x_line_ids: [{
        op: 'create',
        values: {
          x_product_id: productId,
          x_name: 'Bridge Widget',
          x_product_sku: 'BRG-WDG',
          x_qty: qty,
          x_price_unit: price,
          x_tax_rate: tax,
          x_company_id: companyId,
        },
      }],
    })).ids;
    await new ServerActionService(buyerEnv).run('th_purchasing.po_confirm', { model: 'x_purchase_order', ids: [poId!] });
    const [po] = await buyerEnv.model('x_purchase_order').browse(poId!).read(['x_receipt_id']);
    const recId = oneId(po?.x_receipt_id);
    const [rec] = await buyerEnv.model('x_purchase_receipt').browse(recId).read(['x_picking_id']);
    const pickId = oneId(rec?.x_picking_id);
    await new ServerActionService(buyerEnv).run('th_purchasing.receipt_validate', { model: 'x_purchase_receipt', ids: [recId] });
    return { poId: poId!, recId, pickId };
  }

  it('posts input VAT 1140 and gross AP 2100 for a bill with 7% VAT (exact amounts)', async () => {
    const { poId } = await receiveOrder('PO-BR-VAT', 10, 500, 7);

    await new ServerActionService(buyerEnv).run('th_purchasing.create_bill', { model: 'x_purchase_order', ids: [poId] });
    const [poBill] = await buyerEnv.model('x_purchase_order').browse(poId).read(['x_bill_id']);
    const billId = oneId(poBill?.x_bill_id);
    await new ServerActionService(buyerEnv).run('th_purchasing.bill_check_match', { model: 'x_purchase_bill', ids: [billId] });
    await new ServerActionService(buyerEnv).run('th_purchasing.bill_post', { model: 'x_purchase_bill', ids: [billId] });

    const [billDone] = await buyerEnv.model('x_purchase_bill').browse(billId).read(['x_state', 'x_gl_move_id', 'x_amount_total']);
    expect(billDone?.x_state).toBe('posted');
    expect(billDone?.x_amount_total).toBeCloseTo(5350, 2);

    const billGl = oneId(billDone?.x_gl_move_id);
    const bg = await glLinesByCode(billGl);
    expect(bg.count).toBe(3);
    expect(bg.byCode['2110']?.x_debit).toBeCloseTo(5000, 2);
    expect(bg.byCode['1140']?.x_debit).toBeCloseTo(350, 2);
    expect(bg.byCode['1140']?.x_credit).toBeCloseTo(0, 2);
    expect(bg.byCode['2100']?.x_credit).toBeCloseTo(5350, 2);
    expect(bg.byCode['2100']?.x_debit).toBeCloseTo(0, 2);
    expect(bg.byCode['5110']).toBeUndefined();
  });

  it('rejects a bill whose cumulative billed qty exceeds the received qty (across posted bills)', async () => {
    const { poId } = await receiveOrder('PO-BR-CUM', 10, 100, 0);
    const [poLine] = (await buyerEnv.model('x_purchase_order_line').search([['x_order_id', '=', poId]])).ids;

    await new ServerActionService(buyerEnv).run('th_purchasing.create_bill', { model: 'x_purchase_order', ids: [poId] });
    const [poBill] = await buyerEnv.model('x_purchase_order').browse(poId).read(['x_bill_id']);
    const billA = oneId(poBill?.x_bill_id);
    const [lineA] = (await buyerEnv.model('x_purchase_bill_line').search([['x_bill_id', '=', billA]])).ids;
    await buyerEnv.model('x_purchase_bill_line').browse(lineA!).write({ x_qty: 6 });
    await new ServerActionService(buyerEnv).run('th_purchasing.bill_check_match', { model: 'x_purchase_bill', ids: [billA] });
    await new ServerActionService(buyerEnv).run('th_purchasing.bill_post', { model: 'x_purchase_bill', ids: [billA] });

    // Second bill for the same PO line: 6 already posted + 5 = 11 > 10 received
    const [billB] = (await buyerEnv.model('x_purchase_bill').create({
      x_name: 'VB-CUM-002',
      x_order_id: poId,
      x_partner_id: vendorId,
      x_company_id: companyId,
      x_line_ids: [{
        op: 'create',
        values: { x_order_line_id: poLine, x_name: 'Bridge Widget', x_qty: 5, x_price_unit: 100, x_tax_rate: 0, x_company_id: companyId },
      }],
    })).ids;
    await new ServerActionService(buyerEnv).run('th_purchasing.bill_check_match', { model: 'x_purchase_bill', ids: [billB!] });
    const [mismatch] = await buyerEnv.model('x_purchase_bill').browse(billB!).read(['x_match_status', 'x_match_note']);
    expect(mismatch?.x_match_status).toBe('mismatch');
    expect(String(mismatch?.x_match_note ?? '')).toMatch(/cumulative billed qty/i);
    await expect(new ServerActionService(buyerEnv).run('th_purchasing.bill_post', { model: 'x_purchase_bill', ids: [billB!] }))
      .rejects.toThrow(/cumulative billed qty/i);
  });

  it('rejects a purchase order that is not in the company currency', async () => {
    let [otherId] = (await su.model('res.currency').search([['id', '!=', currencyId]], { limit: 1 })).ids;
    if (!otherId) [otherId] = (await su.model('res.currency').create({ name: 'EUR' })).ids;
    const [poId] = (await buyerEnv.model('x_purchase_order').create({
      x_name: 'PO-BR-USD',
      x_partner_id: vendorId,
      x_user_id: buyerId,
      x_currency_id: otherId,
      x_company_id: companyId,
      x_line_ids: [{
        op: 'create',
        values: { x_product_id: productId, x_name: 'Bridge Widget', x_product_sku: 'BRG-WDG', x_qty: 1, x_price_unit: 10, x_tax_rate: 0, x_company_id: companyId },
      }],
    })).ids;
    await expect(new ServerActionService(buyerEnv).run('th_purchasing.po_send', { model: 'x_purchase_order', ids: [poId!] }))
      .rejects.toThrow(/company currency/i);
    await expect(new ServerActionService(buyerEnv).run('th_purchasing.po_confirm', { model: 'x_purchase_order', ids: [poId!] }))
      .rejects.toThrow(/company currency/i);
    const [po] = await buyerEnv.model('x_purchase_order').browse(poId!).read(['x_state']);
    expect(po?.x_state).toBe('draft');
  });

  it('does not post a second GL entry when a receipt or bill GL link is cleared and re-posted', async () => {
    const { poId, recId, pickId } = await receiveOrder('PO-BR-REPOST', 4, 100, 0);
    const [recDone] = await buyerEnv.model('x_purchase_receipt').browse(recId).read(['x_gl_move_id']);
    const recGl = oneId(recDone?.x_gl_move_id);
    expect(recGl).toBeGreaterThan(0);

    // x_gl_move_id is system-only (writeGroups): clear it as system, the on_write rule then re-posts as system
    await su.model('x_purchase_receipt').browse(recId).write({ x_gl_move_id: false });
    // receipt_post is automation_only: a direct call is refused, the re-post comes from the on_write rule above
    await expect(new ServerActionService(buyerEnv).run('th_purchasing.receipt_post', { model: 'x_purchase_receipt', ids: [recId] }))
      .rejects.toThrow(/runs only from an automation rule/i);
    const grnMoves = await su.model('x_move').searchRead([['x_stock_picking_id', '=', pickId]], ['id']);
    expect(grnMoves.length).toBe(1);
    const [recAgain] = await buyerEnv.model('x_purchase_receipt').browse(recId).read(['x_gl_move_id']);
    expect(oneId(recAgain?.x_gl_move_id)).toBe(recGl);

    await new ServerActionService(buyerEnv).run('th_purchasing.create_bill', { model: 'x_purchase_order', ids: [poId] });
    const [poBill] = await buyerEnv.model('x_purchase_order').browse(poId).read(['x_bill_id']);
    const billId = oneId(poBill?.x_bill_id);
    await new ServerActionService(buyerEnv).run('th_purchasing.bill_check_match', { model: 'x_purchase_bill', ids: [billId] });
    await new ServerActionService(buyerEnv).run('th_purchasing.bill_post', { model: 'x_purchase_bill', ids: [billId] });
    const [billDone] = await buyerEnv.model('x_purchase_bill').browse(billId).read(['x_name', 'x_gl_move_id']);
    const billGl = oneId(billDone?.x_gl_move_id);
    expect(billGl).toBeGreaterThan(0);

    await su.model('x_purchase_bill').browse(billId).write({ x_gl_move_id: false });
    // bill_gl_post is automation_only: the on_write rule above re-posts it; a direct call must be refused
    await expect(new ServerActionService(buyerEnv).run('th_purchasing.bill_gl_post', { model: 'x_purchase_bill', ids: [billId] }))
      .rejects.toThrow(/runs only from an automation rule/i);
    const billMoves = await su.model('x_move').searchRead([['x_ref', '=', `BILL #${billId} ${String(billDone?.x_name)}`]], ['id']);
    expect(billMoves.length).toBe(1);
    const [billAgain] = await buyerEnv.model('x_purchase_bill').browse(billId).read(['x_gl_move_id']);
    expect(oneId(billAgain?.x_gl_move_id)).toBe(billGl);
  });
  it('posts GR/IR once when the receipt transfer is validated from Inventory first (exact amounts)', async () => {
    const [poId] = (await buyerEnv.model('x_purchase_order').create({
      x_name: 'PO-BR-INV', x_currency_id: currencyId,
      x_partner_id: vendorId,
      x_user_id: buyerId,
      x_company_id: companyId,
      x_line_ids: [{
        op: 'create',
        values: { x_product_id: productId, x_name: 'Bridge Widget', x_product_sku: 'BRG-WDG', x_qty: 3, x_price_unit: 200, x_tax_rate: 0, x_company_id: companyId },
      }],
    })).ids;
    await new ServerActionService(buyerEnv).run('th_purchasing.po_confirm', { model: 'x_purchase_order', ids: [poId!] });
    const [po] = await buyerEnv.model('x_purchase_order').browse(poId!).read(['x_receipt_id']);
    const recId = oneId(po?.x_receipt_id);
    const [rec] = await buyerEnv.model('x_purchase_receipt').browse(recId).read(['x_picking_id']);
    const pickId = oneId(rec?.x_picking_id);

    await new ServerActionService(invEnv).run('th_inventory.picking_validate', { model: 'x_stock_picking', ids: [pickId] });
    const [pick] = await sys().model('x_stock_picking').browse(pickId).read(['x_state']);
    expect(pick?.x_state).toBe('done');

    const grn = await su.model('x_move').searchRead([['x_stock_picking_id', '=', pickId]], ['id']);
    expect(grn.length).toBe(1);
    const grnLines = await glLinesByCode(Number(grn[0]!.id));
    expect(grnLines.count).toBe(2);
    expect(grnLines.byCode['1130']?.x_debit).toBeCloseTo(600, 2);
    expect(grnLines.byCode['2110']?.x_credit).toBeCloseTo(600, 2);
    const [recAfter] = await sys().model('x_purchase_receipt').browse(recId).read(['x_gl_move_id']);
    expect(oneId(recAfter?.x_gl_move_id)).toBe(grn[0]!.id);

    // X4: the PO cannot be cancelled once its transfer is done
    await expect(new ServerActionService(buyerEnv).run('th_purchasing.po_cancel', { model: 'x_purchase_order', ids: [poId!] }))
      .rejects.toThrow(/already done/i);

    // Validating the receipt afterwards must not post a second GRN
    await new ServerActionService(buyerEnv).run('th_purchasing.receipt_validate', { model: 'x_purchase_receipt', ids: [recId] });
    const grnAgain = await su.model('x_move').searchRead([['x_stock_picking_id', '=', pickId]], ['id']);
    expect(grnAgain.length).toBe(1);
  });

  it('posts a reversing GR/IR entry when a return of a bridged receipt is validated (exact amounts)', async () => {
    const { recId, pickId } = await receiveOrder('PO-BR-RET', 4, 100, 0);
    const [recDone] = await buyerEnv.model('x_purchase_receipt').browse(recId).read(['x_state']);
    expect(recDone?.x_state).toBe('done');

    await new ServerActionService(invEnv).run('th_inventory.picking_return', { model: 'x_stock_picking', ids: [pickId] });
    const returns = await sys().model('x_stock_picking').searchRead([['x_origin_picking_id', '=', pickId]], ['id', 'x_state']);
    expect(returns.length).toBe(1);
    const retId = Number(returns[0]!.id);

    await new ServerActionService(invEnv).run('th_inventory.picking_validate', { model: 'x_stock_picking', ids: [retId] });
    // fresh env: the su env caches the picking as draft from the earlier read
    const [retDone] = await handle.env({ uid: 1 }).model('x_stock_picking').searchRead([['id', '=', retId]], ['x_state']);
    expect(retDone?.x_state).toBe('done');

    const reversal = await su.model('x_move').searchRead([['x_stock_picking_id', '=', retId]], ['id', 'x_ref']);
    expect(reversal.length).toBe(1);
    const rl = await glLinesByCode(Number(reversal[0]!.id));
    // Dr 2110 at the PO price (4 x 100), Cr 1130 at AVCO (the return's stock value), difference to 5110
    const [retMove] = await su.model('x_stock_move').searchRead([['x_picking_id', '=', retId]], ['x_qty', 'x_value']);
    expect(Number(retMove?.x_qty)).toBeCloseTo(4, 4);
    const stockValue = Math.abs(Number(retMove?.x_value));
    expect(stockValue).toBeGreaterThan(0);
    const poValue = 400;
    const variance = Math.round((poValue - stockValue) * 100) / 100;
    expect(rl.byCode['2110']?.x_debit).toBeCloseTo(poValue, 2);
    expect(rl.byCode['2110']?.x_credit).toBeCloseTo(0, 2);
    expect(rl.byCode['1130']?.x_credit).toBeCloseTo(stockValue, 2);
    expect(rl.byCode['1130']?.x_debit).toBeCloseTo(0, 2);
    expect(rl.byCode['5110']?.x_credit ?? 0).toBeCloseTo(Math.max(variance, 0), 2);
    expect(rl.byCode['5110']?.x_debit ?? 0).toBeCloseTo(Math.max(-variance, 0), 2);
    expect(poValue + Math.max(-variance, 0)).toBeCloseTo(stockValue + Math.max(variance, 0), 2);

    await expect(new ServerActionService(invEnv).run('th_inventory.picking_return', { model: 'x_stock_picking', ids: [pickId] }))
      .rejects.toThrow(/already been returned/i);
    const reversalAgain = await su.model('x_move').searchRead([['x_stock_picking_id', '=', retId]], ['id']);
    expect(reversalAgain).toHaveLength(1);
  });

  it('blocks forged GR/IR return provenance and ignores a caller supplied return price', async () => {
    const { pickId } = await receiveOrder('PO-BR-RET-GUARD', 2, 100, 0);
    await expect(invEnv.model('x_stock_picking').create({
      x_picking_type: 'return_out',
      x_origin_picking_id: pickId,
      x_company_id: companyId,
    })).rejects.toThrow();
    await expect(invEnv.model('x_stock_picking').create({
      x_picking_type: 'return_in',
      x_origin_picking_id: pickId,
      x_company_id: companyId + 99_999,
    })).rejects.toThrow();

    const [vendLoc] = (await su.model('x_stock_location').search([['x_company_id', '=', companyId], ['x_usage', '=', 'supplier']], { limit: 1 })).ids;
    const [fakeReturn] = (await invEnv.model('x_stock_picking').create({
      x_picking_type: 'return_out',
      x_location_id: locStock,
      x_location_dest_id: vendLoc,
      x_company_id: companyId,
    })).ids;
    await expect(invEnv.model('x_stock_move').create({
      x_picking_id: fakeReturn,
      x_name: 'Forged source move',
      x_product_id: productId,
      x_qty: 2,
      x_price_unit: 100_000,
      x_origin_move_id: (await su.model('x_stock_move').search([['x_picking_id', '=', pickId]], { limit: 1 })).ids[0],
      x_location_id: locStock,
      x_location_dest_id: vendLoc,
      x_company_id: companyId,
    })).rejects.toThrow();
    await expect(invEnv.model('x_stock_move').create({
      x_picking_id: fakeReturn,
      x_name: 'Wrong product source move',
      x_product_id: productId + 99_999,
      x_qty: 2,
      x_price_unit: 100_000,
      x_origin_move_id: (await su.model('x_stock_move').search([['x_picking_id', '=', pickId]], { limit: 1 })).ids[0],
      x_location_id: locStock,
      x_location_dest_id: vendLoc,
      x_company_id: companyId,
    })).rejects.toThrow();

    await invEnv.model('x_stock_move').create({
      x_picking_id: fakeReturn,
      x_name: 'Unlinked high-price return',
      x_product_id: productId,
      x_qty: 1,
      x_price_unit: 100_000,
      x_location_id: locStock,
      x_location_dest_id: vendLoc,
      x_company_id: companyId,
    });
    await new ServerActionService(invEnv).run('th_inventory.picking_validate', { model: 'x_stock_picking', ids: [fakeReturn!] });
    const entries = await su.model('x_move').searchRead([['x_stock_picking_id', '=', fakeReturn]], ['id']);
    expect(entries).toHaveLength(0);
  });

  it('H1: an inventory-only user validates an internal transfer and a plain incoming transfer; neither touches GR/IR', async () => {
    // invEnv is the shared warehouse user created in beforeAll

    const [shelfId] = (await su.model('x_stock_location').create({ x_name: 'Shelf H1', x_usage: 'internal', x_company_id: companyId })).ids;
    const [vendLoc] = (await su.model('x_stock_location').search([['x_company_id', '=', companyId], ['x_usage', '=', 'supplier']], { limit: 1 })).ids;

    // internal transfer: stock -> shelf
    const [internalId] = (await invEnv.model('x_stock_picking').create({ x_picking_type: 'internal', x_location_id: locStock, x_location_dest_id: shelfId, x_company_id: companyId })).ids;
    await invEnv.model('x_stock_move').create({ x_picking_id: internalId, x_name: 'Shelf move', x_product_id: productId, x_uom_id: uomUnitId, x_qty: 1, x_location_id: locStock, x_location_dest_id: shelfId, x_company_id: companyId });
    await new ServerActionService(invEnv).run('th_inventory.picking_validate', { model: 'x_stock_picking', ids: [internalId!] });
    const [internalDone] = await handle.env({ uid: 1 }).model('x_stock_picking').searchRead([['id', '=', internalId]], ['x_state']);
    expect(internalDone?.x_state).toBe('done');

    // plain incoming transfer with no purchase order behind it
    const [incomingId] = (await invEnv.model('x_stock_picking').create({ x_picking_type: 'incoming', x_location_id: vendLoc, x_location_dest_id: locStock, x_partner_id: vendorId, x_company_id: companyId })).ids;
    await invEnv.model('x_stock_move').create({ x_picking_id: incomingId, x_name: 'Plain incoming', x_product_id: productId, x_uom_id: uomUnitId, x_qty: 2, x_price_unit: 50, x_location_id: vendLoc, x_location_dest_id: locStock, x_company_id: companyId });
    await new ServerActionService(invEnv).run('th_inventory.picking_validate', { model: 'x_stock_picking', ids: [incomingId!] });
    const [incomingDone] = await handle.env({ uid: 1 }).model('x_stock_picking').searchRead([['id', '=', incomingId]], ['x_state']);
    expect(incomingDone?.x_state).toBe('done');

    // neither transfer is a bridged receipt: no GR/IR (2110) line on any entry for them
    for (const pid of [internalId!, incomingId!]) {
      const moves = await su.model('x_move').searchRead([['x_stock_picking_id', '=', pid]], ['id']);
      for (const m of moves) expect((await glLinesByCode(Number(m.id))).byCode['2110']).toBeUndefined();
    }
  });

  it('B1: two different bills with the same vendor reference both post their own AP', async () => {
    const orderA = await receiveOrder('PO-BR-DUPREF-A', 2, 100, 0);
    const orderB = await receiveOrder('PO-BR-DUPREF-B', 3, 100, 0);
    const billIds: number[] = [];
    for (const order of [orderA, orderB]) {
      await new ServerActionService(buyerEnv).run('th_purchasing.create_bill', { model: 'x_purchase_order', ids: [order.poId] });
      const [poBill] = await buyerEnv.model('x_purchase_order').browse(order.poId).read(['x_bill_id']);
      const billId = oneId(poBill?.x_bill_id);
      await buyerEnv.model('x_purchase_bill').browse(billId).write({ x_name: 'INV-DUP-001' });
      await new ServerActionService(buyerEnv).run('th_purchasing.bill_check_match', { model: 'x_purchase_bill', ids: [billId] });
      await new ServerActionService(buyerEnv).run('th_purchasing.bill_post', { model: 'x_purchase_bill', ids: [billId] });
      billIds.push(billId);
    }

    const expectedAp = [200, 300];
    const glIds: number[] = [];
    for (const [i, billId] of billIds.entries()) {
      const [b] = await buyerEnv.model('x_purchase_bill').browse(billId).read(['x_state', 'x_gl_move_id']);
      expect(b?.x_state).toBe('posted');
      const gl = oneId(b?.x_gl_move_id);
      glIds.push(gl);
      const lines = await glLinesByCode(gl);
      expect(lines.byCode['2100']?.x_credit).toBeCloseTo(expectedAp[i]!, 2);
    }
    expect(new Set(glIds).size).toBe(2);
  });

  it('L2: a cancelled PO blocks receipt validation and Inventory validation of its transfer; a zero-value transfer validated in Inventory blocks cancel', async () => {
    const [poId] = (await buyerEnv.model('x_purchase_order').create({
      x_name: 'PO-BR-L2', x_currency_id: currencyId,
      x_partner_id: vendorId,
      x_user_id: buyerId,
      x_company_id: companyId,
      x_line_ids: [{
        op: 'create',
        values: { x_product_id: productId, x_name: 'Bridge Widget', x_product_sku: 'BRG-WDG', x_qty: 2, x_price_unit: 40, x_tax_rate: 0, x_company_id: companyId },
      }],
    })).ids;
    await new ServerActionService(buyerEnv).run('th_purchasing.po_confirm', { model: 'x_purchase_order', ids: [poId!] });
    const [po] = await buyerEnv.model('x_purchase_order').browse(poId!).read(['x_receipt_id']);
    const recId = oneId(po?.x_receipt_id);
    const [rec] = await buyerEnv.model('x_purchase_receipt').browse(recId).read(['x_picking_id']);
    const pickId = oneId(rec?.x_picking_id);

    await new ServerActionService(buyerEnv).run('th_purchasing.po_cancel', { model: 'x_purchase_order', ids: [poId!] });
    await expect(new ServerActionService(buyerEnv).run('th_purchasing.receipt_validate', { model: 'x_purchase_receipt', ids: [recId] }))
      .rejects.toThrow(/cancelled/i);
    await expect(new ServerActionService(invEnv).run('th_inventory.picking_validate', { model: 'x_stock_picking', ids: [pickId] }))
      .rejects.toThrow(/cancelled/i);
    const [pickAfter] = await handle.env({ uid: 1 }).model('x_stock_picking').searchRead([['id', '=', pickId]], ['x_state']);
    expect(pickAfter?.x_state).toBe('draft');
    const [recAfter] = await buyerEnv.model('x_purchase_receipt').browse(recId).read(['x_state']);
    expect(recAfter?.x_state).toBe('draft');

    // zero-value transfer: validated in Inventory it posts no GL entry, but it is done, so the PO can no longer be cancelled
    const [zeroPoId] = (await buyerEnv.model('x_purchase_order').create({
      x_name: 'PO-BR-ZERO', x_currency_id: currencyId,
      x_partner_id: vendorId,
      x_user_id: buyerId,
      x_company_id: companyId,
      x_line_ids: [{
        op: 'create',
        values: { x_product_id: productId, x_name: 'Bridge Widget', x_product_sku: 'BRG-WDG', x_qty: 1, x_price_unit: 0, x_tax_rate: 0, x_company_id: companyId },
      }],
    })).ids;
    await new ServerActionService(buyerEnv).run('th_purchasing.po_confirm', { model: 'x_purchase_order', ids: [zeroPoId!] });
    const [zeroPo] = await buyerEnv.model('x_purchase_order').browse(zeroPoId!).read(['x_receipt_id']);
    const [zeroRec] = await buyerEnv.model('x_purchase_receipt').browse(oneId(zeroPo?.x_receipt_id)).read(['x_picking_id']);
    const zeroPick = oneId(zeroRec?.x_picking_id);
    await new ServerActionService(invEnv).run('th_inventory.picking_validate', { model: 'x_stock_picking', ids: [zeroPick] });
    const [zeroPickDone] = await handle.env({ uid: 1 }).model('x_stock_picking').searchRead([['id', '=', zeroPick]], ['x_state']);
    expect(zeroPickDone?.x_state).toBe('done');
    await expect(new ServerActionService(buyerEnv).run('th_purchasing.po_cancel', { model: 'x_purchase_order', ids: [zeroPoId!] }))
      .rejects.toThrow(/already done/i);
  });

  it('L3: a receipt validated after its transfer was validated in Inventory with a changed qty takes the moved qty', async () => {
    const [poId] = (await buyerEnv.model('x_purchase_order').create({
      x_name: 'PO-BR-L3', x_currency_id: currencyId,
      x_partner_id: vendorId,
      x_user_id: buyerId,
      x_company_id: companyId,
      x_line_ids: [{
        op: 'create',
        values: { x_product_id: productId, x_name: 'Bridge Widget', x_product_sku: 'BRG-WDG', x_qty: 10, x_price_unit: 20, x_tax_rate: 0, x_company_id: companyId },
      }],
    })).ids;
    await new ServerActionService(buyerEnv).run('th_purchasing.po_confirm', { model: 'x_purchase_order', ids: [poId!] });
    const [po] = await buyerEnv.model('x_purchase_order').browse(poId!).read(['x_receipt_id']);
    const recId = oneId(po?.x_receipt_id);
    const [rec] = await buyerEnv.model('x_purchase_receipt').browse(recId).read(['x_picking_id']);
    const pickId = oneId(rec?.x_picking_id);

    // Inventory receives 9 of the 10 ordered, then validates the transfer
    const [mv] = await invEnv.model('x_stock_move').searchRead([['x_picking_id', '=', pickId]], ['id']);
    await invEnv.model('x_stock_move').browse(Number(mv!.id)).write({ x_qty: 9 });
    await new ServerActionService(invEnv).run('th_inventory.picking_validate', { model: 'x_stock_picking', ids: [pickId] });
    const [pickDone] = await handle.env({ uid: 1 }).model('x_stock_picking').searchRead([['id', '=', pickId]], ['x_state']);
    expect(pickDone?.x_state).toBe('done');

    // the receipt follows the moved qty instead of trying to write into the locked move
    await new ServerActionService(buyerEnv).run('th_purchasing.receipt_validate', { model: 'x_purchase_receipt', ids: [recId] });
    const [recDone] = await buyerEnv.model('x_purchase_receipt').browse(recId).read(['x_state']);
    expect(recDone?.x_state).toBe('done');
    const [line] = await buyerEnv.model('x_purchase_receipt_line').searchRead([['x_receipt_id', '=', recId]], ['x_qty_received']);
    expect(Number(line?.x_qty_received)).toBeCloseTo(9, 4);

    const grn = await su.model('x_move').searchRead([['x_stock_picking_id', '=', pickId]], ['id']);
    expect(grn.length).toBe(1);
    const grnLines = await glLinesByCode(Number(grn[0]!.id));
    expect(grnLines.byCode['1130']?.x_debit).toBeCloseTo(180, 2);
    expect(grnLines.byCode['2110']?.x_credit).toBeCloseTo(180, 2);
  });

  it('blocks cancelling a purchase order once its receipt is done, but still cancels a draft one', async () => {
    const { poId } = await receiveOrder('PO-BR-CAN', 2, 50, 0);
    await expect(new ServerActionService(buyerEnv).run('th_purchasing.po_cancel', { model: 'x_purchase_order', ids: [poId] }))
      .rejects.toThrow(/already done/i);
    const [poKept] = await buyerEnv.model('x_purchase_order').browse(poId).read(['x_state']);
    expect(poKept?.x_state).toBe('purchase');

    const [draftId] = (await buyerEnv.model('x_purchase_order').create({
      x_name: 'PO-BR-DRAFT-CANCEL', x_currency_id: currencyId,
      x_partner_id: vendorId,
      x_user_id: buyerId,
      x_company_id: companyId,
      x_line_ids: [{
        op: 'create',
        values: { x_product_id: productId, x_name: 'Bridge Widget', x_product_sku: 'BRG-WDG', x_qty: 1, x_price_unit: 10, x_tax_rate: 0, x_company_id: companyId },
      }],
    })).ids;
    await new ServerActionService(buyerEnv).run('th_purchasing.po_cancel', { model: 'x_purchase_order', ids: [draftId!] });
    const [draftDone] = await buyerEnv.model('x_purchase_order').browse(draftId!).read(['x_state']);
    expect(draftDone?.x_state).toBe('cancel');
  });
  it('matches and posts a hand-made bill with no receipt link; the price variance still goes to 5110', async () => {
    const { poId } = await receiveOrder('PO-BR-NOLINK', 10, 100, 0);
    const [poLineId] = (await buyerEnv.model('x_purchase_order_line').search([['x_order_id', '=', poId]])).ids;

    // Hand-made bill with no receipt link: the match reads the PO's receipt and must not write the locked link
    const [billId] = (await buyerEnv.model('x_purchase_bill').create({
      x_name: 'VB-NOLINK-001',
      x_order_id: poId,
      x_partner_id: vendorId,
      x_company_id: companyId,
      x_line_ids: [{
        op: 'create',
        values: { x_order_line_id: poLineId, x_name: 'Bridge Widget', x_qty: 10, x_price_unit: 105, x_tax_rate: 0, x_company_id: companyId },
      }],
    })).ids;
    const [created] = await sys().model('x_purchase_bill').browse(billId!).read(['x_receipt_id']);
    expect(oneId(created?.x_receipt_id)).toBe(0);

    await new ServerActionService(buyerEnv).run('th_purchasing.bill_check_match', { model: 'x_purchase_bill', ids: [billId!] });
    const [matched] = await sys().model('x_purchase_bill').browse(billId!).read(['x_match_status', 'x_receipt_id']);
    expect(matched?.x_match_status).toBe('matched');
    expect(oneId(matched?.x_receipt_id)).toBe(0);

    await new ServerActionService(buyerEnv).run('th_purchasing.bill_post', { model: 'x_purchase_bill', ids: [billId!] });
    const [billDone] = await sys().model('x_purchase_bill').browse(billId!).read(['x_state', 'x_gl_move_id', 'x_amount_total', 'x_receipt_id']);
    expect(billDone?.x_state).toBe('posted');
    expect(billDone?.x_amount_total).toBeCloseTo(1050, 2);
    expect(oneId(billDone?.x_receipt_id)).toBe(0);

    // The bill GL reads the receipt through the PO, so the 105 price still lands in 5110
    const billGl = oneId(billDone?.x_gl_move_id);
    expect(billGl).toBeGreaterThan(0);
    const bg = await glLinesByCode(billGl);
    expect(bg.count).toBe(3);
    expect(bg.byCode['2110']?.x_debit).toBeCloseTo(1000, 2);
    expect(bg.byCode['5110']?.x_debit).toBeCloseTo(50, 2);
    expect(bg.byCode['5110']?.x_credit).toBeCloseTo(0, 2);
    expect(bg.byCode['2100']?.x_credit).toBeCloseTo(1050, 2);
  });

  it('creates and posts a vendor credit note for a full purchase return with 7% VAT (Dr 2100 / Cr 2110 + Cr 1140)', async () => {
    const { poId, pickId } = await receiveOrder('PO-BR-VCN-FULL', 10, 500, 7);

    // 1. Bill and post all 10 units (5000 + 350 VAT = 5350 AP)
    await new ServerActionService(buyerEnv).run('th_purchasing.create_bill', { model: 'x_purchase_order', ids: [poId] });
    const [poBill] = await buyerEnv.model('x_purchase_order').browse(poId).read(['x_bill_id']);
    const billId = oneId(poBill?.x_bill_id);
    await new ServerActionService(buyerEnv).run('th_purchasing.bill_post', { model: 'x_purchase_bill', ids: [billId] });
    const [postedBill] = await buyerEnv.model('x_purchase_bill').browse(billId).read(['x_gl_move_id']);
    const billGlId = oneId(postedBill?.x_gl_move_id);

    // 2. Return all 10 units in Inventory and validate
    await new ServerActionService(invEnv).run('th_inventory.picking_return', { model: 'x_stock_picking', ids: [pickId] });
    const returns = await sys().model('x_stock_picking').searchRead([['x_origin_picking_id', '=', pickId]], ['id']);
    expect(returns).toHaveLength(1);
    const retId = Number(returns[0]!.id);
    await new ServerActionService(invEnv).run('th_inventory.picking_validate', { model: 'x_stock_picking', ids: [retId] });

    // 3. Create vendor credit note from the return transfer and post it
    await new ServerActionService(invEnv).run('th_purchasing.return_create_credit', { model: 'x_stock_picking', ids: [retId] });
    const refunds = await buyerEnv.model('x_purchase_bill').searchRead(
      [['x_return_picking_id', '=', retId], ['x_bill_type', '=', 'in_refund']],
      ['id', 'x_state', 'x_amount_untaxed', 'x_amount_tax', 'x_amount_total', 'x_origin_bill_id'],
    );
    expect(refunds).toHaveLength(1);
    const vcnId = Number(refunds[0]!.id);
    expect(refunds[0]!.x_state).toBe('draft');
    expect(oneId(refunds[0]!.x_origin_bill_id)).toBe(billId);
    expect(refunds[0]!.x_amount_untaxed).toBeCloseTo(5000, 2);
    expect(refunds[0]!.x_amount_tax).toBeCloseTo(350, 2);
    expect(refunds[0]!.x_amount_total).toBeCloseTo(5350, 2);

    await new ServerActionService(buyerEnv).run('th_purchasing.bill_post', { model: 'x_purchase_bill', ids: [vcnId] });
    const [vcnDone] = await buyerEnv.model('x_purchase_bill').browse(vcnId).read(['x_state', 'x_match_status', 'x_gl_move_id']);
    expect(vcnDone?.x_state).toBe('posted');
    expect(vcnDone?.x_match_status).toBe('matched');

    const vcnGlId = oneId(vcnDone?.x_gl_move_id);
    expect(vcnGlId).toBeGreaterThan(0);
    const [vcnMove] = await su.model('x_move').browse(vcnGlId).read(['x_move_type', 'x_state', 'x_origin_move_id', 'x_partner_id']);
    expect(vcnMove?.x_move_type).toBe('in_refund');
    expect(vcnMove?.x_state).toBe('posted');
    expect(oneId(vcnMove?.x_origin_move_id)).toBe(billGlId);
    expect(oneId(vcnMove?.x_partner_id)).toBe(vendorId);

    const gl = await glLinesByCode(vcnGlId);
    expect(gl.count).toBe(3);
    expect(gl.byCode['2100']?.x_debit).toBeCloseTo(5350, 2);
    expect(gl.byCode['2100']?.x_credit).toBeCloseTo(0, 2);
    expect(gl.byCode['2110']?.x_credit).toBeCloseTo(5000, 2);
    expect(gl.byCode['2110']?.x_debit).toBeCloseTo(0, 2);
    expect(gl.byCode['1140']?.x_credit).toBeCloseTo(350, 2);
    expect(gl.byCode['1140']?.x_debit).toBeCloseTo(0, 2);
    expect(gl.byCode['5110']).toBeUndefined();
  });

  it('checks the vendor of a vendor credit note against a purchasing bill without a header partner (#151)', async () => {
    const { poId } = await receiveOrder('PO-BR-VCN-VENDOR', 2, 100, 7);
    await new ServerActionService(buyerEnv).run('th_purchasing.create_bill', { model: 'x_purchase_order', ids: [poId] });
    const [poBill] = await buyerEnv.model('x_purchase_order').browse(poId).read(['x_bill_id']);
    const billId = oneId(poBill?.x_bill_id);
    await new ServerActionService(buyerEnv).run('th_purchasing.bill_post', { model: 'x_purchase_bill', ids: [billId] });
    const [postedBill] = await buyerEnv.model('x_purchase_bill').browse(billId).read(['x_gl_move_id']);
    const billGlId = oneId(postedBill?.x_gl_move_id);
    // the purchasing bill keeps its vendor on the payable line only
    const [billMove] = await su.model('x_move').browse(billGlId).read(['x_partner_id', 'x_state']);
    expect(billMove?.x_state).toBe('posted');
    expect(oneId(billMove?.x_partner_id)).toBe(0);

    const accounts = await su.model('x_account').searchRead([['x_company_id', '=', companyId]], ['id', 'x_code']);
    const acc = Object.fromEntries(accounts.map((a) => [a.x_code as string, a.id as number]));
    const other = (await su.model('res.partner').create({ name: 'Other vendor #151' })).ids[0]!;
    const noteLine = (code: string, partner: number | null, amount: number) => ({
      op: 'create',
      values: {
        x_name: code, x_account_id: acc[code], x_partner_id: partner ?? undefined, x_debit: amount > 0 ? amount : 0, x_credit: amount < 0 ? -amount : 0,
        x_amount_currency: amount, x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: companyId,
      },
    });
    // linePartner goes on the payable line (2100); extraPartner (a carrier) on the GR/IR line
    const note = (partner: number | null, linePartner: number | null, extraPartner: number | null = null) => su.model('x_move').create({
      x_move_type: 'in_refund', x_company_id: companyId, x_currency_id: currencyId, x_company_currency_id: currencyId,
      x_partner_id: partner ?? undefined, x_date: '2026-07-20', x_origin_move_id: billGlId,
      x_line_ids: [noteLine('2100', linePartner, 107), noteLine('2110', extraPartner, -100), noteLine('1140', null, -7)],
    }).then((r) => r.ids[0]!);

    // another vendor in the header, or only on the note's lines, is refused
    await expect(note(other, other)).rejects.toThrow(/CN-ORIGIN-MISMATCH/);
    await expect(note(null, other)).rejects.toThrow(/CN-ORIGIN-MISMATCH/);
    await expect(note(null, other, vendorId)).rejects.toThrow(/CN-ORIGIN-MISMATCH/);
    // the bill's vendor on the payable line is accepted even when another line names an unrelated partner
    const carrier = (await su.model('res.partner').create({ name: 'Carrier #151' })).ids[0]!;
    expect(await note(null, vendorId, carrier)).toBeGreaterThan(0);
    expect(await note(vendorId, vendorId, carrier)).toBeGreaterThan(0);
    // documented gap: a note that names no vendor at all is not compared
    expect(await note(null, null)).toBeGreaterThan(0);
    // #156: another liability + reconcilable + partner-required account (an employee payable) is not the AP account,
    // so a partner on it is not taken as the vendor
    const empPayable = (await su.model('x_account').create({
      x_code: '2190', x_name: 'Employee Payable #156', x_type: 'liability', x_reconcile: true, x_partner_required: true, x_company_id: companyId,
    })).ids[0]!;
    const employee = (await su.model('res.partner').create({ name: 'Employee #156' })).ids[0]!;
    const empNote = (apPartner: number | null) => su.model('x_move').create({
      x_move_type: 'in_refund', x_company_id: companyId, x_currency_id: currencyId, x_company_currency_id: currencyId,
      x_date: '2026-07-20', x_origin_move_id: billGlId,
      x_line_ids: [
        noteLine('2100', apPartner, 100),
        { op: 'create', values: { ...noteLine('2100', employee, 7).values, x_name: '2190', x_account_id: empPayable } },
        noteLine('2110', null, -100), noteLine('1140', null, -7),
      ],
    }).then((r) => r.ids[0]!);
    // the bill's vendor on the AP line is accepted despite another partner on the employee payable line
    expect(await empNote(vendorId)).toBeGreaterThan(0);
    // another vendor on the AP line is still refused
    await expect(empNote(other)).rejects.toThrow(/CN-ORIGIN-MISMATCH/);
    // the bill's vendor is accepted
    const ok = await note(vendorId, vendorId);
    const [okMove] = await su.model('x_move').browse(ok).read(['x_state', 'x_origin_move_id']);
    expect(okMove?.x_state).toBe('draft');
    expect(oneId(okMove?.x_origin_move_id)).toBe(billGlId);
  });

  it('credits partial return qty with 7% VAT and reverses proportional price variance', async () => {
    const { poId, pickId } = await receiveOrder('PO-BR-VCN-PART', 10, 100, 7);

    // Bill all 10 @ 105 (variance 50, VAT 73.50, AP 1123.50)
    await new ServerActionService(buyerEnv).run('th_purchasing.create_bill', { model: 'x_purchase_order', ids: [poId] });
    const [poBill] = await buyerEnv.model('x_purchase_order').browse(poId).read(['x_bill_id']);
    const billId = oneId(poBill?.x_bill_id);
    const [billLineId] = (await buyerEnv.model('x_purchase_bill_line').search([['x_bill_id', '=', billId]])).ids;
    await buyerEnv.model('x_purchase_bill_line').browse(billLineId!).write({ x_price_unit: 105 });
    await new ServerActionService(buyerEnv).run('th_purchasing.bill_post', { model: 'x_purchase_bill', ids: [billId] });

    // Partial return of 4 units
    await new ServerActionService(invEnv).run('th_inventory.picking_return', { model: 'x_stock_picking', ids: [pickId] });
    const [ret] = await sys().model('x_stock_picking').searchRead([['x_origin_picking_id', '=', pickId]], ['id']);
    const retId = Number(ret!.id);
    const [retMove] = await invEnv.model('x_stock_move').searchRead([['x_picking_id', '=', retId]], ['id']);
    await invEnv.model('x_stock_move').browse(Number(retMove!.id)).write({ x_qty: 4 });
    await new ServerActionService(invEnv).run('th_inventory.picking_validate', { model: 'x_stock_picking', ids: [retId] });

    // Buyer creates vendor credit note from PO
    await new ServerActionService(buyerEnv).run('th_purchasing.create_vendor_credit', { model: 'x_purchase_order', ids: [poId] });
    const [vcn] = await buyerEnv.model('x_purchase_bill').searchRead(
      [['x_return_picking_id', '=', retId], ['x_bill_type', '=', 'in_refund']],
      ['id', 'x_amount_untaxed', 'x_amount_tax', 'x_amount_total'],
    );
    expect(vcn).toBeDefined();
    const vcnId = Number(vcn!.id);
    expect(vcn!.x_amount_untaxed).toBeCloseTo(420, 2);
    expect(vcn!.x_amount_tax).toBeCloseTo(29.4, 2);
    expect(vcn!.x_amount_total).toBeCloseTo(449.4, 2);

    await new ServerActionService(buyerEnv).run('th_purchasing.bill_post', { model: 'x_purchase_bill', ids: [vcnId] });
    const [vcnDone] = await buyerEnv.model('x_purchase_bill').browse(vcnId).read(['x_state', 'x_gl_move_id']);
    expect(vcnDone?.x_state).toBe('posted');

    const gl = await glLinesByCode(oneId(vcnDone?.x_gl_move_id));
    expect(gl.count).toBe(4);
    expect(gl.byCode['2100']?.x_debit).toBeCloseTo(449.4, 2);
    expect(gl.byCode['2110']?.x_credit).toBeCloseTo(400, 2);
    expect(gl.byCode['5110']?.x_credit).toBeCloseTo(20, 2);
    expect(gl.byCode['1140']?.x_credit).toBeCloseTo(29.4, 2);
  });

  it('guards against duplicate credit notes, unbilled returns, and over-crediting', async () => {
    // 1. Return without a posted vendor bill must be refused
    const unbilled = await receiveOrder('PO-BR-VCN-UNBILLED', 3, 100, 7);
    await new ServerActionService(invEnv).run('th_inventory.picking_return', { model: 'x_stock_picking', ids: [unbilled.pickId] });
    const [unbilledRet] = await sys().model('x_stock_picking').searchRead([['x_origin_picking_id', '=', unbilled.pickId]], ['id']);
    const unbilledRetId = Number(unbilledRet!.id);
    await new ServerActionService(invEnv).run('th_inventory.picking_validate', { model: 'x_stock_picking', ids: [unbilledRetId] });

    await expect(new ServerActionService(invEnv).run('th_purchasing.return_create_credit', { model: 'x_stock_picking', ids: [unbilledRetId] }))
      .rejects.toThrow(/no posted vendor bill/i);

    // 2. Billed return: create credit note once, block duplicate creation & over-crediting
    const { poId, pickId } = await receiveOrder('PO-BR-VCN-GUARD', 5, 100, 7);
    const [poLineId] = (await buyerEnv.model('x_purchase_order_line').search([['x_order_id', '=', poId]])).ids;
    await new ServerActionService(buyerEnv).run('th_purchasing.create_bill', { model: 'x_purchase_order', ids: [poId] });
    const [poBill] = await buyerEnv.model('x_purchase_order').browse(poId).read(['x_bill_id']);
    await new ServerActionService(buyerEnv).run('th_purchasing.bill_post', { model: 'x_purchase_bill', ids: [oneId(poBill?.x_bill_id)] });

    await new ServerActionService(invEnv).run('th_inventory.picking_return', { model: 'x_stock_picking', ids: [pickId] });
    const [ret] = await sys().model('x_stock_picking').searchRead([['x_origin_picking_id', '=', pickId]], ['id']);
    const retId = Number(ret!.id);
    const [retMove] = await invEnv.model('x_stock_move').searchRead([['x_picking_id', '=', retId]], ['id']);
    await invEnv.model('x_stock_move').browse(Number(retMove!.id)).write({ x_qty: 2 });
    await new ServerActionService(invEnv).run('th_inventory.picking_validate', { model: 'x_stock_picking', ids: [retId] });

    await new ServerActionService(invEnv).run('th_purchasing.return_create_credit', { model: 'x_stock_picking', ids: [retId] });
    // Second call on the same return or PO must fail
    await expect(new ServerActionService(invEnv).run('th_purchasing.return_create_credit', { model: 'x_stock_picking', ids: [retId] }))
      .rejects.toThrow(/already exists/i);
    await expect(new ServerActionService(buyerEnv).run('th_purchasing.create_vendor_credit', { model: 'x_purchase_order', ids: [poId] }))
      .rejects.toThrow(/no uncredited purchase return/i);

    // Manual duplicate credit note for the same return picking must fail 3-way match / post
    const [dupVcn] = (await buyerEnv.model('x_purchase_bill').create({
      x_name: 'VCN-DUP-001',
      x_bill_type: 'in_refund',
      x_order_id: poId,
      x_return_picking_id: retId,
      x_partner_id: vendorId,
      x_company_id: companyId,
      x_line_ids: [{
        op: 'create',
        values: { x_order_line_id: poLineId, x_name: 'Bridge Widget', x_qty: 2, x_price_unit: 100, x_tax_rate: 7, x_company_id: companyId },
      }],
    })).ids;
    await expect(new ServerActionService(buyerEnv).run('th_purchasing.bill_post', { model: 'x_purchase_bill', ids: [dupVcn!] }))
      .rejects.toThrow(/already exists/i);
    await su.model('x_purchase_bill').browse(dupVcn!).unlink();

    // Over-crediting qty on the valid draft credit note (3 > 2 returned) must fail
    const [validVcn] = await buyerEnv.model('x_purchase_bill').searchRead(
      [['x_return_picking_id', '=', retId], ['x_bill_type', '=', 'in_refund'], ['x_state', '=', 'draft']],
      ['id'],
    );
    const vcnId = Number(validVcn!.id);
    const [vcnLineId] = (await buyerEnv.model('x_purchase_bill_line').search([['x_bill_id', '=', vcnId]])).ids;
    await buyerEnv.model('x_purchase_bill_line').browse(vcnLineId!).write({ x_qty: 3 });
    await expect(new ServerActionService(buyerEnv).run('th_purchasing.bill_post', { model: 'x_purchase_bill', ids: [vcnId] }))
      .rejects.toThrow(/exceeds returned qty/i);

    // Over-crediting price (150 > 100 billed) must fail
    await buyerEnv.model('x_purchase_bill_line').browse(vcnLineId!).write({ x_qty: 2, x_price_unit: 150 });
    await expect(new ServerActionService(buyerEnv).run('th_purchasing.bill_post', { model: 'x_purchase_bill', ids: [vcnId] }))
      .rejects.toThrow(/exceeds billed unit price/i);

    // Restoring valid qty and price allows posting
    await buyerEnv.model('x_purchase_bill_line').browse(vcnLineId!).write({ x_qty: 2, x_price_unit: 100 });
    await new ServerActionService(buyerEnv).run('th_purchasing.bill_post', { model: 'x_purchase_bill', ids: [vcnId] });
    const [vcnDone] = await buyerEnv.model('x_purchase_bill').browse(vcnId).read(['x_state']);
    expect(vcnDone?.x_state).toBe('posted');
  });

  it('rejects a vendor credit request whose return transfer belongs to another company', async () => {
    const [otherCo] = (await su.model('res.company').create({ name: 'VCN Other Company' })).ids as [number];
    const [srcLoc] = (await sys().model('x_stock_location').create({ x_name: 'Other WH', x_usage: 'internal', x_company_id: otherCo })).ids as [number];
    const [dstLoc] = (await sys().model('x_stock_location').create({ x_name: 'Other Vendors', x_usage: 'supplier', x_company_id: otherCo })).ids as [number];
    const [otherPick] = (await sys().model('x_stock_picking').create({
      x_name: 'RET/OTHER-CO',
      x_location_id: srcLoc,
      x_location_dest_id: dstLoc,
      x_picking_type: 'return_out',
      x_company_id: otherCo,
    })).ids as [number];
    await expect(invEnv.model('x_purchase_credit_request').create({ x_picking_id: otherPick, x_company_id: companyId }))
      .rejects.toThrow(/different company/i);
    // The request's own company must be one the caller may use (record rule)
    await expect(invEnv.model('x_purchase_credit_request').create({ x_picking_id: otherPick, x_company_id: otherCo }))
      .rejects.toThrow();
    expect((await sys().model('x_purchase_bill').search([['x_company_id', '=', otherCo], ['x_bill_type', '=', 'in_refund']])).ids).toHaveLength(0);
  });
});
