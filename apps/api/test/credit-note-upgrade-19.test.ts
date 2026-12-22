import 'reflect-metadata';
import { ButtonService, type Env, type TenantHandle } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineService } from '../src/engine/engine.service';
import { PacksService } from '../src/engine/packs.service';

/**
 * #19 upgrade: a tenant that runs th_accounting 1.1.0 already has credit notes, posted and draft, without an original
 * invoice. After the upgrade to 1.2.0 they must keep working: a posted one is settled and numbered as before, a draft one
 * can be edited and can get its original invoice once. Only a NEW credit note needs one from the start.
 *
 * The "previous" pack is the current one minus what #19 added: the credit note fields, rules and post checks.
 */
const TENANT = `cn19up_${Date.now().toString(36)}`;

type Pack = Awaited<ReturnType<PacksService['load']>>;
type Node = { tag?: string; attrs?: { name?: string }; children?: Node[] };
type Step = {
  field?: { name: string };
  record?: { id?: string; values?: { checks?: { message?: string }[] } & Record<string, unknown> };
  view?: { arch?: Node };
};

const ADDED_FIELDS = new Set([
  'x_origin_move_id', 'x_cn_reason', 'x_cn_reason_text', 'x_credit_note_ids',
  'x_cn_base_total', 'x_cn_vat_total', 'x_cn_recv_total', 'x_cn_other_lines', 'x_cn_base_lines',
  'x_is_vat', 'x_is_receivable', 'x_is_cn_other', 'x_is_recv_debit', 'x_cn_recv_debits',
  'x_vat_posted', // 1.7.0 (#122), depends on x_is_vat
  'x_amount_vat_thb', 'x_amount_vat_fc', 'x_amount_total_thb', // 1.12.0 (#162), depend on x_is_vat
]);
// 1.12.0 (#162) reports and note rules read the credit note fields
const isAddedRecord = (id: string | undefined) => Boolean(id && (/^(action|automation)_(credit_note_|note_rules$)/.test(id) || /^report_(tax_invoice|credit_note|debit_note)$/.test(id)));

function dropFields(node: Node): Node {
  const children = node.children?.filter((c) => !(c.tag === 'field' && c.attrs?.name && ADDED_FIELDS.has(c.attrs.name))).map(dropFields);
  return children ? { ...node, children } : node;
}

function previous(pack: Pack): Pack {
  const old = structuredClone(pack) as unknown as { version: string; steps: Step[] };
  old.steps = old.steps
    .filter((s) => !(s.field && ADDED_FIELDS.has(s.field.name)) && !isAddedRecord(s.record?.id))
    .map((s) => {
      if (s.record?.values?.checks) s.record.values.checks = s.record.values.checks.filter((c) => !c.message?.startsWith('[CN-'));
      if (s.view?.arch) s.view.arch = dropFields(s.view.arch);
      return s;
    });
  old.version = '1.1.0';
  return old as unknown as Pack;
}

