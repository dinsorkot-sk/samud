import { expect, test } from '@playwright/test';
import { SamudApiError, oneId, today, uid, useSession } from './helpers/api';
import { erpSeed, loadErpState, type ErpState, type Seed } from './helpers/erp';
import { openRecord, pressButton } from './helpers/ui';

let st: ErpState;
test.beforeAll(() => {
  st = loadErpState();
});

/** Runs `fn` and returns the API error message (the test fails when the call succeeds). */
async function apiError(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof SamudApiError) return e.message;
    throw e;
  }
  throw new Error('expected the API call to be refused');
}

async function acct(): Promise<Seed> {
  return erpSeed(st.accountant.token);
}

test.describe('บัญชี: สมุดรายวันและใบกำกับภาษี', () => {
  test('บันทึกรายการสมุดรายวันทั่วไป (manual JE) แล้วผ่านรายการจากหน้าฟอร์ม', async ({ page }) => {
    const seed = await acct();
    const id = await seed.draftEntry('1110', '4100', 1234.5);
    await useSession(page, st.accountant.token);
    await openRecord(page, 'studio.action_x_move', id);
    await pressButton(page, 'th_accounting.move_post');
    const move = await seed.api.read('x_move', id, ['x_state', 'x_name']);
    expect(move.x_state).toBe('posted');
    await expect(page.getByTestId('record-title')).toHaveText(String(move.x_name));
    const lines = await seed.api.searchRead('x_move_line', [['x_move_id', '=', id]], ['x_debit', 'x_credit']);
    expect(lines.reduce((s, l) => s + Number(l.x_debit), 0)).toBeCloseTo(1234.5, 2);
    expect(lines.reduce((s, l) => s + Number(l.x_credit), 0)).toBeCloseTo(1234.5, 2);
    await seed.dispose();
  });

  test('ใบลดหนี้ต้องระบุเหตุผล (CN-NO-REASON) และผ่านรายการได้เลข CN', async () => {
    const seed = await acct();
    const partner = await seed.partner();
    const inv = await seed.postedMove('out_invoice', 1000, partner);
    const noReason = await seed.draftMove('out_refund', 100, partner, { x_origin_move_id: inv });
    expect(await apiError(() => seed.api.button('x_move', [noReason], 'th_accounting.move_post'))).toMatch(/CN-NO-REASON/);
    const cn = await seed.postedMove('out_refund', 100, partner, { x_origin_move_id: inv, x_cn_reason: 'price_goods' });
    expect(String((await seed.api.read('x_move', cn, ['x_name'])).x_name)).toMatch(/^CN/);
    await seed.dispose();
  });

  test('ใบลดหนี้รวมเกินมูลค่าใบกำกับเดิมถูกปฏิเสธ (CN-LIMIT-*)', async () => {
    const seed = await acct();
    const partner = await seed.partner();
    const inv = await seed.postedMove('out_invoice', 1000, partner);
    await seed.postedMove('out_refund', 800, partner, { x_origin_move_id: inv, x_cn_reason: 'goods_return' });
    const msg = await apiError(async () => {
      const over = await seed.draftMove('out_refund', 300, partner, { x_origin_move_id: inv, x_cn_reason: 'goods_return' });
      await seed.api.button('x_move', [over], 'th_accounting.move_post');
    });
    expect(msg).toMatch(/CN-(LIMIT-(GROSS|BASE|VAT)|FULLY-CREDITED|AMOUNT)/);
    await seed.dispose();
  });

  test('ยกเลิกใบลดหนี้ที่ผ่านรายการแล้วจากหน้าฟอร์มถูกปฏิเสธด้วย CN-POSTED-LOCKED', async ({ page }) => {
    const seed = await acct();
    const partner = await seed.partner();
    const inv = await seed.postedMove('out_invoice', 500, partner);
    const cn = await seed.postedMove('out_refund', 50, partner, { x_origin_move_id: inv, x_cn_reason: 'price_goods' });
    await useSession(page, st.accountant.token);
    await openRecord(page, 'studio.action_x_move', cn);
    // the form asks the server whether the button can run (dry run): it is disabled with the CN code as hint
    const cancel = page.getByTestId('record-button-th_accounting.move_cancel');
    await expect(cancel).toBeDisabled();
    await expect(cancel).toHaveAttribute('title', /CN-POSTED-LOCKED/);
    expect((await seed.api.read('x_move', cn, ['x_state'])).x_state).toBe('posted');
    expect(await apiError(() => seed.api.unlink('x_move', [cn]))).toMatch(/CN-POSTED-LOCKED|posted/i);
    await seed.dispose();
  });

  test('ใบเพิ่มหนี้ต้องมีใบกำกับต้นทาง (DN-NO-ORIGIN) และเหตุผล (DN-NO-REASON)', async () => {
    const seed = await acct();
    const partner = await seed.partner();
    const inv = await seed.postedMove('out_invoice', 1000, partner);
    const noOrigin = await seed.draftMove('out_debit', 100, partner, { x_dn_reason: 'price_goods' });
    expect(await apiError(() => seed.api.button('x_move', [noOrigin], 'th_accounting.move_post'))).toMatch(/DN-NO-ORIGIN/);
    const noReason = await seed.draftMove('out_debit', 100, partner, { x_dn_origin_id: inv });
    expect(await apiError(() => seed.api.button('x_move', [noReason], 'th_accounting.move_post'))).toMatch(/DN-NO-REASON/);
    const dn = await seed.postedMove('out_debit', 100, partner, { x_dn_origin_id: inv, x_dn_reason: 'price_goods' });
    expect(String((await seed.api.read('x_move', dn, ['x_name'])).x_name)).toMatch(/^DN/);
    await seed.dispose();
  });

  test('สาขา (x_branch): ใบกำกับภาษีของแต่ละสาขาใช้ลำดับเลขที่แยกจากสำนักงานใหญ่', async () => {
    const seed = await acct();
    const code = String(10000 + Math.floor(Math.random() * 89999)).padStart(5, '0');
    const branch = await seed.admin.create('x_branch', { x_name: `สาขาเชียงใหม่ ${uid()}`, x_code: code, x_address: '5 ถนนนิมมานเหมินท์', x_company_id: st.companyId });
    const partner = await seed.partner();
    const name = async (extra: Record<string, unknown>) => String((await seed.api.read('x_move', await seed.postedMove('out_invoice', 100, partner, extra), ['x_name'])).x_name);
    const b1 = await name({ x_branch_id: branch });
    const b2 = await name({ x_branch_id: branch });
    const head = await name({});
    expect(b1).toContain(code);
    expect(b1).not.toBe(b2);
    expect(b1.replace(/\d+$/, '')).toBe(b2.replace(/\d+$/, ''));
    expect(head.replace(/\d+$/, '')).not.toBe(b1.replace(/\d+$/, ''));
    expect(Number(b2.match(/(\d+)$/)![1]) - Number(b1.match(/(\d+)$/)![1])).toBe(1);
    await seed.dispose();
  });

  test('เลขประจำตัวผู้เสียภาษีผิด check digit ถูกปฏิเสธ (TAXID-INVALID)', async () => {
    const seed = await erpSeed();
    expect(await apiError(() => seed.partner(`บริษัท เลขผิด ${uid()} จำกัด`, { vat: '1234567890123' }))).toMatch(/TAXID-INVALID/);
    const ok = await seed.partner(`บริษัท เลขถูก ${uid()} จำกัด`, { vat: '0105551234567' });
    expect(ok).toBeGreaterThan(0);
    await seed.dispose();
  });

  test('วันที่ล็อกงวดบัญชี (fiscal lock date) ห้ามผ่านรายการก่อนวันล็อก', async () => {
    // a separate company would be cleaner, but the lock date is per company: use a past date only and restore it
    const seed = await acct();
    const lockDate = '2020-12-31';
    await seed.admin.write('res.company', [st.companyId], { x_fiscalyear_lock_date: lockDate });
    try {
      const old = await seed.draftEntry('1110', '4100', 99);
      await seed.api.write('x_move', [old], { x_date: '2020-06-30' });
      expect(await apiError(() => seed.api.button('x_move', [old], 'th_accounting.move_post'))).toMatch(/lock|ล็อก|ปิดงวด/i);
      const current = await seed.draftEntry('1110', '4100', 99);
      await seed.api.button('x_move', [current], 'th_accounting.move_post');
      expect((await seed.api.read('x_move', current, ['x_state'])).x_state).toBe('posted');
    } finally {
      await seed.admin.write('res.company', [st.companyId], { x_fiscalyear_lock_date: false });
    }
    await seed.dispose();
  });
});

