import 'reflect-metadata';
import { connect } from 'node:net';
import { ButtonService, type Env, type TenantHandle } from '@samud/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineService } from '../src/engine/engine.service';
import { PacksService } from '../src/engine/packs.service';

// Issue #19: credit notes of one tax invoice must never exceed the original (th_accounting pack).
// Only th_accounting is applied (cheap). Amounts are in baht; the check works in satang.
describe('Credit note limit (issue #19)', { timeout: 120_000 }, () => {
  const TENANT = `cn19_${Date.now().toString(36)}`;
  let engine: EngineService;
  let env: Env;
  let handle: TenantHandle;
  let clerk: Env;
  let companyId: number;
  let currencyId: number;
  let accounts: Record<string, number> = {};
  let seq = 0;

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
    await packs.apply(handle, async () => handle.env({ uid: 1 }), await packs.load('th_accounting'), { company: companyId });
    const [company] = await env.model('res.company').browse([companyId]).read(['currency_id']);
    currencyId = company!.currency_id as number;
    const rows = await env.model('x_account').searchRead([['x_company_id', '=', companyId]], ['x_code']);
    accounts = Object.fromEntries(rows.map((a) => [a.x_code as string, a.id as number]));
    // a normal accounting user (not superuser): the rule must hold for people, not only for admin code
    const [groupId] = (await env.model('res.groups').search([['code', '=', 'th_accounting.user']], { limit: 1 })).ids;
    const [userId] = (await env.model('res.users').create({
      name: 'CN clerk', login: 'cn-clerk@cn19.test', company_id: companyId, company_ids: [companyId],
      group_ids: [{ op: 'set', ids: [groupId!] }],
    })).ids;
    clerk = handle.env({ uid: userId!, companyIds: [companyId] });
  }, 240_000);

  afterAll(async () => {
    await engine?.onApplicationShutdown();
    vi.unstubAllEnvs();
  });

  // Results are reduced to a short value so a failed "must be refused" check prints a small message, not a whole recordset.
  const quiet = (work: Promise<unknown>) => work.then(() => 'was allowed');
  const post = async (model: string, ids: readonly number[], action: string): Promise<void> => {
    await new ButtonService(env).execute(model, [...ids], { action });
  };

  async function partner(): Promise<number> {
    seq += 1;
    return (await env.model('res.partner').create({ name: `Customer ${seq}` })).ids[0]!;
  }

  function line(role: string, account: string, partnerId: number | null, amount: number, name = role) {
    // amount > 0 = debit, < 0 = credit (document currency == company currency)
    return {
      op: 'create',
      values: {
        x_name: name, x_account_id: accounts[account], x_role: role, x_partner_id: partnerId ?? undefined,
        x_debit: amount > 0 ? amount : 0, x_credit: amount < 0 ? -amount : 0,
        x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: companyId, x_amount_currency: amount,
      },
    };
  }

  /** Posted tax invoice: base + vat = gross receivable. */
  async function invoice(partnerId: number, base: number, vat: number): Promise<number> {
    const res = await env.model('x_move').create({
      x_move_type: 'out_invoice', x_company_id: companyId, x_currency_id: currencyId, x_company_currency_id: currencyId,
      x_partner_id: partnerId, x_date: '2026-07-10', x_vat_rate: 7,
      x_line_ids: [
        line('receivable', '1120', partnerId, base + vat, 'AR'),
        line('base', '4100', null, -base, 'Sales'),
        line('vat', '2150', null, -vat, 'Output VAT'),
      ],
    });
    await post('x_move', res.ids, 'th_accounting.move_post');
    return res.ids[0]!;
  }

  function noteValues(originId: number | null, partnerId: number, base: number, vat: number, extra: Record<string, unknown> = {}) {
    return {
      x_move_type: 'out_refund', x_company_id: companyId, x_currency_id: currencyId, x_company_currency_id: currencyId,
      x_partner_id: partnerId, x_date: '2026-07-20', x_vat_rate: 7,
      ...(originId ? { x_origin_move_id: originId } : {}),
      x_cn_reason: 'price_goods',
      x_line_ids: [
        line('receivable', '1120', partnerId, -(base + vat), 'AR'),
        line('base', '4100', null, base, 'Sales return'),
        line('vat', '2150', null, vat, 'Output VAT'),
      ],
      ...extra,
    };
  }

  const draftNote = async (originId: number | null, partnerId: number, base: number, vat: number, extra: Record<string, unknown> = {}) =>
    (await env.model('x_move').create(noteValues(originId, partnerId, base, vat, extra))).ids[0]!;

  const state = async (id: number) => (await env.model('x_move').browse([id]).read(['x_state']))[0]!.x_state;

  const lineIds = async (moveId: number) =>
    (await env.model('x_move_line').search([['x_move_id', '=', moveId]], { order: 'id' })).ids;
  const lineOf = async (moveId: number, role: string) =>
    (await env.model('x_move_line').search([['x_move_id', '=', moveId], ['x_role', '=', role]])).ids[0]!;

  it('allows a note within the limit and posts it (AC-1)', async () => {
    const p = await partner();
    const inv = await invoice(p, 1000, 70);
    const cn = await draftNote(inv, p, 500, 35);
    await post('x_move', [cn], 'th_accounting.move_post');
    expect(await state(cn)).toBe('posted');
  });

  it('allows a note equal to the full gross (boundary) and exposes the inverse link', async () => {
    const p = await partner();
    const inv = await invoice(p, 1000, 70);
    const cn = await draftNote(inv, p, 1000, 70);
    const [row] = await env.model('x_move').browse([inv]).read(['x_credit_note_ids']);
    expect(row!.x_credit_note_ids).toEqual([cn]);
  });

  it('rejects a draft note above the invoice gross (AC-2)', async () => {
    const p = await partner();
    const inv = await invoice(p, 1000, 70);
    await expect(draftNote(inv, p, 1000, 70.01)).rejects.toThrow(/CN-LIMIT-GROSS/);
    expect((await env.model('x_move').search([['x_origin_move_id', '=', inv]])).ids).toEqual([]);
  });

  it('counts every earlier note: two notes fit, the next one is refused (AC-3, AC-4, AC-8)', async () => {
    const p = await partner();
    const inv = await invoice(p, 1000, 70);
    const first = await draftNote(inv, p, 600, 42);
    await post('x_move', [first], 'th_accounting.move_post');
    await draftNote(inv, p, 400, 28); // exactly the remainder, still a draft
    await expect(draftNote(inv, p, 0.01, 0)).rejects.toThrow(/CN-FULLY-CREDITED/);
    await expect(draftNote(inv, p, 100, 7)).rejects.toThrow(/CN-FULLY-CREDITED/);
  });

  it('counts drafts, and a cancelled draft releases its amount (AC-5, AC-6)', async () => {
    const p = await partner();
    const inv = await invoice(p, 1000, 70);
    const draft = await draftNote(inv, p, 800, 56);
    await expect(draftNote(inv, p, 300, 21)).rejects.toThrow(/CN-LIMIT-GROSS/);
    await post('x_move', [draft], 'th_accounting.move_cancel');
    expect(await state(draft)).toBe('cancel');
    await draftNote(inv, p, 300, 21);
  });

  it('lets a draft be edited within the limit and refuses an edit above it (AC-7, AC-26 line write)', async () => {
    const p = await partner();
    const inv = await invoice(p, 1000, 70);
    const first = await draftNote(inv, p, 600, 42);
    const second = await draftNote(inv, p, 300, 21);
    const base = await lineOf(second, 'base');
    const ar = await lineOf(second, 'receivable');
    const vat = await lineOf(second, 'vat');
    // growing the second note to 400 + 28 is the exact remainder
    await env.model('x_move_line').browse([base]).write({ x_debit: 400, x_amount_currency: 400 });
    await env.model('x_move_line').browse([vat]).write({ x_debit: 28, x_amount_currency: 28 });
    await env.model('x_move_line').browse([ar]).write({ x_credit: 428, x_amount_currency: -428 });
    // one satang more on the base line is above the cap
    await expect(quiet(env.model('x_move_line').browse([base]).write({ x_debit: 400.01, x_amount_currency: 400.01 })))
      .rejects.toThrow(/CN-LIMIT/);
    // a note may be shrunk freely
    await env.model('x_move_line').browse([await lineOf(first, 'base')]).write({ x_debit: 100, x_amount_currency: 100 });
    expect(await state(first)).toBe('draft');
  });

  it('refuses a new line added to a draft that would pass the limit (AC-26 line create)', async () => {
    const p = await partner();
    const inv = await invoice(p, 1000, 70);
    const cn = await draftNote(inv, p, 1000, 70);
    await expect(quiet(env.model('x_move_line').create({
      x_move_id: cn, x_name: 'extra', x_account_id: accounts['4100'], x_role: 'base', x_debit: 1, x_credit: 0,
      x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: companyId, x_amount_currency: 1,
    }))).rejects.toThrow(/CN-LIMIT/);
  });

  it('checks base and VAT separately (AC-9, AC-10)', async () => {
    const p = await partner();
    const inv = await invoice(p, 1000, 70);
    // gross 1,070.00 but base too high and VAT too low
    await expect(draftNote(inv, p, 1000.01, 69.99)).rejects.toThrow(/CN-LIMIT-BASE/);
    // gross 1,070.00 but VAT too high and base too low
    await expect(draftNote(inv, p, 999.99, 70.01)).rejects.toThrow(/CN-LIMIT-VAT/);
  });

  it('rejects zero and negative amounts (AC-11)', async () => {
    const p = await partner();
    const inv = await invoice(p, 1000, 70);
    await expect(draftNote(inv, p, 0, 0)).rejects.toThrow(/CN-AMOUNT/);
    await expect(draftNote(inv, p, -50, -3.5)).rejects.toThrow(/CN-AMOUNT/);
  });

  it('works on exact satang with several notes and rounding (AC-23, AC-24)', async () => {
    const p = await partner();
    const inv = await invoice(p, 333.33, 23.33); // gross 356.66
    await draftNote(inv, p, 111.11, 7.78); // 118.89
    await draftNote(inv, p, 111.11, 7.78); // 237.78
    // a third of the same size would give 356.67, one satang too much
    await expect(draftNote(inv, p, 111.11, 7.78)).rejects.toThrow(/CN-LIMIT-GROSS/);
    // the closing note takes the exact remainder: 111.11 + 7.77 = 118.88
    await draftNote(inv, p, 111.11, 7.77);
    await expect(draftNote(inv, p, 0.01, 0)).rejects.toThrow(/CN-FULLY-CREDITED/);
  });

  it('refuses to cancel or delete a posted note and still counts it (AC-17)', async () => {
    const p = await partner();
    const inv = await invoice(p, 1000, 70);
    const cn = await draftNote(inv, p, 1000, 70);
    await post('x_move', [cn], 'th_accounting.move_post');
    await expect(post('x_move', [cn], 'th_accounting.move_cancel')).rejects.toThrow(/CN-POSTED-LOCKED/);
    // delete: the pack on_unlink automation runs before the engine lifecycle guard (ADR 0007, #163)
    await expect(quiet(env.model('x_move').browse([cn]).unlink())).rejects.toThrow(/CN-POSTED-LOCKED/);
    // a posted invoice (not a credit note) still gets the engine's generic refusal
    await expect(quiet(env.model('x_move').browse([inv]).unlink())).rejects.toThrow(/cannot be deleted/);
    expect(await state(cn)).toBe('posted');
    await expect(draftNote(inv, p, 1, 0.07)).rejects.toThrow(/CN-FULLY-CREDITED/);
  });

  it('reports the first failing check in the documented order: origin before amount before limit (#155)', async () => {
    const p = await partner();
    const other = await partner();
    const inv = await invoice(p, 1000, 70);
    // wrong customer and over the limit: the structural check wins
    await expect(draftNote(inv, other, 5000, 350)).rejects.toThrow(/CN-ORIGIN-MISMATCH/);
    // negative amount and over the limit: CN-AMOUNT wins over CN-LIMIT-*
    await expect(draftNote(inv, p, -5000, 0)).rejects.toThrow(/CN-AMOUNT/);
  });

  it('rolls the whole post back when the limit is broken at post time: still draft, number not consumed (AC-18)', async () => {
    const p = await partner();
    const inv = await invoice(p, 1000, 70);
    const ok = await draftNote(inv, p, 100, 7);
    await post('x_move', [ok], 'th_accounting.move_post');
    const [okRow] = await env.model('x_move').browse([ok]).read(['x_name']);
    // Simulate a path that skipped the draft-time check (rule switched off), then switch it back on.
    const rules = env.model('ir.automation').browse(
      [...(await env.model('ir.automation').search([['key', 'like', 'th_accounting.credit_note']])).ids]);
    await rules.write({ active: false });
    const bad = await draftNote(inv, p, 1000, 70); // 1,070 + 107 posted/draft = over the limit
    await rules.write({ active: true });
    await expect(post('x_move', [bad], 'th_accounting.move_post')).rejects.toThrow(/CN-LIMIT/);
    expect(await state(bad)).toBe('draft');
    const [badRow] = await env.model('x_move').browse([bad]).read(['x_name']);
    expect(String(badRow!.x_name ?? '')).not.toMatch(/CN\//);
    // the over-limit draft is cancelled, then the next valid note takes the number right after the first one
    await post('x_move', [bad], 'th_accounting.move_cancel');
    const next = await draftNote(inv, p, 100, 7);
    await post('x_move', [next], 'th_accounting.move_post');
    const [nextRow] = await env.model('x_move').browse([next]).read(['x_name']);
    const tail = (name: unknown) => Number(String(name).split('/').pop());
    expect(tail(nextRow!.x_name)).toBe(tail(okRow!.x_name) + 1);
  });

  it('needs a valid origin invoice (AC-19, AC-20, AC-21)', async () => {
    const p = await partner();
    const other = await partner();
    const inv = await invoice(p, 1000, 70);
    await expect(draftNote(null, p, 100, 7)).rejects.toThrow(/CN-NO-ORIGIN/);
    // origin must be a posted out_invoice
    const draftInv = (await env.model('x_move').create({
      x_move_type: 'out_invoice', x_company_id: companyId, x_currency_id: currencyId, x_company_currency_id: currencyId,
      x_partner_id: p, x_date: '2026-07-10',
      x_line_ids: [line('receivable', '1120', p, 107, 'AR'), line('base', '4100', null, -100), line('vat', '2150', null, -7)],
    })).ids[0]!;
    await expect(draftNote(draftInv, p, 10, 0.7)).rejects.toThrow(/CN-NO-ORIGIN/);
    const entry = (await env.model('x_move').create({
      x_move_type: 'entry', x_company_id: companyId, x_currency_id: currencyId, x_company_currency_id: currencyId,
      x_date: '2026-07-10', x_line_ids: [line('base', '4100', null, -10), line('bank', '1110', null, 10)],
    })).ids[0]!;
    await post('x_move', [entry], 'th_accounting.move_post');
    await expect(draftNote(entry, p, 10, 0.7)).rejects.toThrow(/CN-ORIGIN-TYPE/);
    // a note for another customer is refused
    await expect(draftNote(inv, other, 10, 0.7)).rejects.toThrow(/CN-ORIGIN-MISMATCH/);
  });

  it('keeps the origin fixed once the note is saved (R10)', async () => {
    const p = await partner();
    const a = await invoice(p, 1000, 70);
    const b = await invoice(p, 1000, 70);
    const cn = await draftNote(a, p, 100, 7);
    await expect(quiet(clerk.model('x_move').browse([cn]).write({ x_origin_move_id: b }))).rejects.toThrow(/CN-ORIGIN-LOCKED/);
    expect((await env.model('x_move').browse([cn]).read(['x_origin_move_id']))[0]!.x_origin_move_id).toBe(a);
  });

  it('holds for a normal accounting user too: create, edit, post (AC-26)', async () => {
    const p = await partner();
    const inv = await invoice(p, 1000, 70);
    const mine = (await clerk.model('x_move').create(noteValues(inv, p, 600, 42))).ids[0]!;
    await expect(quiet(clerk.model('x_move').create(noteValues(inv, p, 400, 28.01)))).rejects.toThrow(/CN-LIMIT-GROSS/);
    await new ButtonService(clerk).execute('x_move', [mine], { action: 'th_accounting.move_post' });
    expect(await state(mine)).toBe('posted');
    await expect(quiet(clerk.model('x_move').create(noteValues(inv, p, 400.01, 28)))).rejects.toThrow(/CN-LIMIT/);
  });

  it('refuses to post a note without a legal reason (AC-22)', async () => {
    const p = await partner();
    const inv = await invoice(p, 1000, 70);
    const noReason = await draftNote(inv, p, 100, 7, { x_cn_reason: null });
    await expect(post('x_move', [noReason], 'th_accounting.move_post')).rejects.toThrow(/CN-NO-REASON/);
    const other = await draftNote(inv, p, 100, 7, { x_cn_reason: 'other_dg' });
    await expect(post('x_move', [other], 'th_accounting.move_post')).rejects.toThrow(/CN-NO-REASON/);
    await env.model('x_move').browse([other]).write({ x_cn_reason_text: 'Agreed with the buyer' });
    await post('x_move', [other], 'th_accounting.move_post');
    expect(await state(other)).toBe('posted');
  });

  it('is enforced for data import, not only the form (AC-26)', async () => {
    const { DataImportService } = await import('@samud/engine');
    const p = await partner();
    const inv = await invoice(p, 1000, 70);
    const cn = await draftNote(inv, p, 1000, 70);
    const res = await new DataImportService(env).load('x_move_line',
      ['x_move_id/.id', 'x_name', 'x_account_id/.id', 'x_role', 'x_debit', 'x_credit', 'x_currency_id/.id', 'x_company_currency_id/.id', 'x_company_id/.id', 'x_amount_currency'],
      [[cn, 'imported', accounts['4100']!, 'base', 5, 0, currencyId, currencyId, companyId, 5]]);
    expect(res.ok).toBe(false);
    expect(JSON.stringify(res.errors)).toMatch(/CN-LIMIT/);
    expect((await lineIds(cn)).length).toBe(3);
  });

  // ---- R5 / AC-12..16: payment state does not move the limit; a posted note settles the open receivable ----
  /** Customer payment as a posted entry (bank debit, receivable credit) reconciled with the invoice receivable. */
  async function pay(partnerId: number, invoiceId: number, amount: number): Promise<void> {
    const entry = (await env.model('x_move').create({
      x_move_type: 'entry', x_company_id: companyId, x_currency_id: currencyId, x_company_currency_id: currencyId,
      x_partner_id: partnerId, x_date: '2026-07-15',
      x_line_ids: [line('bank', '1110', null, amount, 'Bank'), line('receivable', '1120', partnerId, -amount, 'AR payment')],
    })).ids[0]!;
    await post('x_move', [entry], 'th_accounting.move_post');
    await post('x_move_line', [await lineOf(invoiceId, 'receivable'), await lineOf(entry, 'receivable')], 'th_accounting.reconcile');
  }
  const residual = async (moveId: number) =>
    Number((await env.model('x_move').browse([moveId]).read(['x_residual']))[0]!.x_residual);
  const openCredit = async (partnerId: number) =>
    (await env.model('x_move_line').searchRead([['x_partner_id', '=', partnerId], ['x_role', '=', 'receivable'], ['x_state', '=', 'posted']], ['x_residual']))
      .reduce((sum, l) => sum + Number(l.x_residual ?? 0), 0);

  it('partly paid invoice: a note under the residual lowers it (AC-12)', async () => {
    const p = await partner();
    const inv = await invoice(p, 1000, 70);
    await pay(p, inv, 600);
    expect(await residual(inv)).toBeCloseTo(470, 2);
    const cn = await draftNote(inv, p, 280.37, 19.63); // 300.00
    await post('x_move', [cn], 'th_accounting.move_post');
    expect(await residual(inv)).toBeCloseTo(170, 2);
    expect(await openCredit(p)).toBeCloseTo(170, 2);
  });

  it('partly paid invoice: a note above the residual leaves an open customer credit (AC-13)', async () => {
    const p = await partner();
    const inv = await invoice(p, 1000, 70);
    await pay(p, inv, 600);
    const cn = await draftNote(inv, p, 654.21, 45.79); // 700.00
    await post('x_move', [cn], 'th_accounting.move_post');
    expect(await residual(inv)).toBeCloseTo(0, 2);
    expect(await openCredit(p)).toBeCloseTo(-230, 2); // credit side: customer is owed 230.00
  });

  it('fully paid invoice: a note is allowed and stays an open credit (AC-14)', async () => {
    const p = await partner();
    const inv = await invoice(p, 1000, 70);
    await pay(p, inv, 1070);
    const cn = await draftNote(inv, p, 400, 28);
    await post('x_move', [cn], 'th_accounting.move_post');
    expect(await residual(inv)).toBeCloseTo(0, 2);
    expect(await openCredit(p)).toBeCloseTo(-428, 2);
  });

  it('payment does not change the limit (AC-15, AC-16)', async () => {
    const p = await partner();
    const inv = await invoice(p, 1000, 70);
    await pay(p, inv, 600);
    await expect(draftNote(inv, p, 1000, 70.01)).rejects.toThrow(/CN-LIMIT-GROSS/);
    const q = await partner();
    const paid = await invoice(q, 1000, 70);
    await pay(q, paid, 1070);
    const full = await draftNote(paid, q, 1000, 70);
    await post('x_move', [full], 'th_accounting.move_post');
    await expect(draftNote(paid, q, 1, 0.07)).rejects.toThrow(/CN-FULLY-CREDITED/);
  });

  it('unpaid invoice: notes settle the receivable one after the other (AC-1, R5)', async () => {
    const p = await partner();
    const inv = await invoice(p, 1000, 70);
    const first = await draftNote(inv, p, 500, 35);
    await post('x_move', [first], 'th_accounting.move_post');
    expect(await residual(inv)).toBeCloseTo(535, 2);
    const second = await draftNote(inv, p, 500, 35);
    await post('x_move', [second], 'th_accounting.move_post');
    expect(await residual(inv)).toBeCloseTo(0, 2);
    expect(await openCredit(p)).toBeCloseTo(0, 2);
  });

  // ---- fix round: gates 2, 3, 4 and the four mutants that survived the first round ----
  const rows = (n: number, role: string, account: string, each: number) =>
    Array.from({ length: n }, (_, i) => line(role, account, null, each, `${role} ${i + 1}`));

  it('credits an invoice with hundreds of lines: rows read grow with the notes, not the lines (gate 2)', async () => {
    const p = await partner();
    // 300 base lines: the first version read every line of the invoice into the script and ran out of its row budget at about 250
    const inv = (await env.model('x_move').create({
      x_move_type: 'out_invoice', x_company_id: companyId, x_currency_id: currencyId, x_company_currency_id: currencyId,
      x_partner_id: p, x_date: '2026-07-10', x_vat_rate: 7,
      x_line_ids: [line('receivable', '1120', p, 321, 'AR'), line('vat', '2150', null, -21, 'Output VAT')],
    })).ids[0]!;
    // one bulk create keeps the fixture cheap: 300 lines of 1.00
    await env.model('x_move_line').create(rows(300, 'base', '4100', -1).map((l) => ({ ...l.values, x_move_id: inv })));
    await post('x_move', [inv], 'th_accounting.move_post');
    const first = await draftNote(inv, p, 150, 10.5);
    // the limit is also checked on a line edit of a note of such an invoice
    await expect(quiet(env.model('x_move_line').browse([await lineOf(first, 'base')]).write({ x_debit: 300.01, x_amount_currency: 300.01 })))
      .rejects.toThrow(/CN-LIMIT/);
    await post('x_move', [first], 'th_accounting.move_post');
    // the second note is also big: 300 lines of 0.50 added in one bulk create (one line rule run for 299 lines), exactly the remainder
    const second = await draftNote(inv, p, 0.5, 10.5);
    await env.model('x_move_line').create(rows(299, 'base', '4100', 0.5).map((l) => ({ ...l.values, x_move_id: second })));
    await env.model('x_move_line').browse([await lineOf(second, 'receivable')]).write({ x_credit: 160.5, x_amount_currency: -160.5 });
    await expect(quiet(env.model('x_move_line').create({ ...rows(1, 'base', '4100', 0.01)[0]!.values, x_move_id: second }))).rejects.toThrow(/CN-LIMIT/);
    await post('x_move', [second], 'th_accounting.move_post');
    expect(await residual(inv)).toBeCloseTo(0, 2);
    await expect(draftNote(inv, p, 0.01, 0)).rejects.toThrow(/CN-FULLY-CREDITED/);
  }, 240_000);

  it('copies an invoice that has credit notes without copying the notes (gate 3)', async () => {
    const p = await partner();
    const inv = await invoice(p, 1000, 70);
    const cn = await draftNote(inv, p, 100, 7);
    const copy = (await env.model('x_move').browse([inv]).copy()).ids[0]!;
    expect(copy).not.toBe(inv);
    expect((await env.model('x_move').browse([copy]).read(['x_credit_note_ids']))[0]!.x_credit_note_ids).toEqual([]);
    expect((await env.model('x_move').browse([inv]).read(['x_credit_note_ids']))[0]!.x_credit_note_ids).toEqual([cn]);
    expect((await lineIds(copy)).length).toBe(3);
    // copying a note is a new note of the same invoice: it counts against the limit like any other
    const full = await draftNote(inv, p, 900, 63);
    await expect(quiet(env.model('x_move').browse([full]).copy())).rejects.toThrow(/CN-FULLY-CREDITED|CN-LIMIT/);
  });

  it('refuses to post a note with lines of other roles hiding in it (gate 4)', async () => {
    const p = await partner();
    const inv = await invoice(p, 1000, 70);
    // base 100 + VAT 7 + a WHT-role debit of 893 on the sales account, receivable 1,000: balanced, but only 107 is counted by the limit
    const sneaky = (await env.model('x_move').create(noteValues(inv, p, 100, 7, {
      x_line_ids: [line('receivable', '1120', p, -1000, 'AR'), line('base', '4100', null, 100), line('vat', '2150', null, 7), line('wht', '4100', null, 893, 'hidden')],
    }))).ids[0]!;
    await expect(post('x_move', [sneaky], 'th_accounting.move_post')).rejects.toThrow(/CN-LINES/);
    expect(await state(sneaky)).toBe('draft');
    expect(await residual(inv)).toBeCloseTo(1070, 2);
    // the same with a bank-role line
    const bank = (await env.model('x_move').create(noteValues(inv, p, 100, 7, {
      x_line_ids: [line('receivable', '1120', p, -500, 'AR'), line('base', '4100', null, 100), line('vat', '2150', null, 7), line('bank', '1110', null, 393)],
    }))).ids[0]!;
    await expect(post('x_move', [bank], 'th_accounting.move_post')).rejects.toThrow(/CN-LINES/);
    expect(await residual(inv)).toBeCloseTo(1070, 2);
    // base, VAT and receivable are exactly right and the move balances; a debit and a credit of other roles cancel each other out
    const pair = (await env.model('x_move').create(noteValues(inv, p, 100, 7, {
      x_line_ids: [line('receivable', '1120', p, -107, 'AR'), line('base', '4100', null, 100), line('vat', '2150', null, 7), line('wht', '4100', null, 50, 'hidden'), line('bank', '1110', null, -50)],
    }))).ids[0]!;
    await expect(post('x_move', [pair], 'th_accounting.move_post')).rejects.toThrow(/CN-LINES/);
    expect(await state(pair)).toBe('draft');
  });

  it('refuses to post a note with a hidden receivable debit: net receivable is right, the ledger is not (round 2)', async () => {
    const p = await partner();
    const inv = await invoice(p, 1000, 70);
    // base 100, VAT 7, receivable -107 on 1120 is right; then a receivable debit of 900 on the bank account 1110 and a
    // receivable credit of 900 on 1120 cancel out. Balanced, net receivable -107, but it would leave an extra open customer credit of 900.
    const hidden = (await env.model('x_move').create(noteValues(inv, p, 100, 7, {
      x_line_ids: [
        line('receivable', '1120', p, -107, 'AR'), line('base', '4100', null, 100), line('vat', '2150', null, 7),
        line('receivable', '1110', p, 900, 'cash against customer credit'), line('receivable', '1120', p, -900, 'extra open credit'),
      ],
    }))).ids[0]!;
    await expect(post('x_move', [hidden], 'th_accounting.move_post')).rejects.toThrow(/CN-LINES/);
    expect(await state(hidden)).toBe('draft');
    expect(await residual(inv)).toBeCloseTo(1070, 2);
    expect(await openCredit(p)).toBeCloseTo(1070, 2); // only the invoice is open: no extra customer credit
    // the honest note of the same size still posts
    const honest = await draftNote(inv, p, 100, 7);
    await post('x_move', [honest], 'th_accounting.move_post');
    expect(await residual(inv)).toBeCloseTo(963, 2);
  });

  it('settles the receivable once, however often the posted note is written (double reconcile)', async () => {
    const p = await partner();
    const inv = await invoice(p, 1000, 70);
    const cn = await draftNote(inv, p, 500, 35);
    await post('x_move', [cn], 'th_accounting.move_post');
    expect(await residual(inv)).toBeCloseTo(535, 2);
    await env.model('x_move').browse([cn]).write({ x_ref: 'first' });
    await env.model('x_move').browse([cn]).write({ x_ref: 'second' });
    expect(await residual(inv)).toBeCloseTo(535, 2);
    expect(await residual(cn)).toBeCloseTo(0, 2);
    // a second note then settles the rest and no more
    const next = await draftNote(inv, p, 500, 35);
    await post('x_move', [next], 'th_accounting.move_post');
    await env.model('x_move').browse([cn, next]).write({ x_ref: 'again' });
    expect(await residual(inv)).toBeCloseTo(0, 2);
    expect(await openCredit(p)).toBeCloseTo(0, 2);
  });

  it('refuses an origin in another currency (mutant: currency check)', async () => {
    const p = await partner();
    const inv = await invoice(p, 1000, 70);
    const [other] = (await env.model('res.currency').search([['id', '!=', currencyId]], { limit: 1, order: 'id' })).ids;
    expect(other).toBeDefined();
    const foreign = noteValues(inv, p, 100, 7, { x_currency_id: other });
    foreign.x_line_ids = foreign.x_line_ids.map((l) => ({ ...l, values: { ...l.values, x_currency_id: other } }));
    await expect(quiet(env.model('x_move').create(foreign))).rejects.toThrow(/CN-ORIGIN-MISMATCH/);
  });

  it('refuses an origin of another company (mutant: company check)', async () => {
    const p = await partner();
    const inv = await invoice(p, 1000, 70);
    const [otherCompany] = (await env.model('res.company').create({ name: `Other company ${TENANT}` })).ids;
    const foreign = noteValues(inv, p, 100, 7, { x_company_id: otherCompany });
    foreign.x_line_ids = foreign.x_line_ids.map((l) => ({ ...l, values: { ...l.values, x_company_id: otherCompany } }));
    await expect(quiet(env.model('x_move').create(foreign))).rejects.toThrow(/CN-ORIGIN-MISMATCH/);
  });

  it('adds up in whole satang, not in floating point (mutant: rounding)', async () => {
    const p = await partner();
    // 0.10 + 0.20 is 0.30000000000000004 as floats: the exact remainder must still pass
    const small = await invoice(p, 0.3, 0);
    await draftNote(small, p, 0.1, 0);
    await draftNote(small, p, 0.2, 0);
    await expect(draftNote(small, p, 0.01, 0)).rejects.toThrow(/CN-FULLY-CREDITED/);
    // three notes of 33.335 on 100.00: the ledger keeps 33.34 a line, so two fit and the third is 33.34 above a remainder of 33.32
    const q = await partner();
    const inv = await invoice(q, 100, 0);
    const stored: number[] = [];
    for (let i = 0; i < 2; i += 1) {
      const id = await draftNote(inv, q, 33.335, 0);
      stored.push(Number((await env.model('x_move_line').browse([await lineOf(id, 'base')]).read(['x_amount_currency']))[0]!.x_amount_currency));
    }
    expect(stored).toEqual([33.34, 33.34]);
    await expect(draftNote(inv, q, 33.335, 0)).rejects.toThrow(/CN-LIMIT-GROSS.*remaining 33\.32/);
  });

  it('rounds to the nearest satang, it does not cut: 4.35, 1.15 and 0.29 are 434.99.. satang as floats (mutant: trunc)', async () => {
    // each pair adds up to the invoice of 5.00. A cut (trunc) would count 4.35 as 4.34 and leave one satang free.
    for (const [first, second] of [[4.35, 0.65], [1.15, 3.85], [0.29, 4.71]] as const) {
      const p = await partner();
      const inv = await invoice(p, 5, 0);
      await draftNote(inv, p, first, 0);
      await draftNote(inv, p, second, 0);
      await expect(draftNote(inv, p, 0.01, 0)).rejects.toThrow(/CN-FULLY-CREDITED/);
    }
  });

  it('refuses to post a note worth nothing: receivable and VAT lines of 0, no base line (mutant: posted gross <= 0)', async () => {
    const p = await partner();
    const inv = await invoice(p, 1000, 70);
    const empty = (await env.model('x_move').create(noteValues(inv, p, 0, 0, { x_line_ids: [line('receivable', '1120', p, 0, 'AR'), line('vat', '2150', null, 0)] }))).ids[0]!;
    expect(await state(empty)).toBe('draft');
    await expect(post('x_move', [empty], 'th_accounting.move_post')).rejects.toThrow(/CN-AMOUNT/);
    expect(await state(empty)).toBe('draft');
    expect(await residual(inv)).toBeCloseTo(1070, 2);
  });

  it('gives a clear error, not a quota failure, when one invoice has too many open notes (gate 2)', async () => {
    const p = await partner();
    const inv = await invoice(p, 1000000, 70000);
    const cn = await draftNote(inv, p, 1, 0.07);
    // 600 more note rows copied straight in the database: creating that many through the engine would take minutes
    const cols = (await handle.driver.query<{ column_name: string }>({
      text: "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'x_move' AND column_name <> 'id' ORDER BY ordinal_position", params: [],
    })).map((c) => `"${c.column_name}"`).join(', ');
    await handle.driver.query({ text: `INSERT INTO x_move (${cols}) SELECT ${cols} FROM x_move, generate_series(1, $2) WHERE id = $1`, params: [cn, 600] });
    await expect(draftNote(inv, p, 1, 0.07)).rejects.toThrow(/CN-TOO-MANY-NOTES/);
    await expect(quiet(env.model('x_move').browse([cn]).write({ x_ref: 'edit' }))).rejects.toThrow(/CN-TOO-MANY-NOTES/);
  });

  it('keeps the original invoice fixed for an administrator too (R10)', async () => {
    const p = await partner();
    const a = await invoice(p, 1000, 70);
    const b = await invoice(p, 1000, 70);
    const cn = await draftNote(a, p, 100, 7);
    await expect(quiet(env.model('x_move').browse([cn]).write({ x_origin_move_id: b }))).rejects.toThrow(/CN-ORIGIN-LOCKED/);
    await expect(quiet(env.model('x_move').browse([cn]).write({ x_origin_move_id: null }))).rejects.toThrow(/CN-ORIGIN-LOCKED/);
    // writing the same value again is not a change
    await env.model('x_move').browse([cn]).write({ x_origin_move_id: a });
  });

  // ---- #105 follow-ups ----
  it('refuses a credit note dated before its original invoice (#105)', async () => {
    const p = await partner();
    const inv = await invoice(p, 1000, 70); // 2026-07-10
    await expect(draftNote(inv, p, 100, 7, { x_date: '2026-07-09' })).rejects.toThrow(/CN-DATE/);
    const sameDay = await draftNote(inv, p, 100, 7, { x_date: '2026-07-10' });
    await post('x_move', [sameDay], 'th_accounting.move_post');
    expect(await state(sameDay)).toBe('posted');
  });

  it('refuses a VAT-only credit note with zero base (#105)', async () => {
    const p = await partner();
    const inv = await invoice(p, 1000, 70);
    await expect(quiet(env.model('x_move').create(noteValues(inv, p, 0, 7, {
      x_line_ids: [line('receivable', '1120', p, -7, 'AR'), line('vat', '2150', null, 7, 'Output VAT')],
    })))).rejects.toThrow(/CN-AMOUNT/);
  });

  it('reconciles a receivable on another reconcilable account (#105)', async () => {
    const p = await partner();
    const [altArId] = (await env.model('x_account').create({
      x_code: '1121', x_name: 'AR Other', x_type: 'asset', x_reconcile: true, x_partner_required: true, x_company_id: companyId,
    })).ids;
    accounts['1121'] = altArId!;
    const inv = (await env.model('x_move').create({
      x_move_type: 'out_invoice', x_company_id: companyId, x_currency_id: currencyId, x_company_currency_id: currencyId,
      x_partner_id: p, x_date: '2026-07-10', x_vat_rate: 7,
      x_line_ids: [line('receivable', '1121', p, 1070, 'AR Other'), line('base', '4100', null, -1000, 'Sales'), line('vat', '2150', null, -70, 'Output VAT')],
    })).ids[0]!;
    await post('x_move', [inv], 'th_accounting.move_post');
    const cn = (await env.model('x_move').create(noteValues(inv, p, 1000, 70, {
      x_line_ids: [line('receivable', '1121', p, -1070, 'AR Other'), line('base', '4100', null, 1000, 'Sales return'), line('vat', '2150', null, 70, 'Output VAT')],
    }))).ids[0]!;
    await post('x_move', [cn], 'th_accounting.move_post');
    expect(await residual(inv)).toBeCloseTo(0, 2);
    expect(await residual(cn)).toBeCloseTo(0, 2);
  });

  it('reconciles all installment receivable lines, not only the first (#105)', async () => {
    const p = await partner();
    const inv = (await env.model('x_move').create({
      x_move_type: 'out_invoice', x_company_id: companyId, x_currency_id: currencyId, x_company_currency_id: currencyId,
      x_partner_id: p, x_date: '2026-07-10', x_vat_rate: 7,
      x_line_ids: [
        line('receivable', '1120', p, 535, 'Installment 1'),
        line('receivable', '1120', p, 535, 'Installment 2'),
        line('base', '4100', null, -1000, 'Sales'),
        line('vat', '2150', null, -70, 'Output VAT'),
      ],
    })).ids[0]!;
    await post('x_move', [inv], 'th_accounting.move_post');
    const cn = await draftNote(inv, p, 1000, 70);
    await post('x_move', [cn], 'th_accounting.move_post');
    expect(await residual(inv)).toBeCloseTo(0, 2);
    expect(await residual(cn)).toBeCloseTo(0, 2);
    const invLines = await env.model('x_move_line').searchRead([['x_move_id', '=', inv], ['x_role', '=', 'receivable']], ['x_residual']);
    expect(invLines.map((l) => Number(l.x_residual))).toEqual([0, 0]);
  });

  it('locks x_move_type on credit notes and checks origin when switching to out_refund (#105)', async () => {
    const p = await partner();
    const inv = await invoice(p, 1000, 70);
    const cn = await draftNote(inv, p, 100, 7);
    await expect(quiet(env.model('x_move').browse([cn]).write({ x_move_type: 'entry' }))).rejects.toThrow(/CN-TYPE-LOCKED/);
    const je = (await env.model('x_move').create({
      x_move_type: 'entry', x_company_id: companyId, x_currency_id: currencyId, x_company_currency_id: currencyId,
      x_date: '2026-07-20', x_line_ids: [line('base', '4100', null, 100), line('bank', '1110', null, -100)],
    })).ids[0]!;
    await expect(quiet(env.model('x_move').browse([je]).write({ x_move_type: 'out_refund' }))).rejects.toThrow(/CN-NO-ORIGIN/);
  });

  it('refuses in_refund referencing a customer invoice (#105)', async () => {
    const p = await partner();
    const outInv = await invoice(p, 1000, 70);
    await expect(quiet(env.model('x_move').create({
      x_move_type: 'in_refund', x_company_id: companyId, x_currency_id: currencyId, x_company_currency_id: currencyId,
      x_partner_id: p, x_date: '2026-07-20', x_origin_move_id: outInv,
      x_line_ids: [line('payable', '2100', p, 107, 'AP'), line('base', '5200', null, -100), line('vat', '1140', null, -7)],
    }))).rejects.toThrow(/CN-ORIGIN-TYPE/);
    // in_refund without origin or with a posted in_invoice origin is allowed
    const inInv = (await env.model('x_move').create({
      x_move_type: 'in_invoice', x_company_id: companyId, x_currency_id: currencyId, x_company_currency_id: currencyId,
      x_partner_id: p, x_date: '2026-07-10',
      x_line_ids: [line('payable', '2100', p, -107, 'AP'), line('base', '5200', null, 100), line('vat', '1140', null, 7)],
    })).ids[0]!;
    await post('x_move', [inInv], 'th_accounting.move_post');
    const vcn = (await env.model('x_move').create({
      x_move_type: 'in_refund', x_company_id: companyId, x_currency_id: currencyId, x_company_currency_id: currencyId,
      x_partner_id: p, x_date: '2026-07-20', x_origin_move_id: inInv,
      x_line_ids: [line('payable', '2100', p, 107, 'AP'), line('base', '5200', null, -100), line('vat', '1140', null, -7)],
    })).ids[0]!;
    expect(await state(vcn)).toBe('draft');
    // the vendor note must match the company, vendor and currency of its bill
    const other = await partner();
    await expect(quiet(env.model('x_move').create({
      x_move_type: 'in_refund', x_company_id: companyId, x_currency_id: currencyId, x_company_currency_id: currencyId,
      x_partner_id: other, x_date: '2026-07-20', x_origin_move_id: inInv,
      x_line_ids: [line('payable', '2100', other, 107, 'AP'), line('base', '5200', null, -100), line('vat', '1140', null, -7)],
    }))).rejects.toThrow(/CN-ORIGIN-MISMATCH/);
  });

  it('checks CN-DATE and the vendor origin only on drafts and on posting, not on later writes of posted notes (#105)', async () => {
    const p = await partner();
    const inv = await invoice(p, 1000, 70); // 2026-07-10
    const rules = env.model('ir.automation').browse([...(await env.model('ir.automation').search(
      [['key', 'in', ['th_accounting.credit_note_date', 'th_accounting.credit_note_in_refund_origin']]])).ids]);
    // notes that predate the rules: a customer note dated before its invoice, a vendor note on a customer invoice
    await rules.write({ active: false });
    const early = await draftNote(inv, p, 100, 7, { x_date: '2026-07-09' });
    await post('x_move', [early], 'th_accounting.move_post');
    const vcn = (await env.model('x_move').create({
      x_move_type: 'in_refund', x_company_id: companyId, x_currency_id: currencyId, x_company_currency_id: currencyId,
      x_partner_id: p, x_date: '2026-07-20', x_origin_move_id: inv,
      x_line_ids: [line('payable', '2100', p, 107, 'AP'), line('base', '5200', null, -100), line('vat', '1140', null, -7)],
    })).ids[0]!;
    await rules.write({ active: true });
    // the posted note stays writable
    await env.model('x_move').browse([early]).write({ x_ref: 'later note' });
    expect(await state(early)).toBe('posted');
    // the draft vendor note is still checked on any write and on posting
    await expect(quiet(env.model('x_move').browse([vcn]).write({ x_ref: 'x' }))).rejects.toThrow(/CN-ORIGIN-TYPE/);
    await expect(post('x_move', [vcn], 'th_accounting.move_post')).rejects.toThrow(/CN-ORIGIN-TYPE/);
    // a draft customer note moved before the invoice date is refused when posted (rule off while editing, on when posting)
    const late = await draftNote(inv, p, 10, 0.7, { x_date: '2026-07-10' });
    await rules.write({ active: false });
    await env.model('x_move').browse([late]).write({ x_date: '2026-07-01' });
    await rules.write({ active: true });
    await expect(post('x_move', [late], 'th_accounting.move_post')).rejects.toThrow(/CN-DATE/);
    expect(await state(late)).toBe('draft');
  });
});

