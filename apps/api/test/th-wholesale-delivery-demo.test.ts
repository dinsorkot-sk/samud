import 'reflect-metadata';
import { ButtonService, type Env, type TenantHandle } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineService } from '../src/engine/engine.service';
import { PacksService } from '../src/engine/packs.service';

const PACKS = ['th_accounting', 'th_product', 'th_inventory', 'th_sales', 'th_wholesale_delivery', 'th_wholesale_delivery_demo'] as const;

describe('th_wholesale_delivery_demo: demo data drives the whole Phase 1 flow', { timeout: 120_000 }, () => {
  const TENANT = `wholesale_demo_${Date.now().toString(36)}`;
  let engine: EngineService;
  let packs: PacksService;
  let handle: TenantHandle;
  let companyId: number;
  const su = () => handle.env({ uid: 1 });
  const idOf = (v: unknown) => (Array.isArray(v) ? (v[0] as number) : (v as number));

  const makeUser = async (login: string, groupCode: string): Promise<Env> => {
    const [groupId] = (await su().model('res.groups').search([['code', '=', groupCode]], { limit: 1 })).ids;
    const [uid] = (await su().model('res.users').create({
      name: login, login: `${login}@samud.test`, company_id: companyId, company_ids: [companyId], group_ids: [{ op: 'set', ids: [groupId!] }],
    })).ids;
    return handle.env({ uid: uid!, companyIds: [companyId] });
  };
  const press = (env: Env, model: string, id: number, action: string) => new ButtonService(env).execute(model, [id], { action });
  const onHand = async (name: string) => {
    const [product] = (await su().model('x_product').search([['x_name', '=', name], ['x_company_id', '=', companyId]], { limit: 1 })).ids;
    const locs = await su().model('x_stock_location').searchRead([['x_company_id', '=', companyId], ['x_usage', '=', 'internal']], ['id']);
    const quants = await su().model('x_stock_quant').searchRead([['x_product_id', '=', product!], ['x_location_id', 'in', locs.map((l) => l.id as number)]], ['x_qty']);
    return quants.reduce((t, q) => t + Number(q.x_qty || 0), 0);
  };

  beforeAll(async () => {
    vi.stubEnv('SAMUD_DB', 'pglite');
    vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
    vi.stubEnv('SAMUD_TENANTS', TENANT);
    vi.stubEnv('SAMUD_MODULES', 'base');
    engine = new EngineService();
    packs = new PacksService();
    handle = await engine.tenant(TENANT);
    companyId = (await su().model('res.company').search([], { limit: 1, order: 'id' })).ids[0]!;
    for (const name of PACKS) await packs.apply(handle, async () => su(), await packs.load(name), { company: companyId });
  }, 480_000);

  afterAll(async () => {
    await engine?.onApplicationShutdown();
    vi.unstubAllEnvs();
  });

  it('seeds customers, specs, products and pending prep orders, idempotently', async () => {
    expect((await su().model('x_customer_profile').search([])).ids).toHaveLength(5);
    expect((await su().model('x_customer_spec_line').search([])).ids).toHaveLength(11);
    expect((await su().model('x_prep_order').search([['x_name', 'like', 'DEMO-']])).ids).toHaveLength(3);
    const [line] = await su().model('x_prep_order_line').searchRead([['x_prep_order_id.x_name', '=', 'DEMO-0002']], ['x_spec', 'x_price_unit'], { order: 'id', limit: 1 });
    expect(line?.x_spec).toContain('สไลซ์ 3 มม.');
    expect(line?.x_price_unit).toBe(160);

    const result = await packs.apply(handle, async () => su(), await packs.load('th_wholesale_delivery_demo'), { company: companyId });
    expect(result.created).toEqual({ models: 0, fields: 0, records: 0, menus: 0, views: 0 });
  });

  it('loads demo stock once and runs a demo order end to end', async () => {
    const mgr = await makeUser('demo.mgr', 'th_wholesale_delivery.manager');
    const prep = await makeUser('demo.prep', 'th_wholesale_delivery.prep');
    const acct = await makeUser('demo.acct', 'th_wholesale_delivery.accounting');
    const [cfg] = (await su().model('x_wholesale_config').search([['x_company_id', '=', companyId]], { limit: 1 })).ids;

    await press(mgr, 'x_wholesale_config', cfg!, 'th_wholesale_delivery_demo.load_stock');
    expect(await onHand('หมูสามชั้น / Pork Belly')).toBe(80);
    await press(mgr, 'x_wholesale_config', cfg!, 'th_wholesale_delivery_demo.load_stock');
    expect(await onHand('หมูสามชั้น / Pork Belly')).toBe(80);

    const [orderId] = (await su().model('x_prep_order').search([['x_name', '=', 'DEMO-0002']], { limit: 1 })).ids;
    await press(prep, 'x_prep_order', orderId!, 'th_wholesale_delivery.prep_order_start_packing');
    const lines = await su().model('x_prep_order_line').searchRead([['x_prep_order_id', '=', orderId!]], ['id', 'x_qty_ordered'], { order: 'id' });
    for (const l of lines) await prep.model('x_prep_order_line').browse([l.id as number]).write({ x_actual_weight_kg: Number(l.x_qty_ordered) + 0.25 });
    await press(prep, 'x_prep_order', orderId!, 'th_wholesale_delivery.prep_order_ready');
    await press(acct, 'x_prep_order', orderId!, 'th_wholesale_delivery.prep_order_bill');

    const [row] = await su().model('x_prep_order').searchRead([['id', '=', orderId!]], ['x_state', 'x_billed_amount', 'x_promptpay_payload', 'x_invoice_id']);
    expect(row?.x_state).toBe('billed');
    // 20.25 x 160 + 15.25 x 145 + 5.25 x 185
    expect(row?.x_billed_amount).toBe(6422.5);
    expect(String(row?.x_promptpay_payload)).toMatch(/^000201010212/);
    expect(idOf(row!.x_invoice_id)).toBeGreaterThan(0);
    expect(await onHand('หมูสามชั้น / Pork Belly')).toBe(59.75);

    const cron = await su().model('ir.cron').search([['key', '=', 'th_wholesale_delivery.cron_stock_alert_scan']]);
    await cron.call('run_now');
    const alerts = await su().model('x_stock_alert').searchRead([['x_alert_type', '=', 'low_stock'], ['x_state', '=', 'open']], ['x_name']);
    expect(alerts.map((a) => a.x_name)).toContain('Low Stock: สะโพกไก่ / Chicken Thigh');
  });
});
