import 'reflect-metadata';
import type { Env } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ArchiveFixture, bootArchiveTenant, idOf, seedTemplates, seedVariants, variantCounts } from './archive-fixture';

/**
 * #52 th_product template cascade: archiving or unarchiving a template carries its variants, a variant cannot be
 * unarchived under an archived template, and the cascade has a cap that fits the script row quota (1000 rows per run).
 * Large variant sets are seeded with one INSERT (seedVariants), the counts are the smallest that cross the cap.
 */
const TENANT = `th_archive_cascade_${process.pid}`;
const CAP = 400; // variants per save, th_product.action_template_archive_sync

let fx: ArchiveFixture;
let companyA: number;
let companyB: number;
let seq = 0;
let managerEnv: Env;
let salesUserEnv: Env;
let userAEnv: Env;

// a fresh environment per call: a shared one keeps records it read before an automation changed them
const su = () => fx.handle.env({ uid: 1, companyIds: [companyA, companyB] });
const driver = () => fx.handle.driver;

async function makeTemplate(extraVariants: number, company = companyA, name = 'Cascade') {
  seq += 1;
  const [template] = (await su().model('x_product_template').create({ x_name: `${name} #${seq}`, x_type: 'product', x_company_id: company })).ids;
  const [variant] = (await su().model('x_product').create({ x_name: `${name} #${seq} V`, x_template_id: template, x_company_id: company })).ids;
  if (extraVariants > 0) await seedVariants(driver(), variant!, extraVariants, true);
  return { template: template!, variant: variant! };
}
const setActive = (env: Env, template: number | number[], active: boolean) =>
  env.model('x_product_template').browse(template).write({ x_active: active });
const counts = (template: number) => variantCounts(su(), template);
const tooManyToArchive = (limit: number) => new RegExp(`Too many variants to archive with the template: the limit is ${limit} variants per save\\. Archive some of the variants one by one first, then save the template again\\. / มีสินค้าย่อยมากเกินไปที่จะเก็บถาวรพร้อมแม่แบบสินค้า: จำกัดไม่เกิน ${limit} รายการต่อการบันทึก กรุณาเก็บถาวรสินค้าย่อยบางส่วนทีละรายการก่อน แล้วบันทึกแม่แบบอีกครั้ง`);
const tooManyToUnarchive = (limit: number) => new RegExp(`Too many variants to unarchive with the template: the limit is ${limit} variants per save\\. Ask an administrator to move some of the variants to another product template, then try again\\. / มีสินค้าย่อยมากเกินไปที่จะเลิกเก็บถาวรพร้อมแม่แบบสินค้า: จำกัดไม่เกิน ${limit} รายการต่อการบันทึก กรุณาให้ผู้ดูแลระบบย้ายสินค้าย่อยบางส่วนไปยังแม่แบบสินค้าอื่น แล้วลองใหม่`);
/** Number of active and archived variants among the given templates, by SQL (archive flag is never NULL here). */
async function variantsOf(templates: number[]) {
  const [row] = (await driver().query<{ total: string; active: string }>({
    text: 'SELECT count(*) AS total, count(*) FILTER (WHERE x_active) AS active FROM x_product WHERE x_template_id = ANY($1::int[])',
    params: [templates],
  })) as unknown as Array<{ total: string; active: string }>;
  return { total: Number(row!.total), active: Number(row!.active) };
}
async function templatesActive(templates: number[]) {
  const [row] = (await driver().query<{ active: string }>({
    text: 'SELECT count(*) FILTER (WHERE x_active) AS active FROM x_product_template WHERE id = ANY($1::int[])',
    params: [templates],
  })) as unknown as Array<{ active: string }>;
  return Number(row!.active);
}

beforeAll(async () => {
  fx = await bootArchiveTenant(TENANT, ['th_accounting', 'th_product', 'th_inventory', 'th_sales'], ['Cascade company B']);
  [companyA, companyB] = fx.companies as [number, number];
  const manager = await fx.makeUser('manager', ['th_sales.manager']);
  const salesUser = await fx.makeUser('sales', ['th_sales.user']);
  const userA = await fx.makeUser('company-a', ['th_sales.manager'], [companyA]);
  managerEnv = fx.envOf(manager, [companyA]);
  salesUserEnv = fx.envOf(salesUser, [companyA]);
  userAEnv = fx.envOf(userA, [companyA]);
}, 600_000);

afterAll(async () => {
  await fx?.close();
});

