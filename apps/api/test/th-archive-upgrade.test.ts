import 'reflect-metadata';
import { ConfigParameterService, MetadataStore } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ArchiveFixture, bootArchiveTenant, idOf } from './archive-fixture';

/**
 * #52 upgrade: a tenant that runs the packs from before the archive flag (th_product 1.0.0, th_sales 1.8.3,
 * th_purchasing 1.3.0) is upgraded to the current packs. Rows whose flag is NULL become active, rows a user archived
 * stay archived (also on a second apply), and an existing order line is untouched.
 *
 * The "previous" packs are the current ones minus what the archive work added: the activeField steps and the two
 * th_product automations with their scripts, with the old versions. The line, delivery and invoice scripts of th_sales
 * and th_purchasing are kept as they are now (they only gained archived-safe lookups, which behave the same on rows
 * that have no archive flag yet).
 */
const TENANT = `th_archive_upgrade_${process.pid}`;

type Pack = Awaited<ReturnType<ArchiveFixture['packs']['load']>>;
type Step = { activeField?: unknown; record?: { id?: string } };

const ADDED_RECORDS = new Set([
  'action_template_archive_sync', 'automation_template_archive_sync',
  'action_variant_unarchive_guard', 'automation_variant_unarchive_guard',
]);

function previous(pack: Pack, version: string, requires: Record<string, string> = {}): Pack {
  const old = structuredClone(pack) as Pack & { requires?: { packs?: { name: string; minVersion: string }[] } };
  const steps = (old as unknown as { steps: Step[] }).steps;
  (old as unknown as { steps: Step[] }).steps = steps.filter((s) => !s.activeField && !(s.record?.id && ADDED_RECORDS.has(s.record.id)));
  for (const dep of old.requires?.packs ?? []) if (requires[dep.name]) dep.minVersion = requires[dep.name]!;
  old.version = version;
  return old;
}

let fx: ArchiveFixture;
let cid: number;
const su = () => fx.handle.env({ uid: 1 });
const fresh = async () => fx.handle.env({ uid: 1, companyIds: [cid] });
const rawActive = async (table: string, id: number) =>
  (await fx.handle.driver.query<{ x_active: boolean | null }>({ text: `SELECT x_active FROM ${table} WHERE id = $1`, params: [id] }))[0]!.x_active;
const apply = async (pack: Pack) => fx.packs.apply(fx.handle, fresh, pack, { company: cid });
/** Installed version of each pack, as recorded by the packs service. */
const installed = async () => {
  const config = new ConfigParameterService(su());
  return { th_product: await config.get('pack.th_product.version'), th_sales: await config.get('pack.th_sales.version'), th_purchasing: await config.get('pack.th_purchasing.version') };
};
const revisions = async () => (await MetadataStore.for(fx.handle).listRevisions()).revisions.map((r) => r.id);

