import 'reflect-metadata';
import { ConfigParameterService, ServerActionService, type Env, type TenantHandle } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineService } from '../src/engine/engine.service';
import { PacksService } from '../src/engine/packs.service';

/**
 * #141 (option 2): x_sale_invoice.x_number is a new unique field that the post transition fills from the no-gap
 * th_sales.invoice sequence. x_name keeps its definition (required, default 'New'), so a tenant on th_sales 1.12.0
 * with many invoices named 'New' upgrades without any data step; invoices posted before 1.13.0 keep an empty
 * x_number (NULLs never collide on the unique index).
 */
const TENANT = `saleinvnum141_${Date.now().toString(36)}`;

type Pack = Awaited<ReturnType<PacksService['load']>>;
type Node = { tag?: string; attrs?: { name?: string }; children?: Node[] };
type Step = {
  field?: { model: string; name: string };
  record?: { id: string; values: Record<string, unknown> };
  view?: { model: string; arch: Node };
};

/** th_sales 1.12.0: the current pack without what #141 added. */
function previous(pack: Pack): Pack {
  const old = structuredClone(pack) as unknown as { steps: Step[]; version: string };
  old.steps = old.steps.filter((s) => !(s.field?.model === 'x_sale_invoice' && s.field.name === 'x_number') && s.record?.id !== 'seq_sale_invoice');
  const strip = (n: Node): Node => ({ ...n, ...(n.children ? { children: n.children.filter((c) => c.attrs?.name !== 'x_number').map(strip) } : {}) });
  for (const s of old.steps) {
    if (s.record?.id === 'lifecycle_sale_invoice') delete s.record.values.engine_fields;
    if (s.record?.id === 'transition_invoice_post') s.record.values.effects = [];
    if (s.view?.model === 'x_sale_invoice') s.view.arch = strip(s.view.arch);
  }
  old.version = '1.12.0';
  return old as unknown as Pack;
}

