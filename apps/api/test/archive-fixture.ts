import type { Env, TenantHandle } from '@samud/engine';
import { vi } from 'vitest';
import { EngineService } from '../src/engine/engine.service';
import { PacksService } from '../src/engine/packs.service';

/**
 * Shared set-up of the archive tests (#52): a pglite tenant with the given packs applied for every company.
 * Not a test file (vitest only collects *.test.ts).
 */
export type ArchiveFixture = {
  engine: EngineService;
  packs: PacksService;
  handle: TenantHandle;
  /** Company ids, the first one is the default company. */
  companies: number[];
  su: Env;
  /** Environment of a user limited to the given companies. */
  envOf: (uid: number, companyIds: number[]) => Env;
  /** Creates a user in the given groups (by code) and returns its id. */
  makeUser: (label: string, groupCodes: string[], companyIds?: number[]) => Promise<number>;
  close: () => Promise<void>;
};

export const idOf = (value: unknown): number => (Array.isArray(value) ? Number(value[0]) : Number(value));

export async function bootArchiveTenant(
  tenant: string,
  packNames: string[],
  extraCompanies: string[] = [],
): Promise<ArchiveFixture> {
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('SAMUD_DB', 'pglite');
  vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
  vi.stubEnv('SAMUD_TENANTS', tenant);
  vi.stubEnv('SAMUD_MODULES', 'base');
  const engine = new EngineService();
  const packs = new PacksService();
  const handle = await engine.tenant(tenant);
  const su = handle.env({ uid: 1 });
  const [first] = (await su.model('res.company').search([], { limit: 1, order: 'id' })).ids;
  const companies = [first!];
  for (const name of extraCompanies) companies.push((await su.model('res.company').create({ name })).ids[0]!);
  const [thb] = (await su.withContext({ activeTest: false }).model('res.currency').search([['name', '=', 'THB']], { limit: 1 })).ids;
  if (thb) {
    await su.model('res.currency').browse(thb).write({ active: true });
    for (const company of companies) await su.model('res.company').browse(company).write({ currency_id: thb });
  }
  const fresh = async () => handle.env({ uid: 1, companyIds: companies });
  for (const name of packNames) {
    const pack = await packs.load(name);
    for (const company of companies) await packs.apply(handle, fresh, pack, { company });
  }
  let sequence = 0;
  const makeUser = async (label: string, groupCodes: string[], companyIds: number[] = [first!]) => {
    sequence += 1;
    const groups = (await su.model('res.groups').search([['code', 'in', groupCodes]])).ids;
    if (groups.length !== groupCodes.length) throw new Error(`Missing groups ${groupCodes.join(', ')}`);
    const [id] = (await su.model('res.users').create({
      name: `${label} ${sequence}`,
      login: `${label}-${sequence}@archive.test`,
      company_id: companyIds[0],
      company_ids: companyIds,
      group_ids: [{ op: 'set', ids: groups }],
    })).ids;
    return id!;
  };
  return {
    engine, packs, handle, companies, su,
    envOf: (uid, companyIds) => handle.env({ uid, companyIds }),
    makeUser,
    close: async () => {
      await engine.onApplicationShutdown();
      vi.unstubAllEnvs();
    },
  };
}

/**
 * Inserts `n` more variants straight into x_product, copies of the variant `like` (same template, company and
 * values, names S1..Sn). Creating variants through the ORM costs tens of milliseconds each; the cascade tests need
 * hundreds, so they seed them with one statement. `active` sets the archive flag of the copies.
 */
export async function seedVariants(driver: TenantHandle['driver'], like: number, n: number, active: boolean) {
  const columns = (await driver.query<{ column_name: string }>({
    text: "SELECT column_name FROM information_schema.columns WHERE table_name = 'x_product' AND column_name <> 'id' ORDER BY ordinal_position",
    params: [],
  })) as unknown as Array<{ column_name: string }>;
  const names = columns.map((c) => c.column_name);
  const select = names.map((c) => (c === 'x_name' ? "'S' || g::text" : c === 'x_active' ? '$3::boolean' : `p.${c}`)).join(', ');
  await driver.query({
    text: `INSERT INTO x_product (${names.join(', ')}) SELECT ${select} FROM x_product p, generate_series(1, $2::int) g WHERE p.id = $1`,
    params: [like, n, active],
  });
}

/** Variants of one template, archived ones included: total and how many are active. */
export async function variantCounts(su: Env, template: number) {
  const rows = await su.withContext({ activeTest: false }).model('x_product')
    .searchRead([['x_template_id', '=', template]], ['x_active'], { limit: 5000 });
  return { total: rows.length, active: rows.filter((r) => r.x_active === true).length };
}

/**
 * Inserts `n` templates (copies of the template `likeTemplate`, names T1..Tn) with one variant each (copies of the
 * variant `likeVariant`) straight into the tables. `active` sets the archive flag of the copies. Returns the new
 * template ids and the ids of their variants, in the same order.
 */
export async function seedTemplates(driver: TenantHandle['driver'], likeTemplate: number, likeVariant: number, n: number, active: boolean) {
  const columnsOf = async (table: string) => ((await driver.query<{ column_name: string }>({
    text: 'SELECT column_name FROM information_schema.columns WHERE table_name = $1 AND column_name <> \'id\' ORDER BY ordinal_position',
    params: [table],
  })) as unknown as Array<{ column_name: string }>).map((c) => c.column_name);
  const tcols = await columnsOf('x_product_template');
  const tselect = tcols.map((c) => (c === 'x_name' ? "'T' || g::text" : c === 'x_active' ? '$3::boolean' : `p.${c}`)).join(', ');
  const templates = (await driver.query<{ id: number }>({
    text: `INSERT INTO x_product_template (${tcols.join(', ')}) SELECT ${tselect} FROM x_product_template p, generate_series(1, $2::int) g WHERE p.id = $1 RETURNING id`,
    params: [likeTemplate, n, active],
  })) as unknown as Array<{ id: number }>;
  const templateIds = templates.map((t) => Number(t.id)).sort((a, b) => a - b);
  const vcols = await columnsOf('x_product');
  const vselect = vcols.map((c) => (c === 'x_name' ? "'S' || t.id::text" : c === 'x_template_id' ? 't.id' : c === 'x_active' ? '$3::boolean' : `p.${c}`)).join(', ');
  const variants = (await driver.query<{ id: number }>({
    text: `INSERT INTO x_product (${vcols.join(', ')}) SELECT ${vselect} FROM x_product p, x_product_template t WHERE p.id = $1 AND t.id = ANY($2::int[]) RETURNING id, x_template_id`,
    params: [likeVariant, templateIds, active],
  })) as unknown as Array<{ id: number; x_template_id: number }>;
  const byTemplate = new Map(variants.map((v) => [Number(v.x_template_id), Number(v.id)]));
  return { templates: templateIds, variants: templateIds.map((t) => byTemplate.get(t)!) };
}