describe('upgrade from the packs before the archive flag (#52)', { timeout: 300_000 }, () => {
  const ids: Record<string, number> = {};
  let before: Record<string, unknown>;
  const LINE_FIELDS = ['x_name', 'x_product_id', 'x_uom_id', 'x_tax_id', 'x_tax_rate', 'x_qty', 'x_price_unit', 'x_discount', 'x_price_subtotal', 'x_price_tax', 'x_price_total', 'x_synced', 'x_price_manual', 'x_discount_manual', 'x_product_tax_auto'];
  const readLine = async () => (await su().model('x_sale_order_line').browse(ids.line!).read(LINE_FIELDS))[0]!;

  beforeAll(async () => {
    fx = await bootArchiveTenant(TENANT, ['th_accounting']);
    cid = fx.companies[0]!;
    const product = await fx.packs.load('th_product');
    const sales = await fx.packs.load('th_sales');
    const purchasing = await fx.packs.load('th_purchasing');
    await apply(previous(product, '1.0.0'));
    await apply(await fx.packs.load('th_inventory'));
    await apply(previous(sales, '1.8.3', { th_product: '1.0.0' }));
    await apply(previous(purchasing, '1.3.0', { th_product: '1.0.0' }));
    expect(await installed()).toEqual({ th_product: '1.0.0', th_sales: '1.8.3', th_purchasing: '1.3.0' });
    // no archive flag yet on any of the models
    const flagged = await fx.handle.driver.query<{ name: string }>({ text: "SELECT name FROM nx_model WHERE name IN ('x_uom','x_tax','x_product','x_product_template','x_pricelist') AND active_field IS NOT NULL", params: [] });
    expect(flagged).toHaveLength(0);

    const base = su();
    const [unit] = (await base.model('x_uom').search([['x_company_id', '=', cid], ['x_name', '=', 'Units']])).ids;
    ids.unit = unit!;
    // a seeded (noupdate) unit that a user archived before the upgrade
    const [box] = (await base.model('x_uom').search([['x_company_id', '=', cid], ['x_name', '=', 'Box (10)']])).ids;
    ids.userArchivedUnit = box!;
    await base.model('x_uom').browse(box!).write({ x_active: false });
    [ids.tax] = (await base.model('x_tax').create({ x_name: 'Old pack VAT', x_type_tax_use: 'sale', x_amount: 7, x_company_id: cid })).ids as [number];
    [ids.template] = (await base.model('x_product_template').create({ x_name: 'Old pack template', x_type: 'service', x_company_id: cid })).ids as [number];
    [ids.product] = (await base.model('x_product').create({ x_name: 'Old pack product', x_template_id: ids.template, x_list_price: 100, x_uom_id: unit, x_tax_id: ids.tax, x_company_id: cid })).ids as [number];
    [ids.userArchivedProduct] = (await base.model('x_product').create({ x_name: 'Old pack archived product', x_list_price: 5, x_uom_id: unit, x_company_id: cid, x_active: false })).ids as [number];
    [ids.pricelist] = (await base.model('x_pricelist').create({ x_name: 'Old pack list', x_discount_percent: 10, x_company_id: cid })).ids as [number];
    const [partner] = (await base.model('res.partner').create({ name: 'Old pack buyer' })).ids;
    const seller = await fx.makeUser('seller', ['th_sales.user']);
    [ids.order] = (await base.model('x_sale_order').create({
      x_partner_id: partner, x_user_id: seller, x_company_id: cid, x_pricelist_id: ids.pricelist,
      x_line_ids: [{ op: 'create', values: { x_name: '', x_product_id: ids.product, x_qty: 2, x_uom_id: unit, x_company_id: cid } }],
    })).ids as [number];
    [ids.line] = (await base.model('x_sale_order_line').search([['x_order_id', '=', ids.order]])).ids as [number];
    // rows saved before the flag had a default hold NULL
    for (const [table, key] of [['x_uom', 'unit'], ['x_tax', 'tax'], ['x_product_template', 'template'], ['x_product', 'product'], ['x_pricelist', 'pricelist']] as const) {
      await fx.handle.driver.query({ text: `UPDATE ${table} SET x_active = NULL WHERE id = $1`, params: [ids[key]] });
    }
    before = await readLine();
    expect(before).toMatchObject({ x_price_unit: 100, x_discount: 10, x_tax_rate: 7, x_qty: 2, x_synced: true });
    expect(await rawActive('x_uom', ids.unit!)).toBeNull();
    expect(await rawActive('x_uom', ids.userArchivedUnit!)).toBe(false);
  }, 600_000);

  afterAll(async () => {
    await fx?.close();
  });

  const expectState = async () => {
    // NULL became active, what a user archived stays archived
    for (const [table, key] of [['x_uom', 'unit'], ['x_tax', 'tax'], ['x_product_template', 'template'], ['x_product', 'product'], ['x_pricelist', 'pricelist']] as const) {
      expect(await rawActive(table, ids[key]!), `${table} ${key}`).toBe(true);
    }
    expect(await rawActive('x_uom', ids.userArchivedUnit!)).toBe(false);
    expect(await rawActive('x_product', ids.userArchivedProduct!)).toBe(false);
    // search shows the active rows and hides the archived ones
    const units = (await su().model('x_uom').search([['id', 'in', [ids.unit!, ids.userArchivedUnit!]]])).ids;
    expect(units).toEqual([ids.unit]);
    expect([...(await su().withContext({ activeTest: false }).model('x_uom').search([['id', 'in', [ids.unit!, ids.userArchivedUnit!]]])).ids].sort()).toEqual([ids.unit!, ids.userArchivedUnit!].sort());
    expect((await su().model('x_product').search([['id', 'in', [ids.product!, ids.userArchivedProduct!]]])).ids).toEqual([ids.product]);
    // the order line is exactly as before
    const line = await readLine();
    expect(line).toEqual(before);
    expect(idOf(line.x_uom_id)).toBe(ids.unit);
  };

  it('10. the current packs backfill NULL flags to active, keep archived rows archived and leave an order line identical', async () => {
    const product = await fx.packs.load('th_product');
    const sales = await fx.packs.load('th_sales');
    const purchasing = await fx.packs.load('th_purchasing');
    const upgraded = [await apply(product), await apply(sales), await apply(purchasing)];
    expect(upgraded.map((r) => [r.pack, r.version])).toEqual([['th_product', '1.1.0'], ['th_sales', '1.14.1'], ['th_purchasing', '1.6.1']]);
    expect(await installed()).toEqual({ th_product: '1.1.0', th_sales: '1.14.1', th_purchasing: '1.6.1' });
    await expectState();

    // a user archives the unit that the line uses, and it keeps working for the line
    await su().model('x_uom').browse(ids.unit!).write({ x_active: false });
    await su().model('x_sale_order_line').browse(ids.line!).write({ x_qty: 3 });
    expect(await readLine()).toMatchObject({ x_qty: 3, x_price_unit: 100, x_discount: 10, x_tax_rate: 7, x_price_subtotal: 270 });
    await su().model('x_uom').browse(ids.unit!).write({ x_active: true });
    await su().model('x_sale_order_line').browse(ids.line!).write({ x_qty: 2 });
    expect(await readLine()).toEqual(before);

    // a second apply of the same packs changes nothing, and a unit archived in between stays archived
    await su().model('x_uom').browse(ids.userArchivedUnit!).write({ x_active: false });
    const revisionsBefore = await revisions();
    const again = [await apply(product), await apply(sales), await apply(purchasing)];
    const none = { models: 0, fields: 0, records: 0, menus: 0, views: 0 };
    expect(again.map((r) => [r.pack, r.version, r.created])).toEqual([['th_product', '1.1.0', none], ['th_sales', '1.14.1', none], ['th_purchasing', '1.6.1', none]]);
    expect(await revisions()).toEqual(revisionsBefore); // a second apply writes no metadata revision
    expect(await installed()).toEqual({ th_product: '1.1.0', th_sales: '1.14.1', th_purchasing: '1.6.1' });
    await expectState();
    await su().model('x_product_template').browse(ids.template!).write({ x_active: false });
    await apply(product);
    expect(await rawActive('x_product_template', ids.template!)).toBe(false);
    expect(await rawActive('x_product', ids.product!)).toBe(false);
  });
});
