import 'reflect-metadata';
import { ButtonService, ConfigParameterService, type Env, type TenantHandle } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineService } from '../src/engine/engine.service';
import { PacksService } from '../src/engine/packs.service';

/**
 * #141 (L3): per-type transfer numbers. `x_stock_picking.x_number` is written by the validate and
 * validate_adjustment transitions from a no_gap sequence chosen by `x_picking_type`, per company.
 * The tenant first runs th_inventory 2.3.0 (the current pack minus the #141 additions), so the test
 * also covers the upgrade with existing pickings.
 */
type Pack = Awaited<ReturnType<PacksService['load']>>;
type Step = { field?: { model?: string; name?: string }; record?: { id?: string } };
type Node = { type?: string; field?: string; tag?: string; attrs?: { name?: string } };

const NEW_SEQUENCES = new Set(['seq_picking_in', 'seq_picking_out', 'seq_picking_int', 'seq_picking_adj']);

/** th_inventory 2.3.0: the current pack without x_number, its sequences, effects, engine field and view nodes. */
function previousInventory(pack: Pack): Pack {
  const old = structuredClone(pack) as unknown as { version: string; steps: Step[] };
  old.version = '2.3.0';
  old.steps = old.steps.filter((s) => !(s.field?.name === 'x_number' && s.field?.model === 'x_stock_picking')
    && !(s.record?.id && NEW_SEQUENCES.has(s.record.id)));
  const strip = (node: unknown): unknown => {
    if (Array.isArray(node)) {
      return node
        .filter((n: Node | null) => !(n && typeof n === 'object' && (
          (n.type === 'sequence' && n.field === 'x_number')
          || (n.tag === 'field' && n.attrs?.name === 'x_number'))))
        .map(strip);
    }
    if (node && typeof node === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node)) {
        if (k === 'engine_fields' && Array.isArray(v) && v.includes('x_number')) continue;
        out[k] = strip(v);
      }
      return out;
    }
    return node;
  };
  old.steps = strip(old.steps) as Step[];
  return old as unknown as Pack;
}

