import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MetadataStore, ModuleCatalog, ModuleService, PgliteTenantManager,
  type FieldDef, type ModelDef, type ModuleManifest, type TenantHandle,
} from '../src/index.js';
import { loadCustomDefs } from '../src/metadata/store.js';
import { resolveModels } from '../src/orm/registry.js';
import { companyValueTableName, planMigration, quoteIdent } from '../src/schema/sync.js';

const company: ModelDef = { name: 'res.company', origin: 'module', fields: { name: { type: 'char' } } };
const document: ModelDef = {
  name: 'demo.document', origin: 'module',
  fields: { name: { type: 'char' }, legacy_value: { type: 'integer' } },
};
const field: FieldDef = { type: 'integer', companyDependent: true, default: 12 };
const modelTable = 'demo_document';
const amountTable = companyValueTableName(modelTable, 'x_amount');

async function withTenant(run: (handle: TenantHandle, manager: PgliteTenantManager) => Promise<void>, catalog?: ModuleCatalog) {
  const rootDir = await mkdtemp(join(tmpdir(), 'samud-company-values-'));
  const manager = new PgliteTenantManager({ rootDir, models: async () => [company, document], catalog });
  try { await run(await manager.open('example'), manager); }
  finally {
    await manager.closeAll();
    await rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

function query<T = Record<string, unknown>>(h: TenantHandle, text: string, params: unknown[] = []): Promise<T[]> {
  return h.driver.query<T>({ text, params });
}

const columns = (h: TenantHandle, table: string) => query(h,
  `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = $1 ORDER BY ordinal_position`, [table]);

async function seed(h: TenantHandle) {
  const env = h.env({ uid: 1 });
  const [a, b, c] = (await env.model('res.company').create([{ name: 'A' }, { name: 'B' }, { name: 'C' }])).ids;
  const [record] = (await env.model(document.name).create({ name: 'Original', legacy_value: 41 })).ids;
  return { env, a, b, c, record };
}

describe('staged company-dependent schema', () => {
  it('keeps old records intact, stores null and zero distinctly from unset, and opens idempotently', async () => {
    await withTenant(async (h, manager) => {
      const { env, record, a, b, c } = await seed(h);
      const oldColumns = await columns(h, modelTable);
      expect(await columns(h, amountTable)).toEqual([]);
      await MetadataStore.for(h).addField(document.name, 'x_amount', field);
      expect(await columns(h, modelTable)).toEqual(oldColumns);
      expect(await columns(h, amountTable)).toEqual([
        { column_name: 'record_id', data_type: 'integer', is_nullable: 'NO', column_default: null },
        { column_name: 'company_id', data_type: 'integer', is_nullable: 'NO', column_default: null },
        { column_name: 'value', data_type: 'integer', is_nullable: 'YES', column_default: null },
      ]);
      expect(await MetadataStore.for(h).list()).toEqual([expect.objectContaining({ fields: {} })]);
      expect((await loadCustomDefs(h.driver))[0].fields.x_amount).toMatchObject(field);
      expect(h.registry.get(document.name).fields.has('x_amount')).toBe(false);
      const records = env.model(document.name).browse(record);
      await expect(records.read(['x_amount'])).rejects.toThrow(/field/i);
      await expect(records.write({ x_amount: 4 })).rejects.toThrow(/field/i);
      await expect(env.model(document.name).search([['x_amount', '=', 4]])).rejects.toThrow(/field/i);
      const side = quoteIdent(amountTable);
      await query(h, `INSERT INTO ${side}(record_id, company_id, value) VALUES ($1,$2,NULL),($1,$3,0)`, [record, a, b]);
      await expect(query(h, `INSERT INTO ${side}(record_id, company_id, value) VALUES ($1,$2,7)`, [record, a])).rejects.toMatchObject({ code: '23505' });
      await expect(query(h, `INSERT INTO ${side}(record_id, company_id, value) VALUES ($1,999,7)`, [record])).rejects.toMatchObject({ code: '23503' });
      await expect(query(h, `INSERT INTO ${side}(record_id, company_id, value) VALUES (999,$1,7)`, [c])).rejects.toMatchObject({ code: '23503' });
      await expect(query(h, `INSERT INTO ${side}(record_id, company_id, value) VALUES ($1,$2,'bad')`, [record, c])).rejects.toMatchObject({ code: '22P02' });
      for (let round = 0; round < 2; round++) {
        await manager.closeAll();
        const reopened = await manager.open('example');
        expect((await planMigration(reopened.registry, reopened.driver)).ops).toEqual([]);
        expect(reopened.registry.get(document.name).companyDependentFields?.get('x_amount')).toMatchObject(field);
        expect(await query(reopened, `SELECT company_id, value FROM ${side} ORDER BY company_id`)).toEqual([
          { company_id: a, value: null }, { company_id: b, value: 0 },
        ]);
        expect(await reopened.env({ uid: 1 }).model(document.name).browse(record).read(['name', 'legacy_value']))
          .toEqual([{ id: record, name: 'Original', legacy_value: 41 }]);
      }
    });
  }, 90_000);

  it('rejects unsupported fields and dependencies and rolls back invalid custom metadata', async () => {
    const opts: Partial<FieldDef>[] = [
      { type: 'many2many', comodel: company.name }, { type: 'char', translate: true }, { unique: true },
      { required: true }, { defaultExpr: '2' }, { default: () => 2 }, { default: 2 ** 31 },
      { computeExpr: '2', store: true }, { type: 'date', default: '2026-02-30' },
      { type: 'many2one', comodel: company.name, ondelete: 'cascade' },
    ];
    for (const opt of opts) {
      expect(() => resolveModels([company, { ...document, fields: { x_amount: { ...field, ...opt } } }]))
        .toThrow(/company-dependent/i);
    }
    expect(() => resolveModels([{ ...document, fields: { x_amount: field } }])).toThrow(/require res.company/);
    expect(() => resolveModels([company, { ...document, recName: 'x_amount', fields: { x_amount: field } }])).toThrow(/naming/);
    expect(() => resolveModels([company, { ...document, fields: {
      x_amount: field, total: { type: 'integer', computeExpr: 'record.x_amount + 1', store: true },
    } }])).toThrow(/dependency on company-dependent/);
    await withTenant(async (h) => {
      const meta = MetadataStore.for(h);
      const model = 'x_company_broken';
      await expect(meta.createModel({
        name: model, fields: { x_amount: field },
        expressions: { constraints: [{ name: 'amount_ok', expression: 'record.x_amount >= 0', fields: ['x_amount'] }] },
      })).rejects.toThrow(/constraint.*company-dependent/i);
      expect(h.registry.models.has(model)).toBe(false);
      expect(await loadCustomDefs(h.driver)).toEqual([]);
      expect(await columns(h, model)).toEqual([]);
      expect(await columns(h, companyValueTableName(model, 'x_amount'))).toEqual([]);
    });
  }, 60_000);

  it('rejects column conversion in both directions and preserves preexisting data and drift', async () => {
    await withTenant(async (h) => {
      const { record } = await seed(h);
      const change = resolveModels([company, { ...document, fields: { ...document.fields, legacy_value: field } }]);
      await expect(planMigration(change, h.driver)).rejects.toThrow(/existing column.*explicit migration/);
      expect(await query(h, 'SELECT legacy_value FROM demo_document WHERE id=$1', [record])).toEqual([{ legacy_value: 41 }]);
      const meta = MetadataStore.for(h);
      await meta.addField(document.name, 'x_amount', field);
      const ordinary = resolveModels([company, { ...document, fields: { ...document.fields, x_amount: { type: 'integer' } } }]);
      await expect(planMigration(ordinary, h.driver)).rejects.toThrow(/ordinary column.*explicit migration/);
      const changedType = resolveModels([company, { ...document, fields: { ...document.fields, x_amount: { type: 'text', companyDependent: true } } }]);
      await expect(planMigration(changedType, h.driver)).rejects.toThrow(/incompatible storage/);

      const collision = companyValueTableName(modelTable, 'x_other');
      await query(h, `CREATE TABLE ${quoteIdent(collision)} (marker TEXT)`);
      await query(h, `INSERT INTO ${quoteIdent(collision)} VALUES ('keep')`);
      await expect(meta.addField(document.name, 'x_other', field)).rejects.toThrow(/incompatible storage/);
      expect((await loadCustomDefs(h.driver))[0].fields.x_other).toBeUndefined();
      expect(await query(h, `SELECT marker FROM ${quoteIdent(collision)}`)).toEqual([{ marker: 'keep' }]);
    });
  }, 60_000);

  it('installs and uninstalls module fields, and preserves explicit null on many2one target deletion', async () => {
    const relation: FieldDef = { type: 'many2one', companyDependent: true, comodel: document.name, ondelete: 'set null', checkCompany: true };
    const extension: ModuleManifest = {
      name: 'company_values_demo', version: '1.0.0', depends: [],
      models: [{ name: document.name, origin: 'module', extends: [document.name], fields: { company_ref: relation } }],
    };
    const table = companyValueTableName(modelTable, 'company_ref');
    await withTenant(async (h) => {
      const { env, record, a, b } = await seed(h);
      const modules = ModuleService.for(h);
      expect(await columns(h, table)).toEqual([]);
      await modules.install([extension.name]);
      expect(h.registry.get(document.name).companyDependentFields?.get('company_ref')).toMatchObject(relation);
      const target = (await env.model(document.name).create({ name: 'Related' })).ids[0];
      const side = quoteIdent(table);
      await query(h, `INSERT INTO ${side} VALUES ($1,$2,$3),($1,$4,$3)`, [record, a, target, b]);
      await expect(query(h, `UPDATE ${side} SET value=999`)).rejects.toMatchObject({ code: '23503' });
      await env.model(document.name).browse(target).unlink();
      expect(await query(h, `SELECT value FROM ${side}`)).toEqual([{ value: null }, { value: null }]);
      await env.model(company.name).browse(b).unlink();
      expect(await query(h, `SELECT company_id FROM ${side}`)).toEqual([{ company_id: a }]);
      await expect(modules.uninstall([extension.name], { allowDestructive: false })).rejects.toThrow(/allowDestructive/);
      expect(await query(h, `SELECT value FROM ${side}`)).toEqual([{ value: null }]);
      await modules.uninstall([extension.name], { allowDestructive: true });
      expect(await columns(h, table)).toEqual([]);
      expect(await query(h, 'SELECT legacy_value FROM demo_document WHERE id=$1', [record])).toEqual([{ legacy_value: 41 }]);
    }, new ModuleCatalog([extension]));
  }, 60_000);

  it('rolls back the side table and module state when an install fails after DDL', async () => {
    const extension: ModuleManifest = {
      name: 'company_values_broken', version: '1.0.0', depends: [],
      models: [{ name: document.name, origin: 'module', extends: [document.name], fields: { company_amount: field } }],
      hooks: { preInit: () => { throw new Error('synthetic install failure'); } },
    };
    await withTenant(async (h) => {
      const { record } = await seed(h);
      await expect(ModuleService.for(h).install([extension.name])).rejects.toThrow('synthetic install failure');
      expect(h.registry.get(document.name).companyDependentFields).toBeUndefined();
      expect(await columns(h, companyValueTableName(modelTable, 'company_amount'))).toEqual([]);
      expect(await query(h, 'SELECT state FROM nx_module WHERE name=$1', [extension.name])).toEqual([]);
      expect(await query(h, 'SELECT legacy_value FROM demo_document WHERE id=$1', [record])).toEqual([{ legacy_value: 41 }]);
    }, new ModuleCatalog([extension]));
  }, 60_000);

  it('gates dropping custom field and model storage and cleans up only their own tables', async () => {
    await withTenant(async (h) => {
      const meta = MetadataStore.for(h);
      await meta.addField(document.name, 'x_amount', field);
      await meta.addField(document.name, 'x_other', { type: 'boolean', companyDependent: true, default: false });
      await expect(meta.addField(document.name, 'x_other', { type: 'boolean' })).rejects.toThrow(/already exists/);
      await expect(meta.removeField(document.name, 'x_amount', { allowDestructive: false })).rejects.toThrow(/allowDestructive/);
      expect(await columns(h, amountTable)).toHaveLength(3);
      await meta.removeField(document.name, 'x_amount', { allowDestructive: true });
      expect(await columns(h, amountTable)).toEqual([]);
      expect(await columns(h, companyValueTableName(modelTable, 'x_other'))).toHaveLength(3);
      const model = 'x_company_owned';
      await meta.createModel({ name: model, fields: { x_amount: field } });
      await expect(meta.removeModel(model, { allowDestructive: false })).rejects.toThrow(/allowDestructive/);
      await meta.removeModel(model, { allowDestructive: true });
      expect(await columns(h, model)).toEqual([]);
      expect(await columns(h, companyValueTableName(model, 'x_amount'))).toEqual([]);
    });
  }, 60_000);
});