const pgUrl = process.env.SAMUD_TEST_PG_URL ?? process.env.DATABASE_URL;
if (!pgUrl) console.warn('[api] skipping real-Postgres concurrent credit-note test: SAMUD_TEST_PG_URL / DATABASE_URL not set');

/** Fails (never skips) when a server URL is configured but nothing answers on its host and port within 10 s. */
async function assertReachable(url: string): Promise<void> {
  const { hostname, port } = new URL(url);
  await new Promise<void>((resolve, reject) => {
    const socket = connect({ host: hostname || 'localhost', port: Number(port || 5432) });
    const fail = (why: string) => { socket.destroy(); reject(new Error(`SAMUD_TEST_PG_URL / DATABASE_URL is set but PostgreSQL at ${hostname}:${port || 5432} is unreachable (${why})`)); };
    socket.setTimeout(10_000, () => fail('timeout'));
    socket.once('error', (err) => fail(err.message));
    socket.once('connect', () => { socket.end(); resolve(); });
  });
}

describe.skipIf(!pgUrl)('Credit note limit concurrency on real PostgreSQL (#105)', { timeout: 120_000 }, () => {
  const TENANT = `cn105pg_${Date.now().toString(36)}`;
  let engine: EngineService;
  let handle: TenantHandle;
  let companyId: number;
  let currencyId: number;
  let accounts: Record<string, number> = {};

  beforeAll(async () => {
    await assertReachable(pgUrl!);
    vi.stubEnv('SAMUD_DB', 'postgres');
    vi.stubEnv('SAMUD_PG_URL', pgUrl!);
    vi.stubEnv('SAMUD_TENANTS', TENANT);
    vi.stubEnv('SAMUD_MODULES', 'base');
    engine = new EngineService();
    const packs = new PacksService();
    handle = await engine.tenant(TENANT);
    const env = handle.env({ uid: 1 });
    [companyId] = (await env.model('res.company').search([], { limit: 1, order: 'id' })).ids as [number];
    await packs.apply(handle, async () => handle.env({ uid: 1 }), await packs.load('th_accounting'), { company: companyId });
    const [company] = await env.model('res.company').browse([companyId]).read(['currency_id']);
    currencyId = company!.currency_id as number;
    const rows = await env.model('x_account').searchRead([['x_company_id', '=', companyId]], ['x_code']);
    accounts = Object.fromEntries(rows.map((a) => [a.x_code as string, a.id as number]));
  }, 240_000);

  afterAll(async () => {
    await engine?.onApplicationShutdown();
    vi.unstubAllEnvs();
  });

  it('serializes two concurrent credit-note saves on the same invoice so only one passes', async () => {
    const env = handle.env({ uid: 1 });
    const [partnerId] = (await env.model('res.partner').create({ name: 'PG Concurrent Customer' })).ids;
    const line = (role: string, account: string, pId: number | null, amount: number) => ({
      op: 'create',
      values: {
        x_name: role, x_account_id: accounts[account], x_role: role, x_partner_id: pId ?? undefined,
        x_debit: amount > 0 ? amount : 0, x_credit: amount < 0 ? -amount : 0,
        x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: companyId, x_amount_currency: amount,
      },
    });
    const [invId] = (await env.model('x_move').create({
      x_move_type: 'out_invoice', x_company_id: companyId, x_currency_id: currencyId, x_company_currency_id: currencyId,
      x_partner_id: partnerId, x_date: '2026-07-10', x_vat_rate: 7,
      x_line_ids: [line('receivable', '1120', partnerId!, 1070), line('base', '4100', null, -1000), line('vat', '2150', null, -70)],
    })).ids;
    await new ButtonService(env).execute('x_move', [invId!], { action: 'th_accounting.move_post' });

    const notePayload = () => ({
      x_move_type: 'out_refund', x_company_id: companyId, x_currency_id: currencyId, x_company_currency_id: currencyId,
      x_partner_id: partnerId, x_date: '2026-07-20', x_vat_rate: 7, x_origin_move_id: invId, x_cn_reason: 'price_goods',
      x_line_ids: [line('receivable', '1120', partnerId!, -642), line('base', '4100', null, 600), line('vat', '2150', null, 42)],
    });
    const results = await Promise.allSettled([
      handle.env({ uid: 1 }).model('x_move').create(notePayload()),
      handle.env({ uid: 1 }).model('x_move').create(notePayload()),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(String(rejected[0]!.reason)).toMatch(/CN-LIMIT/);
  });
});
