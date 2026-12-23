import { expect, test } from '@playwright/test';
import { oneId, useSession } from './helpers/api';
import { erpSeed, loadErpState, type ErpState } from './helpers/erp';
import { openRecord, pressButton } from './helpers/ui';

let st: ErpState;
test.beforeAll(() => {
  st = loadErpState();
});

test.describe('การขาย: ใบเสนอราคา -> ยืนยัน -> ส่งของ -> ใบกำกับภาษี -> รับชำระ', () => {
  test('พนักงานขายยืนยันใบเสนอราคาและระบบสร้างใบส่งของ', async ({ page }) => {
    const seed = await erpSeed(st.salesUser.token);
    const so = await seed.saleOrder(2, 1000);
    await useSession(page, st.salesUser.token);
    await openRecord(page, 'studio.action_x_sale_order', so.orderId);
    await expect(page.getByTestId('record-title')).toHaveText(so.name);
    await pressButton(page, 'th_sales.confirm');
    const order = await seed.api.read('x_sale_order', so.orderId, ['x_state', 'x_delivery_id', 'x_amount_total']);
    expect(order.x_state).toBe('sale');
    expect(Number(order.x_amount_total)).toBeCloseTo(2140, 2);
    expect(oneId(order.x_delivery_id)).toBeTruthy();
    await seed.dispose();
  });

  test('ตรวจรับส่งของ แล้วออกใบแจ้งหนี้และผ่านรายการ: ได้เลข INV, VAT 7% และรายการบัญชี (#168)', async ({ page }) => {
    const seed = await erpSeed(st.salesUser.token);
    const so = await seed.saleOrder(2, 1000);
    await seed.api.button('x_sale_order', [so.orderId], 'th_sales.confirm');
    const deliveryId = oneId((await seed.api.read('x_sale_order', so.orderId, ['x_delivery_id'])).x_delivery_id);
    await useSession(page, st.salesUser.token);

    await openRecord(page, 'studio.action_x_sale_delivery', deliveryId);
    await pressButton(page, 'th_sales.delivery_validate');
    expect((await seed.api.read('x_sale_delivery', deliveryId, ['x_state'])).x_state).not.toBe('draft');

    await openRecord(page, 'studio.action_x_sale_order', so.orderId);
    await pressButton(page, 'th_sales.create_invoice');
    const invoiceId = oneId((await seed.api.read('x_sale_order', so.orderId, ['x_invoice_id'])).x_invoice_id);

    await openRecord(page, 'studio.action_x_sale_invoice', invoiceId);
    await pressButton(page, 'th_sales.invoice_post');
    await expect(page.getByTestId('record-title')).toHaveText(/^INV\//);
    const inv = await seed.api.read('x_sale_invoice', invoiceId, ['x_state', 'x_name', 'x_move_id', 'x_amount_total']);
    expect(inv.x_state).toBe('posted');
    expect(Number(inv.x_amount_total)).toBeCloseTo(2140, 2);

    const acct = await erpSeed(st.accountant.token);
    const moveId = oneId(inv.x_move_id);
    const move = await acct.api.read('x_move', moveId, ['x_name', 'x_state', 'x_move_type', 'x_amount_vat', 'x_amount_untaxed']);
    expect(move.x_state).toBe('posted');
    expect(move.x_move_type).toBe('out_invoice');
    expect(String(move.x_name)).toMatch(/^INV/);
    expect(Math.abs(Number(move.x_amount_vat))).toBeCloseTo(140, 2);
    expect(Number(move.x_amount_untaxed)).toBeCloseTo(2000, 2);
    const lines = await acct.api.searchRead('x_move_line', [['x_move_id', '=', moveId]], ['x_role', 'x_debit', 'x_credit', 'x_account_id']);
    const byRole = Object.fromEntries(lines.map((l) => [l.x_role as string, l]));
    expect(Number(byRole.receivable!.x_debit)).toBeCloseTo(2140, 2);
    expect(Number(byRole.vat!.x_credit)).toBeCloseTo(140, 2);
    expect(oneId(byRole.vat!.x_account_id)).toBe(st.accounts['2150']);

    // the accountant sees the tax invoice entry in the journal entry form with its INV number
    await useSession(page, st.accountant.token);
    await openRecord(page, 'studio.action_x_move', moveId);
    await expect(page.getByTestId('record-title')).toHaveText(String(move.x_name));
    await seed.dispose();
    await acct.dispose();
  });

  test('นักบัญชีผ่านรายการรับชำระ กระทบยอด แล้วใบแจ้งหนี้ขายเป็น "ชำระแล้ว"', async ({ page }) => {
    const sales = await erpSeed(st.salesUser.token);
    const { invoiceId, moveId, partnerId } = await sales.postedSaleInvoice(1, 500);
    const acct = await erpSeed(st.accountant.token);
    const paymentId = await acct.inboundPayment(partnerId, 535);
    await useSession(page, st.accountant.token);
    await openRecord(page, 'studio.action_x_payment', paymentId);
    await pressButton(page, 'th_accounting.payment_post');
    const pay = await acct.api.read('x_payment', paymentId, ['x_state', 'x_entry_id']);
    expect(pay.x_state).toBe('posted');
    const entryId = oneId(pay.x_entry_id);
    expect(entryId).toBeTruthy();
    const recv = async (move: number) => acct.api.searchOne('x_move_line', [['x_move_id', '=', move], ['x_role', '=', 'receivable']]);
    await acct.api.button('x_move_line', [await recv(moveId), await recv(entryId)], 'th_accounting.reconcile');
    expect((await acct.api.read('x_move', moveId, ['x_payment_status'])).x_payment_status).toBe('paid');
    // sales users do not see payment status (accounting data): check it as the administrator
    expect((await sales.admin.read('x_sale_invoice', invoiceId, ['x_payment_status'])).x_payment_status).toBe('paid');
    await sales.dispose();
    await acct.dispose();
  });

  test('ยกเลิกใบเสนอราคาที่ยังเป็นร่างได้ และปุ่มยืนยันถูกปิดหลังยกเลิก', async ({ page }) => {
    const seed = await erpSeed(st.salesUser.token);
    const so = await seed.saleOrder(1, 250);
    await useSession(page, st.salesUser.token);
    await openRecord(page, 'studio.action_x_sale_order', so.orderId);
    await pressButton(page, 'th_sales.cancel');
    expect((await seed.api.read('x_sale_order', so.orderId, ['x_state'])).x_state).toBe('cancel');
    // a step of another stage is not offered at all
    await expect(page.getByTestId('record-button-th_sales.confirm')).toHaveCount(0);
    await seed.dispose();
  });
});