describe('th_sales unique invoice number x_number (#141)', { timeout: 300_000 }, () => {
  let engine: EngineService;
  let handle: TenantHandle;
  let env: Env;
  let packs: PacksService;
  let companyId: number;
  let customer: number;
  let currencyId: number;
  let seller: number;
  let orderSeq = 0;
  const legacy: Record<string, number> = {};

  const apply = async (pack: Pack) => packs.apply(handle, async () => handle.env({ uid: 1 }), pack, { company: companyId });
  const order = async () => (await env.model('x_sale_order').create({
    x_name: `SO-141-${++orderSeq}`, x_partner_id: customer, x_user_id: seller, x_company_id: companyId, x_currency_id: currencyId,
  })).ids[0]!;
  const invoice = async (orderId: number, values: Record<string, unknown> = {}) => (await env.model('x_sale_invoice').create({
    x_order_id: orderId, x_partner_id: customer, x_company_id: companyId, x_currency_id: currencyId, x_date: '2026-07-10', ...values,
  })).ids[0]!;
  const run = async (key: string, ids: number[]) => new ServerActionService(env).run(key, { model: 'x_sale_invoice', ids });
  const read = async (ids: number[], fields = ['x_name', 'x_number', 'x_state']) => env.model('x_sale_invoice').browse(ids).read(fields);

  beforeAll(async () => {
    vi.stubEnv('SAMUD_DB', 'pglite');
    vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
    vi.stubEnv('SAMUD_TENANTS', TENANT);
    vi.stubEnv('SAMUD_MODULES', 'base');
    engine = new EngineService();
    packs = new PacksService();
    handle = await engine.tenant(TENANT);
    env = handle.env({ uid: 1 });
    [companyId] = (await env.model('res.company').search([], { limit: 1, order: 'id' })).ids as [number];
    for (const name of ['th_accounting', 'th_product', 'th_inventory'] as const) await apply(await packs.load(name));
    await apply(previous(await packs.load('th_sales')));
    expect(await new ConfigParameterService(env).get('pack.th_sales.version')).toBe('1.12.0');
    const [thb] = (await env.model('res.currency').search([['name', '=', 'THB']], { limit: 1 })).ids;
    if (thb) await env.model('res.company').browse([companyId]).write({ currency_id: thb });
    currencyId = (await env.model('res.company').browse([companyId]).read(['currency_id']))[0]!.currency_id as number;
    customer = (await env.model('res.partner').create({ name: 'Invoice number customer', company_id: companyId })).ids[0]!;
    const [salesUser] = (await env.model('res.groups').search([['code', '=', 'th_sales.user']], { limit: 1 })).ids;
    [seller] = (await env.model('res.users').create({
      name: 'Seller 141', login: `seller141-${Date.now()}@test`, company_id: companyId, company_ids: [companyId], group_ids: [salesUser!],
    })).ids as [number];

    // 1.12.0 data: many invoices named 'New' (the default), posted and draft, plus a repeated 'INV/<order>' name
    for (let i = 0; i < 5; i++) legacy[`draft${i}`] = await invoice(await order());
    for (let i = 0; i < 3; i++) {
      legacy[`posted${i}`] = await invoice(await order());
      await run('th_sales.invoice_post', [legacy[`posted${i}`]!]);
    }
    const shared = await order();
    legacy.cancelled = await invoice(shared, { x_name: 'INV/SO-shared' });
    await run('th_sales.invoice_cancel', [legacy.cancelled]);
    legacy.sameName = await invoice(shared, { x_name: 'INV/SO-shared' });
    const names = (await read(Object.values(legacy), ['x_name'])).map((r) => r.x_name);
    expect(names.filter((n) => n === 'New')).toHaveLength(8);
  }, 300_000);

  afterAll(async () => {
    await engine?.onApplicationShutdown();
    vi.unstubAllEnvs();
  });

  it('upgrades from 1.12.0 with duplicate invoice names, leaving x_name as it was and x_number empty', async () => {
    const before = await read(Object.values(legacy), ['x_name', 'x_state']);
    const result = await apply(await packs.load('th_sales'));
    expect(result.version).toBe('1.14.2');
    expect(result.created.fields).toBe(1);
    expect(await new ConfigParameterService(env).get('pack.th_sales.version')).toBe('1.14.2');
    const after = await read(Object.values(legacy));
    expect(after.map((r) => [r.id, r.x_name, r.x_state])).toEqual(before.map((r) => [r.id, r.x_name, r.x_state]));
    // no backfill: invoices posted before the upgrade keep an empty number, and those NULLs do not collide
    expect(after.every((r) => !r.x_number)).toBe(true);
    // the field is unique in the schema (unique index) and the x_name definition is unchanged
    const meta = handle.registry.get('x_sale_invoice');
    expect(meta.fields.get('x_number')).toMatchObject({ type: 'char', unique: true, readonly: true });
    expect(meta.fields.get('x_name')).toMatchObject({ required: true });
    // a second apply is a no-op
    const again = await apply(await packs.load('th_sales'));
    expect(again.created).toEqual({ models: 0, fields: 0, records: 0, menus: 0, views: 0 });
  });

  it('numbers invoices on post from the no-gap sequence, without gaps after a refused post', async () => {
    await run('th_sales.invoice_post', [legacy.draft0!]);
    await run('th_sales.invoice_post', [legacy.draft1!]);
    // refused: another invoice of the order is already posted; no number may be consumed
    const orderOfPosted = (await env.model('x_sale_invoice').browse([legacy.posted0!]).read(['x_order_id']))[0]!.x_order_id;
    const extra = await invoice(Array.isArray(orderOfPosted) ? orderOfPosted[0] as number : orderOfPosted as number);
    await expect(run('th_sales.invoice_post', [extra])).rejects.toThrow(/already posted/i);
    // cancelling a draft does not consume a number either
    await run('th_sales.invoice_cancel', [legacy.draft2!]);
    await run('th_sales.invoice_post', [legacy.draft3!, legacy.sameName!]);

    const rows = await read([legacy.draft0!, legacy.draft1!, legacy.draft3!, legacy.sameName!, extra, legacy.draft2!]);
    expect(rows.map((r) => r.x_number)).toEqual(['SINV/2026/0001', 'SINV/2026/0002', 'SINV/2026/0003', 'SINV/2026/0004', null, null]);
    // x_name is left as it was
    expect(rows.map((r) => r.x_name)).toEqual(['New', 'New', 'New', 'INV/SO-shared', 'New', 'New']);

    // posting again is skipped and keeps the number
    await run('th_sales.invoice_post', [legacy.draft0!]);
    expect((await read([legacy.draft0!]))[0]!.x_number).toBe('SINV/2026/0001');
    // the next year starts its own range
    const nextYear = await invoice(await order(), { x_date: '2027-01-05' });
    await run('th_sales.invoice_post', [nextYear]);
    expect((await read([nextYear]))[0]!.x_number).toBe('SINV/2027/0001');
  });

  it('refuses posting an undated invoice', async () => {
    const undated = await invoice(await order(), { x_date: false });
    await expect(run('th_sales.invoice_post', [undated])).rejects.toThrow('Set the invoice date before posting. / กรุณาระบุวันที่ใบแจ้งหนี้ก่อนผ่านรายการ');
    expect((await read([undated]))[0]).toMatchObject({ x_state: 'draft', x_number: null });
  });

  it('rolls back the number of the first invoice when a later invoice of the same post fails', async () => {
    // the transition handles records one by one: the first one draws SINV/2026/0005, then the second fails its checks
    const good = await invoice(await order());
    const bad = await invoice(await order(), { x_date: false });
    await expect(run('th_sales.invoice_post', [good, bad])).rejects.toThrow(/Set the invoice date before posting/);
    expect((await read([good, bad])).map((r) => [r.x_state, r.x_number])).toEqual([['draft', null], ['draft', null]]);
    // the drawn number was rolled back with the transaction: the next post gets it, no gap
    await run('th_sales.invoice_post', [good]);
    expect((await read([good]))[0]!.x_number).toBe('SINV/2026/0005');
  });

  it('does not copy x_number when an invoice is duplicated', async () => {
    const [copy] = (await env.model('x_sale_invoice').browse([legacy.draft0!]).copy()).ids;
    const [row] = await read([copy!]);
    expect(row).toMatchObject({ x_state: 'draft', x_number: null });
    expect((await read([legacy.draft0!]))[0]!.x_number).toBe('SINV/2026/0001');
  });

  it('keeps x_number unique and maintained by the engine only', async () => {
    const draft = legacy.draft4!;
    // users cannot set the number: it is an engine field of the invoice lifecycle
    await expect(env.model('x_sale_invoice').browse([draft]).write({ x_number: 'SINV/2026/0001' })).rejects.toThrow(`x_sale_invoice(${draft}): field 'x_number' is maintained by the engine`);
    await expect(invoice(await order(), { x_number: 'SINV/2026/9999' })).rejects.toThrow("x_sale_invoice: field 'x_number' is maintained by the engine");
    // the unique index refuses a duplicate even below the ORM
    // run in its own transaction so the failed statement is rolled back cleanly on real Postgres too
    await expect(handle.driver.transaction((tx) => tx.query({ text: `UPDATE x_sale_invoice SET x_number = 'SINV/2026/0001' WHERE id = $1`, params: [draft] })))
      .rejects.toThrow(/unique|duplicate|in use/i);
    expect((await read([draft]))[0]!.x_number).toBeNull();
    const numbers = (await env.model('x_sale_invoice').searchRead([['x_number', '!=', false]], ['x_number'])).map((r) => r.x_number);
    expect(new Set(numbers).size).toBe(numbers.length);
  });

  it('shows x_number in the sale invoice list and form views', async () => {
    const pack = (await packs.load('th_sales')) as unknown as { steps: Step[] };
    const archs = pack.steps.filter((s) => s.view?.model === 'x_sale_invoice').map((s) => JSON.stringify(s.view!.arch));
    expect(archs).toHaveLength(2);
    expect(archs.every((a) => a.includes('"x_number"') && a.includes('"x_name"'))).toBe(true);
  });
});