describe('th_inventory #141 per-type transfer numbers', { timeout: 300_000 }, () => {
  const TENANT = `inv_numbers_${Date.now().toString(36)}`;
  let engine: EngineService;
  let packs: PacksService;
  let handle: TenantHandle;
  let su: Env;
  const company: Record<'A' | 'B', number> = { A: 0, B: 0 };
  const env: Partial<Record<'A' | 'B', Env>> = {};
  const loc: Record<string, number> = {};
  const product: Partial<Record<'A' | 'B', number>> = {};
  let legacyDone = 0;
  let legacyDraft = 0;

  const year = new Date().getFullYear();
  const number = async (id: number) =>
    (await su.model('x_stock_picking').browse(id).read(['x_number']))[0]!.x_number;

  async function picking(c: 'A' | 'B', type: string, qty = 1): Promise<number> {
    const e = env[c]!;
    const src = type === 'incoming' || type === 'return_in' ? loc[`${c}:supplier`]
      : type === 'adjustment' ? loc[`${c}:inventory`]
        : loc[`${c}:internal`];
    const dest = type === 'outgoing' || type === 'return_out' ? loc[`${c}:customer`]
      : type === 'internal' ? loc[`${c}:internal2`]
        : loc[`${c}:internal`];
    const [id] = (await e.model('x_stock_picking').create({
      x_picking_type: type,
      x_location_id: src,
      x_location_dest_id: dest,
      x_company_id: company[c],
      ...(type === 'adjustment' ? { x_reason: 'Count gain' } : {}),
    })).ids;
    await e.model('x_stock_move').create({
      x_picking_id: id,
      x_name: `${type} move`,
      x_product_id: product[c],
      x_qty: qty,
      x_price_unit: 10,
      x_location_id: src,
      x_location_dest_id: dest,
      x_company_id: company[c],
    });
    return id!;
  }

  const validate = async (c: 'A' | 'B', id: number, type: string) =>
    new ButtonService(env[c]!).execute('x_stock_picking', [id], {
      action: type === 'adjustment' ? 'th_inventory.picking_validate_adjustment' : 'th_inventory.picking_validate',
    });

  beforeAll(async () => {
    vi.stubEnv('SAMUD_DB', 'pglite');
    vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
    vi.stubEnv('SAMUD_TENANTS', TENANT);
    vi.stubEnv('SAMUD_MODULES', 'base');

    engine = new EngineService();
    packs = new PacksService();
    handle = await engine.tenant(TENANT);
    su = handle.env({ uid: 1 });

    [company.A] = (await su.model('res.company').search([], { limit: 1, order: 'id' })).ids as [number];
    const [thbId] = (await su.model('res.currency').search([['name', '=', 'THB']], { limit: 1 })).ids;
    if (thbId) await su.model('res.company').browse(company.A).write({ currency_id: thbId });
    [company.B] = (await su.model('res.company').create({ name: 'Numbering Branch B', ...(thbId ? { currency_id: thbId } : {}) })).ids as [number];

    const freshEnv = async () => handle.env({ uid: 1 });
    const oldInventory = previousInventory(await packs.load('th_inventory'));
    for (const c of ['A', 'B'] as const) {
      await packs.apply(handle, freshEnv, await packs.load('th_accounting'), { company: company[c] });
      await packs.apply(handle, freshEnv, await packs.load('th_product'), { company: company[c] });
      await packs.apply(handle, freshEnv, oldInventory, { company: company[c] });
    }
    expect(await new ConfigParameterService(su).get('pack.th_inventory.version')).toBe('2.3.0');

    for (const c of ['A', 'B'] as const) {
      env[c] = handle.env({ uid: 1, companyIds: [company[c]] });
      const locs = await su.model('x_stock_location').searchRead([['x_company_id', '=', company[c]]], ['id', 'x_usage']);
      for (const usage of ['internal', 'supplier', 'customer', 'inventory']) {
        loc[`${c}:${usage}`] = locs.find((l) => l.x_usage === usage)!.id as number;
      }
      [loc[`${c}:internal2`]] = (await su.model('x_stock_location').create({
        x_name: `Shelf ${c}`, x_code: `SHELF-${c}`, x_usage: 'internal', x_company_id: company[c], x_active: true,
      })).ids as [number];
      const [uom] = (await su.model('x_uom').search([['x_company_id', '=', company[c]]], { limit: 1 })).ids;
      const [tmpl] = (await su.model('x_product_template').create({ x_name: `Bolt ${c}`, x_uom_id: uom, x_tracking: 'none', x_company_id: company[c] })).ids;
      [product[c]] = (await su.model('x_product').create({ x_name: `Bolt ${c}`, x_sku: `BOLT-${c}`, x_template_id: tmpl, x_uom_id: uom, x_company_id: company[c] })).ids as [number];
    }

    // Pickings that exist before the upgrade: one done, one still draft.
    legacyDone = await picking('A', 'incoming', 100);
    await validate('A', legacyDone, 'incoming');
    legacyDraft = await picking('A', 'incoming', 5);

    await packs.apply(handle, freshEnv, await packs.load('th_inventory'), { company: company.A });
    await packs.apply(handle, freshEnv, await packs.load('th_inventory'), { company: company.B });
  }, 300_000);

  afterAll(async () => {
    await engine?.onApplicationShutdown();
    vi.unstubAllEnvs();
  });

  it('upgrades from 2.3.0 with existing pickings and creates the per-type sequences per company', async () => {
    expect(await new ConfigParameterService(su).get('pack.th_inventory.version')).toBe('2.4.0');
    // no backfill: the picking validated before the upgrade keeps an empty number
    expect(await number(legacyDone)).toBeFalsy();
    const seqs = await su.model('ir.sequence').searchRead(
      [['code', 'in', ['th_inventory.picking_in', 'th_inventory.picking_out', 'th_inventory.picking_int', 'th_inventory.picking_adj']]],
      ['code', 'company_id', 'implementation'],
    );
    expect(seqs).toHaveLength(12);
    expect(seqs.every((s) => s.implementation === 'no_gap')).toBe(true);
    // one company-specific row per company and code, plus one shared (company-less) fallback row per code
    const owner = (s: (typeof seqs)[number]) => (Array.isArray(s.company_id) ? s.company_id[0] : s.company_id) || null;
    expect(seqs.filter((s) => owner(s) === null)).toHaveLength(4);
    expect(seqs.filter((s) => owner(s) === company.A)).toHaveLength(4);
    expect(seqs.filter((s) => owner(s) === company.B)).toHaveLength(4);
    // a draft picking created before the upgrade is numbered when it is validated
    await validate('A', legacyDraft, 'incoming');
    expect(await number(legacyDraft)).toBe(`IN/${year}/0001`);
  });

  it('gives each type its own series per company, and both companies start at 0001', async () => {
    const outA = await picking('A', 'outgoing');
    await validate('A', outA, 'outgoing');
    const intA = await picking('A', 'internal');
    await validate('A', intA, 'internal');
    const adjA = await picking('A', 'adjustment');
    await validate('A', adjA, 'adjustment');
    const in2A = await picking('A', 'incoming');
    await validate('A', in2A, 'incoming');
    expect([await number(outA), await number(intA), await number(adjA), await number(in2A)]).toEqual([
      `OUT/${year}/0001`, `INT/${year}/0001`, `ADJ/${year}/0001`, `IN/${year}/0002`,
    ]);

    const inB = await picking('B', 'incoming', 10);
    await validate('B', inB, 'incoming');
    const outB = await picking('B', 'outgoing');
    await validate('B', outB, 'outgoing');
    expect([await number(inB), await number(outB)]).toEqual([`IN/${year}/0001`, `OUT/${year}/0001`]);
    const sameNumber = await su.model('x_stock_picking').search([['x_number', '=', `IN/${year}/0001`]]);
    expect([...sameNumber.ids].sort((a, b) => a - b)).toEqual([legacyDraft, inB].sort((a, b) => a - b));
  });

  it('numbers returns in the IN/OUT series of their direction', async () => {
    const retIn = await picking('A', 'return_in');
    await validate('A', retIn, 'return_in');
    const retOut = await picking('A', 'return_out');
    await validate('A', retOut, 'return_out');
    expect([await number(retIn), await number(retOut)]).toEqual([`IN/${year}/0003`, `OUT/${year}/0002`]);
  });

  it('keeps the number on a second validate, and only the transition writes it', async () => {
    const id = await picking('A', 'incoming');
    await validate('A', id, 'incoming');
    const first = await number(id);
    expect(first).toBe(`IN/${year}/0004`);
    await expect(validate('A', id, 'incoming')).rejects.toThrow();
    expect(await number(id)).toBe(first);

    const draft = await picking('A', 'incoming');
    // a separate env, so the refused write leaves no cached value behind for the validate below
    const writer = handle.env({ uid: 1, companyIds: [company.A] });
    await expect(writer.model('x_stock_picking').browse(draft).write({ x_number: 'FAKE/1' })).rejects.toThrow(/x_number/);
    expect(await number(draft)).toBeFalsy();
    await validate('A', draft, 'incoming');
    expect(await number(draft)).toBe(`IN/${year}/0005`);
  });

  it('falls back to the shared series for a company without its own sequences', async () => {
    const [companyC] = (await su.model('res.company').create({ name: 'Numbering Branch C (added later)' })).ids as [number];
    const [uom] = (await su.model('x_uom').search([], { limit: 1 })).ids;
    const [src] = (await su.model('x_stock_location').create({ x_name: 'Vendors C', x_usage: 'supplier', x_company_id: companyC, x_active: true })).ids;
    const [dest] = (await su.model('x_stock_location').create({ x_name: 'Stock C', x_usage: 'internal', x_company_id: companyC, x_active: true })).ids;
    const [tmpl] = (await su.model('x_product_template').create({ x_name: 'Bolt C', x_uom_id: uom, x_tracking: 'none', x_company_id: companyC })).ids;
    const [prod] = (await su.model('x_product').create({ x_name: 'Bolt C', x_sku: 'BOLT-C', x_template_id: tmpl, x_uom_id: uom, x_company_id: companyC })).ids;
    const envC = handle.env({ uid: 1, companyIds: [companyC] });
    const own = await su.model('ir.sequence').search([['code', '=', 'th_inventory.picking_in'], ['company_id', '=', companyC]]);
    expect(own.ids).toEqual([]);

    const [id] = (await envC.model('x_stock_picking').create({
      x_picking_type: 'incoming', x_location_id: src, x_location_dest_id: dest, x_company_id: companyC,
    })).ids;
    await envC.model('x_stock_move').create({
      x_picking_id: id, x_name: 'C receipt', x_product_id: prod, x_qty: 1, x_price_unit: 10,
      x_location_id: src, x_location_dest_id: dest, x_company_id: companyC,
    });
    await new ButtonService(envC).execute('x_stock_picking', [id!], { action: 'th_inventory.picking_validate' });
    expect(await number(id!)).toBe(`IN/${year}/0001`);
    // a picking without a company draws from the env company's series
    const [noCompany] = (await envC.model('x_stock_picking').create({
      x_picking_type: 'incoming', x_location_id: src, x_location_dest_id: dest, x_company_id: false,
    })).ids;
    await envC.model('x_stock_move').create({
      x_picking_id: noCompany, x_name: 'C receipt without company', x_product_id: prod, x_qty: 1, x_price_unit: 10,
      x_location_id: src, x_location_dest_id: dest, x_company_id: companyC,
    });
    await new ButtonService(envC).execute('x_stock_picking', [noCompany!], { action: 'th_inventory.picking_validate' });
    expect(await number(noCompany!)).toBe(`IN/${year}/0002`);

    const [shared] = await handle.env({ uid: 1 }).model('ir.sequence').searchRead(
      [['code', '=', 'th_inventory.picking_in'], ['company_id', '=', false]], ['id'],
    );
    const ranges = await handle.driver.query<{ number_next: number }>({
      text: 'SELECT number_next FROM ir_sequence_date_range WHERE sequence_id = $1', params: [shared!.id],
    });
    expect(ranges.map((r) => Number(r.number_next))).toEqual([3]);

    // a company with its own sequences keeps drawing from them, not from the shared series
    const inA = await picking('A', 'incoming');
    await validate('A', inA, 'incoming');
    expect(await number(inA)).toBe(`IN/${year}/0006`);
  });

  it('rolls the number back when validation fails after it was drawn (no gap)', async () => {
    // negative stock is refused by the balance effect, which runs after the sequence effect in the same transaction
    const tooMuch = await picking('A', 'outgoing', 1_000_000);
    await expect(validate('A', tooMuch, 'outgoing')).rejects.toThrow(/negative stock is not allowed/i);
    expect(await number(tooMuch)).toBeFalsy();
    const ok = await picking('A', 'outgoing');
    await validate('A', ok, 'outgoing');
    expect(await number(ok)).toBe(`OUT/${year}/0003`);
  });
});