describe('Upgrade of th_accounting 1.1.0 to 1.2.0: credit notes without an original invoice (#19)', { timeout: 300_000 }, () => {
  let engine: EngineService;
  let env: Env;
  let clerk: Env;
  let handle: TenantHandle;
  let companyId: number;
  let currencyId: number;
  let accounts: Record<string, number> = {};
  let customer: number;
  const ids: Record<string, number> = {};
  let scaleIds: number[] = [];
  let upgradeMs = 0;

  const quiet = (work: Promise<unknown>) => work.then(() => 'was allowed');
  const post = async (e: Env, model: string, rec: readonly number[], action: string): Promise<void> => {
    await new ButtonService(e).execute(model, [...rec], { action });
  };
  const line = (role: string, account: string, partnerId: number | null, amount: number) => ({
    op: 'create',
    values: {
      x_name: role, x_account_id: accounts[account], x_role: role, x_partner_id: partnerId ?? undefined,
      x_debit: amount > 0 ? amount : 0, x_credit: amount < 0 ? -amount : 0,
      x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: companyId, x_amount_currency: amount,
    },
  });
  const move = async (type: string, base: number, vat: number, extra: Record<string, unknown> = {}, e: Env = env): Promise<number> => {
    const sign = type === 'out_invoice' ? 1 : -1;
    return (await e.model('x_move').create({
      x_move_type: type, x_company_id: companyId, x_currency_id: currencyId, x_company_currency_id: currencyId,
      x_partner_id: customer, x_date: '2026-07-10', x_vat_rate: 7,
      x_line_ids: [line('receivable', '1120', customer, sign * (base + vat)), line('base', '4100', null, -sign * base), line('vat', '2150', null, -sign * vat)],
      ...extra,
    })).ids[0]!;
  };
  const lineOf = async (moveId: number, role: string) =>
    (await env.model('x_move_line').search([['x_move_id', '=', moveId], ['x_role', '=', role]])).ids[0]!;
  // reads use a fresh environment: a write made through another user's environment is not in the cache of this one
  const reread = async (moveId: number, field: string) => (await handle.env({ uid: 1 }).model('x_move').browse([moveId]).read([field]))[0]![field];
  const residual = async (moveId: number) => Number(await reread(moveId, 'x_residual'));
  const state = async (moveId: number) => reread(moveId, 'x_state');

  beforeAll(async () => {
    vi.stubEnv('SAMUD_DB', 'pglite');
    vi.stubEnv('SAMUD_DATA_DIR', ':memory:');
    vi.stubEnv('SAMUD_TENANTS', TENANT);
    vi.stubEnv('SAMUD_MODULES', 'base');
    engine = new EngineService();
    const packs = new PacksService();
    handle = await engine.tenant(TENANT);
    env = handle.env({ uid: 1 });
    [companyId] = (await env.model('res.company').search([], { limit: 1, order: 'id' })).ids as [number];
    const apply = async (pack: Pack) => packs.apply(handle, async () => handle.env({ uid: 1 }), pack, { company: companyId });
    const current = await packs.load('th_accounting');
    await apply(previous(current));
    const [company] = await env.model('res.company').browse([companyId]).read(['currency_id']);
    currencyId = company!.currency_id as number;
    const acc = await env.model('x_account').searchRead([['x_company_id', '=', companyId]], ['x_code']);
    accounts = Object.fromEntries(acc.map((a) => [a.x_code as string, a.id as number]));
    customer = (await env.model('res.partner').create({ name: 'Upgrade customer' })).ids[0]!;

    // the tenant as 1.1.0 left it: no credit note field exists yet
    await expect(quiet(env.model('x_move').search([['x_origin_move_id', '=', false]]))).rejects.toThrow();
    ids.invoice = await move('out_invoice', 1000, 70);
    await post(env, 'x_move', [ids.invoice], 'th_accounting.move_post');
    ids.legacyPosted = await move('out_refund', 300, 21);
    await post(env, 'x_move', [ids.legacyPosted], 'th_accounting.move_post');
    ids.legacyDraft = await move('out_refund', 200, 14);
    ids.legacyBig = await move('out_refund', 2000, 140);
    // a posted note dated before its invoice (#105): it gets an original below, as a 1.2.0 to 1.7.0 tenant could have it
    ids.earlyInvoice = await move('out_invoice', 500, 35);
    await post(env, 'x_move', [ids.earlyInvoice], 'th_accounting.move_post');
    ids.earlyPosted = await move('out_refund', 50, 3.5, { x_date: '2026-07-01' });
    await post(env, 'x_move', [ids.earlyPosted], 'th_accounting.move_post');

    // Seed 200 additional 1.1.0 credit notes (600 lines) directly in SQL to verify stored-total backfill at scale (#105).
    const scaleCount = 200;
    const colsMove = (await handle.driver.query<{ column_name: string }>({
      text: "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'x_move' AND column_name <> 'id' ORDER BY ordinal_position", params: [],
    })).map((c) => `"${c.column_name}"`).join(', ');
    const insertedMoves = await handle.driver.query<{ id: number }>({
      text: `INSERT INTO x_move (${colsMove}) SELECT ${colsMove} FROM x_move, generate_series(1, $2) WHERE id = $1 RETURNING id`,
      params: [ids.legacyDraft!, scaleCount],
    });
    scaleIds = insertedMoves.map((r) => r.id);
    const lineCols = (await handle.driver.query<{ column_name: string }>({
      text: "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'x_move_line' AND column_name NOT IN ('id', 'x_move_id') ORDER BY ordinal_position", params: [],
    })).map((c) => `"${c.column_name}"`).join(', ');
    await handle.driver.query({
      text: `INSERT INTO x_move_line (x_move_id, ${lineCols}) SELECT m.id, ${lineCols} FROM x_move_line l CROSS JOIN (SELECT id FROM x_move WHERE id = ANY($1)) m WHERE l.x_move_id = $2`,
      params: [scaleIds, ids.legacyDraft!],
    });

    const t0 = Date.now();
    await apply(current);
    upgradeMs = Date.now() - t0;
    await handle.driver.query({ text: 'UPDATE x_move SET x_origin_move_id = $1 WHERE id = $2', params: [ids.earlyInvoice!, ids.earlyPosted!] });
    const [groupId] = (await env.model('res.groups').search([['code', '=', 'th_accounting.user']], { limit: 1 })).ids;
    const [userId] = (await env.model('res.users').create({
      name: 'CN upgrade clerk', login: 'cn-up-clerk@cn19.test', company_id: companyId, company_ids: [companyId],
      group_ids: [{ op: 'set', ids: [groupId!] }],
    })).ids;
    clerk = handle.env({ uid: userId!, companyIds: [companyId] });
  }, 300_000);

  afterAll(async () => {
    await engine?.onApplicationShutdown();
    vi.unstubAllEnvs();
  });

  it('fills the stored totals of notes that already exist', async () => {
    const [draft] = await env.model('x_move').browse([ids.legacyDraft!]).read(['x_cn_base_total', 'x_cn_vat_total', 'x_cn_recv_total', 'x_cn_other_lines', 'x_cn_base_lines']);
    expect([draft!.x_cn_base_total, draft!.x_cn_vat_total, draft!.x_cn_recv_total, draft!.x_cn_other_lines, draft!.x_cn_base_lines]).toEqual([200, 14, -214, 0, 1]);
    const [inv] = await env.model('x_move').browse([ids.invoice!]).read(['x_cn_base_total', 'x_cn_vat_total']);
    expect([inv!.x_cn_base_total, inv!.x_cn_vat_total]).toEqual([-1000, -70]);
  });

  it('lets the posted note without an original be written (x_ref) and settled against the invoice', async () => {
    await env.model('x_move').browse([ids.legacyPosted!]).write({ x_ref: 'old credit note' });
    await clerk.model('x_move').browse([ids.legacyPosted!]).write({ x_ref: 'by the clerk' });
    expect(await state(ids.legacyPosted!)).toBe('posted');
    await post(env, 'x_move_line', [await lineOf(ids.invoice!, 'receivable'), await lineOf(ids.legacyPosted!, 'receivable')], 'th_accounting.reconcile');
    expect(await residual(ids.invoice!)).toBeCloseTo(749, 2);
    expect(await residual(ids.legacyPosted!)).toBeCloseTo(0, 2);
  });

  it('keeps a posted note dated before its original invoice writable after the upgrade (#105)', async () => {
    await env.model('x_move').browse([ids.earlyPosted!]).write({ x_ref: 'dated before its invoice' });
    expect(await state(ids.earlyPosted!)).toBe('posted');
    expect(await reread(ids.earlyPosted!, 'x_ref')).toBe('dated before its invoice');
  });

  it('lets the draft note without an original be edited line by line', async () => {
    await env.model('x_move_line').browse([await lineOf(ids.legacyDraft!, 'base')]).write({ x_debit: 210, x_amount_currency: 210 });
    await env.model('x_move_line').browse([await lineOf(ids.legacyDraft!, 'base')]).write({ x_debit: 200, x_amount_currency: 200 });
    expect(await state(ids.legacyDraft!)).toBe('draft');
  });

  it('refuses to post the draft note until it has an original invoice, and then until it has a reason', async () => {
    await expect(post(env, 'x_move', [ids.legacyDraft!], 'th_accounting.move_post')).rejects.toThrow(/CN-NO-ORIGIN/);
    expect(await state(ids.legacyDraft!)).toBe('draft');
  });

  it('lets a clerk set the original invoice once on the draft, checks the limit then, and locks it', async () => {
    // an oversized draft cannot get an original it does not fit in, and stays without one
    await expect(quiet(clerk.model('x_move').browse([ids.legacyBig!]).write({ x_origin_move_id: ids.invoice! }))).rejects.toThrow(/CN-LIMIT-GROSS/);
    expect(await reread(ids.legacyBig!, 'x_origin_move_id')).toBeNull();
    // the right-sized one gets it
    await clerk.model('x_move').browse([ids.legacyDraft!]).write({ x_origin_move_id: ids.invoice! });
    expect(await reread(ids.legacyDraft!, 'x_origin_move_id')).toBe(ids.invoice);
    // it is set once: not changed, not cleared, also not by an administrator
    await expect(quiet(clerk.model('x_move').browse([ids.legacyDraft!]).write({ x_origin_move_id: null }))).rejects.toThrow(/CN-ORIGIN-LOCKED/);
    const other = await move('out_invoice', 1000, 70);
    await post(env, 'x_move', [other], 'th_accounting.move_post');
    await expect(quiet(env.model('x_move').browse([ids.legacyDraft!]).write({ x_origin_move_id: other }))).rejects.toThrow(/CN-ORIGIN-LOCKED/);
    // the legal reason is still needed, then it posts and settles the invoice
    await expect(post(clerk, 'x_move', [ids.legacyDraft!], 'th_accounting.move_post')).rejects.toThrow(/CN-NO-REASON/);
    await clerk.model('x_move').browse([ids.legacyDraft!]).write({ x_cn_reason: 'price_goods' });
    await post(clerk, 'x_move', [ids.legacyDraft!], 'th_accounting.move_post');
    expect(await state(ids.legacyDraft!)).toBe('posted');
    expect(await residual(ids.invoice!)).toBeCloseTo(535, 2);
  });

  it('keeps the rule strict for new notes, and does not count the old posted note without an original', async () => {
    const strict = (type: string, base: number, vat: number, extra: Record<string, unknown>) => quiet(move(type, base, vat, extra, clerk));
    await expect(strict('out_refund', 10, 0.7, { x_cn_reason: 'price_goods' })).rejects.toThrow(/CN-NO-ORIGIN/);
    // the invoice is 1,070.00; the converted draft counts 214.00; the old posted note (321.00) has no original and is not counted
    await expect(strict('out_refund', 800.01, 56, { x_origin_move_id: ids.invoice!, x_cn_reason: 'price_goods' })).rejects.toThrow(/CN-LIMIT/);
    const fits = await move('out_refund', 800, 56, { x_origin_move_id: ids.invoice!, x_cn_reason: 'price_goods' }, clerk);
    expect(await state(fits)).toBe('draft');
  });

  it('forbids turning an origin-less legacy draft into a journal entry (#105)', async () => {
    await expect(quiet(env.model('x_move').browse([scaleIds[0]!]).write({ x_move_type: 'entry' }))).rejects.toThrow(/CN-TYPE-LOCKED/);
  });

  it('backfills stored totals across hundreds of existing moves within budget (#105)', async () => {
    const sample = await env.model('x_move').searchRead(
      [['id', 'in', scaleIds]],
      ['x_cn_base_total', 'x_cn_vat_total', 'x_cn_recv_total', 'x_cn_base_lines'],
    );
    expect(sample.length).toBe(scaleIds.length);
    for (const row of sample) {
      expect([row.x_cn_base_total, row.x_cn_vat_total, row.x_cn_recv_total, row.x_cn_base_lines]).toEqual([200, 14, -214, 1]);
    }
    expect(upgradeMs).toBeLessThan(60_000);
  });
});