describe('template archive cascade (#52)', { timeout: 120_000 }, () => {
  it('8a. archiving a template archives its variants, unarchiving restores all of them, also those archived one by one', async () => {
    const { template, variant } = await makeTemplate(2);
    expect(await counts(template)).toEqual({ total: 3, active: 3 });
    // one variant archived on its own first
    await su().model('x_product').browse(variant).write({ x_active: false });
    expect(await counts(template)).toEqual({ total: 3, active: 2 });

    await setActive(su(), template, false);
    expect(await counts(template)).toEqual({ total: 3, active: 0 });
    await setActive(su(), template, true);
    // the cascade makes every variant follow the template, including the one archived on its own
    expect(await counts(template)).toEqual({ total: 3, active: 3 });
  });

  it('8b. a variant cannot be unarchived while its template is archived, for an administrator and a sales manager, and can afterwards', async () => {
    const { template, variant } = await makeTemplate(0);
    await setActive(su(), template, false);
    const refused = /Cannot unarchive product .* while its template .* is archived\. Unarchive the template first\. \/ ไม่สามารถยกเลิกการเก็บถาวรสินค้า .* ได้ขณะที่แม่แบบสินค้า .* ถูกเก็บถาวรอยู่ กรุณายกเลิกการเก็บถาวรแม่แบบก่อน/;
    await expect(su().model('x_product').browse(variant).write({ x_active: true })).rejects.toThrow(refused);
    await expect(managerEnv.model('x_product').browse(variant).write({ x_active: true })).rejects.toThrow(refused);
    expect(await counts(template)).toEqual({ total: 1, active: 0 });

    await setActive(managerEnv, template, true);
    expect(await counts(template)).toEqual({ total: 1, active: 1 });
    // an individual archive and unarchive of a variant of an active template works
    await managerEnv.model('x_product').browse(variant).write({ x_active: false });
    await managerEnv.model('x_product').browse(variant).write({ x_active: true });
    expect(await counts(template)).toEqual({ total: 1, active: 1 });
  });

  it('8c. two templates saved in one write both cascade, and a template that stays as it is keeps its variants', async () => {
    const one = await makeTemplate(1);
    const two = await makeTemplate(2);
    const other = await makeTemplate(1);
    await setActive(su(), [one.template, two.template], false);
    expect(await counts(one.template)).toEqual({ total: 2, active: 0 });
    expect(await counts(two.template)).toEqual({ total: 3, active: 0 });
    expect(await counts(other.template)).toEqual({ total: 2, active: 2 });
    await setActive(su(), [one.template, two.template], true);
    expect(await counts(one.template)).toEqual({ total: 2, active: 2 });
    expect(await counts(two.template)).toEqual({ total: 3, active: 3 });
  });

  it('8d. a sales user cannot archive a template (access rights), a sales manager can and the variants follow', async () => {
    const { template } = await makeTemplate(1);
    await expect(setActive(salesUserEnv, template, false)).rejects.toThrow(/access|permission|not allowed|denied/i);
    expect(await counts(template)).toEqual({ total: 2, active: 2 });
    expect((await su().model('x_product_template').browse(template).read(['x_active']))[0]!.x_active).toBe(true);
    await setActive(managerEnv, template, false);
    expect(await counts(template)).toEqual({ total: 2, active: 0 });
    await setActive(managerEnv, template, true);
    expect(await counts(template)).toEqual({ total: 2, active: 2 });
  });

  it(`8e. ${CAP} variants cascade in both directions, ${CAP + 1} get a bilingual error that names the cap and change nothing`, async () => {
    // exactly at the cap: archive and unarchive both fit the 1000 rows of a script run
    const near = await makeTemplate(CAP - 1);
    expect(await counts(near.template)).toEqual({ total: CAP, active: CAP });
    await setActive(su(), near.template, false);
    expect(await counts(near.template)).toEqual({ total: CAP, active: 0 });
    await expect(su().model('x_product').browse(near.variant).write({ x_active: true })).rejects.toThrow(/Cannot unarchive product/);
    await setActive(su(), near.template, true);
    expect(await counts(near.template)).toEqual({ total: CAP, active: CAP });

    // one more: refused before anything is written, in both directions
    const over = await makeTemplate(CAP);
    expect((await counts(over.template)).total).toBe(CAP + 1);
    await expect(setActive(su(), over.template, false)).rejects.toThrow(tooManyToArchive(CAP));
    expect(await counts(over.template)).toEqual({ total: CAP + 1, active: CAP + 1 });
    expect((await su().model('x_product_template').browse(over.template).read(['x_active']))[0]!.x_active).toBe(true);

    // an archived template with CAP + 1 archived variants (made by SQL, the cascade refuses to) cannot be unarchived by the cascade either
    const archivedOver = await makeTemplate(0);
    await setActive(su(), archivedOver.template, false);
    await seedVariants(driver(), archivedOver.variant, CAP, false);
    expect(await counts(archivedOver.template)).toEqual({ total: CAP + 1, active: 0 });
    await expect(setActive(su(), archivedOver.template, true)).rejects.toThrow(tooManyToUnarchive(CAP));
    expect(await counts(archivedOver.template)).toEqual({ total: CAP + 1, active: 0 });
    expect((await su().withContext({ activeTest: false }).model('x_product_template').browse(archivedOver.template).read(['x_active']))[0]!.x_active).toBe(false);
  });

  it('8f. many templates in one save: the limit shrinks with the number of templates, 373 variants of 250 templates fit and 374 do not', async () => {
    // 1000 rows per run: 250 templates + 2 rows per variant + 3 spare leaves (1000 - 250 - 3) / 2 = 373 variants
    const like = await makeTemplate(0);
    const { templates, variants } = await seedTemplates(driver(), like.template, like.variant, 250, true);
    await seedVariants(driver(), variants[0]!, 124, true);
    expect(await variantsOf(templates)).toEqual({ total: 374, active: 374 });
    await expect(setActive(su(), templates, false)).rejects.toThrow(tooManyToArchive(373));
    // refused before anything is written
    expect(await variantsOf(templates)).toEqual({ total: 374, active: 374 });
    expect(await templatesActive(templates)).toBe(250);
    // one variant less: 373 fit
    await driver().query({ text: 'DELETE FROM x_product WHERE id = (SELECT max(id) FROM x_product WHERE x_template_id = $1)', params: [templates[0]] });
    expect(await variantsOf(templates)).toEqual({ total: 373, active: 373 });
    await setActive(su(), templates, false);
    expect(await variantsOf(templates)).toEqual({ total: 373, active: 0 });
    expect(await templatesActive(templates)).toBe(0);
  });

  it('8g. 100 templates unarchived (and archived) in one write change all their variants with one update of the variants each', async () => {
    const like = await makeTemplate(0);
    const { templates } = await seedTemplates(driver(), like.template, like.variant, 100, false);
    expect(await variantsOf(templates)).toEqual({ total: 100, active: 0 });
    // count the UPDATE statements that reach x_product: a cascade writes the variants once per direction
    await driver().query({ text: 'CREATE TABLE zz_product_updates (n serial)', params: [] });
    await driver().query({ text: "CREATE FUNCTION zz_count_update() RETURNS trigger AS 'BEGIN INSERT INTO zz_product_updates DEFAULT VALUES; RETURN NULL; END' LANGUAGE plpgsql", params: [] });
    await driver().query({ text: 'CREATE TRIGGER zz_count_update AFTER UPDATE ON x_product FOR EACH STATEMENT EXECUTE FUNCTION zz_count_update()', params: [] });
    const updates = async () => Number(((await driver().query<{ n: string }>({ text: 'SELECT count(*) AS n FROM zz_product_updates', params: [] })) as unknown as Array<{ n: string }>)[0]!.n);
    try {
      await setActive(su(), templates, true);
      expect(await variantsOf(templates)).toEqual({ total: 100, active: 100 });
      expect(await templatesActive(templates)).toBe(100);
      expect(await updates()).toBe(1);
      await setActive(su(), templates, false);
      expect(await variantsOf(templates)).toEqual({ total: 100, active: 0 });
      expect(await updates()).toBe(2);
    } finally {
      await driver().query({ text: 'DROP TRIGGER zz_count_update ON x_product', params: [] });
      await driver().query({ text: 'DROP FUNCTION zz_count_update()', params: [] });
      await driver().query({ text: 'DROP TABLE zz_product_updates', params: [] });
    }
  });

  it('8h. the cap counts the variants that change: 350 of 450 archive, but all 450 archived ones do not unarchive until an administrator moves some', async () => {
    const t = await makeTemplate(349); // 350 active variants
    await seedVariants(driver(), t.variant, 100, false); // and 100 archived ones: 450 in all
    expect(await counts(t.template)).toEqual({ total: 450, active: 350 });
    await setActive(su(), t.template, false); // 350 to change, within the cap
    expect(await counts(t.template)).toEqual({ total: 450, active: 0 });
    // unarchiving has to change all 450 (also the ones archived before): over the cap, and one variant alone is refused by the guard
    await expect(setActive(su(), t.template, true)).rejects.toThrow(tooManyToUnarchive(CAP));
    expect(await counts(t.template)).toEqual({ total: 450, active: 0 });
    await expect(su().model('x_product').browse(t.variant).write({ x_active: true })).rejects.toThrow(/Cannot unarchive product/);

    // workaround 1: an administrator moves 50 variants to another template, 400 are left
    const other = await makeTemplate(0);
    const moved = (await su().withContext({ activeTest: false }).model('x_product').search([['x_template_id', '=', t.template], ['id', '!=', t.variant]], { limit: 50, order: 'id' })).ids;
    expect(moved).toHaveLength(50);
    await su().model('x_product').browse([...moved]).write({ x_template_id: other.template });
    await setActive(su(), t.template, true);
    expect(await counts(t.template)).toEqual({ total: 400, active: 400 });
    // the moved ones stay archived under the other, active template
    expect((await counts(other.template))).toEqual({ total: 51, active: 1 });

    // workaround 2: an administrator switches the cascade automation off, unarchives the template, then its variants
    const big = await makeTemplate(0);
    await setActive(su(), big.template, false);
    await seedVariants(driver(), big.variant, CAP, false); // CAP + 1 archived variants, made by SQL
    await expect(setActive(su(), big.template, true)).rejects.toThrow(tooManyToUnarchive(CAP));
    const [automation] = (await su().model('ir.automation').search([['key', '=', 'th_product.template_archive_sync']])).ids;
    await su().model('ir.automation').browse(automation!).write({ active: false });
    try {
      await setActive(su(), big.template, true);
      expect(await counts(big.template)).toEqual({ total: CAP + 1, active: 0 }); // nothing cascaded
      const all = (await su().withContext({ activeTest: false }).model('x_product').search([['x_template_id', '=', big.template]], { limit: 5000 })).ids;
      await su().model('x_product').browse([...all]).write({ x_active: true }); // the template is active now: the guard lets it through
    } finally {
      await su().model('ir.automation').browse(automation!).write({ active: true });
    }
    expect(await counts(big.template)).toEqual({ total: CAP + 1, active: CAP + 1 });
  });

  it('9. the automations exist once for two companies, and a user of company A cascades only company A rows', async () => {
    for (const key of ['th_product.template_archive_sync', 'th_product.variant_unarchive_guard']) {
      expect((await su().model('ir.automation').search([['key', '=', key]])).ids).toHaveLength(1);
    }
    for (const key of ['th_product.action_template_archive_sync', 'th_product.action_variant_unarchive_guard']) {
      expect((await su().model('ir.actions.server').search([['key', '=', key]])).ids).toHaveLength(1);
    }

    const a = await makeTemplate(2, companyA, 'Company A');
    const b = await makeTemplate(2, companyB, 'Company B');
    await setActive(userAEnv, a.template, false);
    expect(await counts(a.template)).toEqual({ total: 3, active: 0 });
    expect(await counts(b.template)).toEqual({ total: 3, active: 3 });
    expect((await su().model('x_product_template').browse(b.template).read(['x_active']))[0]!.x_active).toBe(true);
    // and the other way round: unarchiving A does not touch the archived rows of B
    await setActive(su(), b.template, false);
    await setActive(userAEnv, a.template, true);
    expect(await counts(a.template)).toEqual({ total: 3, active: 3 });
    expect(await counts(b.template)).toEqual({ total: 3, active: 0 });
    // a user of company A cannot see or archive the template of company B
    await expect(setActive(userAEnv, b.template, true)).rejects.toThrow();
    expect(await counts(b.template)).toEqual({ total: 3, active: 0 });
  });

  it('11. the variants of a template shown on its form leave out archived variants', async () => {
    const { template, variant } = await makeTemplate(2);
    const idsOf = async (env: Env) => ((await env.model('x_product_template').browse(template).read(['x_variant_ids']))[0]!.x_variant_ids as unknown[]).map(idOf).sort((x, y) => x - y);
    const all = (await su().model('x_product').search([['x_template_id', '=', template]], { order: 'id' })).ids;
    expect(all).toHaveLength(3);
    expect(await idsOf(managerEnv)).toEqual(all);
    await su().model('x_product').browse(variant).write({ x_active: false });
    // a user's read of the field leaves out the archived variant (the form shows what a search would show)
    expect(await idsOf(managerEnv)).toEqual(all.filter((id) => id !== variant));
    // ... unless the reader asks for archived records; an administrator reads the raw links
    const archivedToo = ((await managerEnv.withContext({ activeTest: false }).model('x_product_template').browse(template).read(['x_variant_ids']))[0]!.x_variant_ids as unknown[]).map(idOf).sort((x, y) => x - y);
    expect(archivedToo).toEqual(all);
    expect(await idsOf(su())).toEqual(all);
    // the form view carries the field
    const [formView] = await driver().query<{ arch: unknown }>({
      text: "SELECT arch FROM nx_view WHERE model = 'x_product_template' AND type = 'form'", params: [],
    });
    expect(JSON.stringify(formView!.arch)).toContain('x_variant_ids');
  });
});