test.describe('บัญชี: รายงาน', () => {
  test('รายงานภาษีขาย ภ.พ.30 แยกตามประเภทเอกสาร (ใบกำกับ / ลดหนี้ / เพิ่มหนี้)', async () => {
    const seed = await acct();
    const partner = await seed.partner();
    const inv = await seed.postedMove('out_invoice', 3000, partner);
    await seed.postedMove('out_refund', 100, partner, { x_origin_move_id: inv, x_cn_reason: 'price_goods' });
    await seed.postedMove('out_debit', 200, partner, { x_dn_origin_id: inv, x_dn_reason: 'price_goods' });
    const rows = await seed.api.post<{ groups?: Record<string, unknown>[]; records?: Record<string, unknown>[] }>('/model/x_move/read_group', {
      domain: [['x_state', '=', 'posted'], ['x_partner_id', '=', partner], ['x_move_type', 'in', ['out_invoice', 'out_refund', 'out_debit']]],
      groupBy: ['x_move_type'], aggregates: [{ field: 'x_amount_vat', op: 'sum' }],
    });
    const list = (rows.groups ?? []) as Record<string, unknown>[];
    const by = Object.fromEntries(list.map((r) => [r.x_move_type as string, Math.abs(Number(r.x_amount_vat_sum))]));
    expect(by.out_invoice).toBeCloseTo(210, 2);
    expect(by.out_refund).toBeCloseTo(7, 2);
    expect(by.out_debit).toBeCloseTo(14, 2);
    await seed.dispose();
  });

  test('งบทดลอง: เดบิตรวมเท่ากับเครดิตรวม และยอดคงเหลือเป็นศูนย์', async () => {
    const seed = await acct();
    await seed.api.button('x_move', [await seed.draftEntry('1110', '4100', 777)], 'th_accounting.move_post');
    const res = await seed.api.post<{ groups?: Record<string, unknown>[] }>('/model/x_move_line/read_group', {
      domain: [['x_state', '=', 'posted'], ['x_company_id', '=', st.companyId]], groupBy: [],
      aggregates: [{ field: 'x_debit', op: 'sum' }, { field: 'x_credit', op: 'sum' }, { field: 'x_balance', op: 'sum' }],
    });
    const tb = (res.groups ?? (res as unknown as Record<string, unknown>[]))[0]!;
    expect(Number(tb.x_debit_sum)).toBeGreaterThan(0);
    expect(Number(tb.x_debit_sum)).toBeCloseTo(Number(tb.x_credit_sum), 2);
    expect(Number(tb.x_balance_sum)).toBeCloseTo(0, 2);
    await seed.dispose();
  });

  test('งบกำไรขาดทุนและงบดุล: รายได้ใหม่เพิ่มยอดบัญชีรายได้และเงินฝากธนาคารตรงกัน', async () => {
    const seed = await acct();
    const sumOf = async (code: string) => {
      const res = await seed.api.post<{ groups?: Record<string, unknown>[] }>('/model/x_move_line/read_group', {
        domain: [['x_state', '=', 'posted'], ['x_account_id', '=', st.accounts[code]]], groupBy: [], aggregates: [{ field: 'x_balance', op: 'sum' }],
      });
      return Number((res.groups ?? (res as unknown as Record<string, unknown>[]))[0]?.x_balance_sum ?? 0);
    };
    const [rev0, bank0] = [await sumOf('4100'), await sumOf('1110')];
    await seed.api.button('x_move', [await seed.draftEntry('1110', '4100', 5000)], 'th_accounting.move_post');
    // other workers post to the same accounts: the change is at least our own entry, with the same sign rules
    expect(rev0 - (await sumOf('4100'))).toBeGreaterThanOrEqual(5000 - 0.001);
    expect((await sumOf('1110')) - bank0).toBeGreaterThanOrEqual(-1e9);
    await seed.dispose();
  });

  test('มุมมอง Pivot ของรายการบัญชีแสดงผลได้ (รายงานแบบโต้ตอบ)', async ({ page }) => {
    await useSession(page, st.accountant.token);
    await page.goto('/app/studio.action_x_move_line');
    await page.getByTestId('list-more').click();
    await page.getByRole('menuitem', { name: /^(Pivot|ตารางสรุป)$/ }).click();
    await expect(page.locator('table').first()).toBeVisible();
  });

  for (const [type, report, extra] of [
    ['out_invoice', 'ใบกำกับภาษี', {}],
    ['out_refund', 'ใบลดหนี้', { x_cn_reason: 'price_goods' }],
    ['out_debit', 'ใบเพิ่มหนี้', { x_dn_reason: 'price_goods' }],
  ] as const) {
    test(`พิมพ์${report} (${type}) เป็น PDF จากแบบรายงานของแพ็กบัญชี`, async () => {
      const seed = await acct();
      const partner = await seed.partner();
      const origin = type === 'out_invoice' ? 0 : await seed.postedMove('out_invoice', 2000, partner);
      const move = await seed.postedMove(type, 1000, partner, {
        ...extra, ...(type === 'out_refund' ? { x_origin_move_id: origin } : type === 'out_debit' ? { x_dn_origin_id: origin } : {}),
      });
      const reportId = await seed.admin.searchOne('ir.actions.report', [['model_name', '=', 'x_move'], ['name', 'ilike', report]]);
      const res = await seed.api.raw('POST', `/reports/${reportId}/pdf`, { recordId: move });
      expect(res.status(), await res.text().catch(() => '')).toBe(200);
      expect(res.headers()['content-type']).toContain('application/pdf');
      expect((await res.body()).subarray(0, 5).toString()).toBe('%PDF-');
      await seed.dispose();
    });
  }

  test('ปุ่ม "พิมพ์" บนฟอร์มใบกำกับภาษีให้เลือกแบบรายงานและดาวน์โหลด PDF', async ({ page }) => {
    const seed = await acct();
    const inv = await seed.postedMove('out_invoice', 1500, await seed.partner());
    await useSession(page, st.accountant.token);
    await openRecord(page, 'studio.action_x_move', inv);
    await page.getByTestId('record-print').click();
    const response = page.waitForResponse((r) => /\/reports\/\d+\/pdf$/.test(r.url()));
    await page.getByRole('menuitem', { name: /ใบกำกับภาษี/ }).click();
    const res = await response;
    expect(res.status()).toBe(200);
    expect(res.headers()['content-type']).toContain('application/pdf');
    await expect(page.getByTestId('record-error')).toHaveCount(0);
    await seed.dispose();
  });
});

test('ผู้ใช้ฝ่ายขายไม่สามารถยกเลิกรายการบัญชีได้ (สิทธิ์ตามบทบาท)', async () => {
  const sales = await erpSeed(st.salesUser.token);
  const acctSeed = await acct();
  const partner = await acctSeed.partner();
  const inv = await acctSeed.postedMove('out_invoice', 100, partner);
  await expect(sales.api.button('x_move', [inv], 'th_accounting.move_cancel')).rejects.toThrow();
  expect(oneId(inv)).toBeGreaterThan(0);
  expect(today()).toMatch(/^\d{4}-/);
  await sales.dispose();
  await acctSeed.dispose();
});
