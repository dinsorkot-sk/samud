import { expect, test } from '@playwright/test';
import { oneId, today, uid, useSession } from './helpers/api';
import { erpSeed, loadErpState, type ErpState, type Seed } from './helpers/erp';
import { openRecord, pressButton } from './helpers/ui';

let st: ErpState;
test.beforeAll(() => {
  st = loadErpState();
});

async function purchaseOrder(seed: Seed, qty = 5, price = 200): Promise<number> {
  const vendor = await seed.partner(`บริษัท ผู้ขาย ${uid()} จำกัด`);
  const product = await seed.product(undefined, price);
  return seed.api.create('x_purchase_order', {
    x_name: uid('RFQ-').toUpperCase(), x_partner_id: vendor, x_currency_id: st.thb, x_company_id: st.companyId, x_date_order: today(),
    x_line_ids: [{ op: 'create', values: { x_name: 'วัตถุดิบทดสอบ', x_product_id: product, x_qty: qty, x_price_unit: price, x_tax_rate: 7, x_company_id: st.companyId } }],
  });
}

test.describe('จัดซื้อ: RFQ -> PO -> รับสินค้า -> ใบแจ้งหนี้ผู้ขาย -> จ่ายเงิน', () => {
  test('ส่ง RFQ แล้วยืนยันเป็นใบสั่งซื้อ (PO) ผ่านหน้าฟอร์ม', async ({ page }) => {
    const seed = await erpSeed();
    const po = await purchaseOrder(seed);
    await useSession(page, st.token);
    await openRecord(page, 'studio.action_x_purchase_order', po);
    await pressButton(page, 'th_purchasing.po_send');
    expect((await seed.api.read('x_purchase_order', po, ['x_state'])).x_state).toBe('sent');
    await pressButton(page, 'th_purchasing.po_confirm');
    const rec = await seed.api.read('x_purchase_order', po, ['x_state', 'x_amount_total']);
    expect(rec.x_state).toBe('purchase');
    expect(Number(rec.x_amount_total)).toBeCloseTo(1070, 2);
    await seed.dispose();
  });

  test('รับสินค้าตาม PO ออกใบแจ้งหนี้ผู้ขาย ผ่านรายการ แล้วบันทึกจ่ายเงิน', async ({ page }) => {
    const seed = await erpSeed();
    const po = await purchaseOrder(seed, 3, 100);
    await seed.api.button('x_purchase_order', [po], 'th_purchasing.po_confirm');
    await useSession(page, st.token);
    // confirming the PO creates its draft receipt (Create Receipt is then blocked: a draft receipt exists)
    await openRecord(page, 'studio.action_x_purchase_order', po);
    await expect(page.getByTestId('record-button-th_purchasing.request_receipt')).toBeDisabled();
    const receiptIds = (await seed.api.read('x_purchase_order', po, ['x_receipt_ids'])).x_receipt_ids as number[];
    const receiptId = receiptIds[0]!;
    expect(receiptId).toBeTruthy();
    await openRecord(page, 'studio.action_x_purchase_receipt', receiptId);
    await pressButton(page, 'th_purchasing.receipt_validate');
    expect((await seed.api.read('x_purchase_receipt', receiptId, ['x_state'])).x_state).not.toBe('draft');

    await openRecord(page, 'studio.action_x_purchase_order', po);
    await pressButton(page, 'th_purchasing.create_bill');
    const billId = oneId((await seed.api.read('x_purchase_order', po, ['x_bill_id'])).x_bill_id);
    expect(billId).toBeTruthy();
    await openRecord(page, 'studio.action_x_purchase_bill', billId);
    await pressButton(page, 'th_purchasing.bill_post');
    const bill = await seed.api.read('x_purchase_bill', billId, ['x_state', 'x_amount_total', 'x_partner_id', 'x_gl_move_id']);
    expect(bill.x_state).toBe('posted');
    expect(Number(bill.x_amount_total)).toBeCloseTo(321, 2);

    const pay = await seed.api.create('x_payment', {
      x_payment_type: 'outbound', x_company_id: st.companyId, x_currency_id: st.thb, x_company_currency_id: st.thb,
      x_partner_id: oneId(bill.x_partner_id), x_date: today(), x_amount: 321,
      x_bank_account_id: st.accounts['1110'], x_receivable_id: st.accounts['2110'] ?? st.accounts['2100'],
    });
    await openRecord(page, 'studio.action_x_payment', pay);
    await pressButton(page, 'th_accounting.payment_post');
    expect((await seed.api.read('x_payment', pay, ['x_state'])).x_state).toBe('posted');
    await seed.dispose();
  });
});

test.describe('คลังสินค้า: เลขที่เอกสารโอนย้ายแยกตามประเภท', () => {
  async function picking(seed: Seed, type: string, from: string, to: string, product: number, qty: number): Promise<number> {
    const src = await seed.api.searchOne('x_stock_location', [['x_usage', '=', from]]);
    const dest = await seed.api.searchOne('x_stock_location', [['x_usage', '=', to]]);
    return seed.api.create('x_stock_picking', {
      x_picking_type: type, x_location_id: src, x_location_dest_id: dest, x_company_id: st.companyId, x_scheduled_date: today(),
      x_move_ids: [{ op: 'create', values: { x_name: 'สินค้าทดสอบ', x_product_id: product, x_qty: qty, x_uom_id: st.uom, x_price_unit: 100, x_location_id: src, x_location_dest_id: dest, x_company_id: st.companyId } }],
    });
  }
  const number = async (seed: Seed, id: number) => String((await seed.api.read('x_stock_picking', id, ['x_number'])).x_number ?? '');

  test('ใบรับสินค้าได้เลขที่ต่อเนื่องไม่ซ้ำเมื่อตรวจรับ (validate) จากหน้าฟอร์ม', async ({ page }) => {
    const seed = await erpSeed();
    const product = await seed.product();
    const a = await picking(seed, 'incoming', 'supplier', 'internal', product, 3);
    const b = await picking(seed, 'incoming', 'supplier', 'internal', product, 4);
    await useSession(page, st.token);
    for (const id of [a, b]) {
      await openRecord(page, 'studio.action_x_stock_picking', id);
      await pressButton(page, 'th_inventory.picking_validate');
    }
    const [na, nb] = [await number(seed, a), await number(seed, b)];
    expect(na).toMatch(/\d+$/);
    expect(na).not.toBe(nb);
    expect(na.replace(/\d+$/, '')).toBe(nb.replace(/\d+$/, ''));
    await seed.dispose();
  });

  test('ใบโอนย้ายภายในใช้ลำดับเลขที่แยกจากใบรับสินค้า', async () => {
    const seed = await erpSeed();
    const product = await seed.product();
    const receipt = await picking(seed, 'incoming', 'supplier', 'internal', product, 5);
    await seed.api.button('x_stock_picking', [receipt], 'th_inventory.picking_validate');
    const internal = await picking(seed, 'internal', 'internal', 'internal', product, 1);
    await seed.api.button('x_stock_picking', [internal], 'th_inventory.picking_validate');
    const [inNo, intNo] = [await number(seed, receipt), await number(seed, internal)];
    expect(intNo).toMatch(/\d+$/);
    expect(inNo.replace(/\d+$/, '')).not.toBe(intNo.replace(/\d+$/, ''));
    await seed.dispose();
  });
});

test.describe('CRM pipeline', () => {
  test('สร้างลีด แปลงเป็นโอกาสขาย และปิดการขาย (Won) จากหน้าฟอร์ม', async ({ page }) => {
    const seed = await erpSeed();
    const stage = await seed.api.searchRead('x_crm_stage', [['x_is_won', '=', false], ['x_is_lost', '=', false]], ['id'], { limit: 1, order: 'x_sequence' });
    const lead = await seed.api.create('x_crm_lead', {
      x_name: `ลีด ระบบ ERP ${uid()}`, x_type: 'lead', x_stage_id: stage[0]!.id, x_expected_revenue: 150000, x_probability: 40,
      x_email: 'buyer@example.co.th', x_phone: '021234567', x_source: 'website', x_company_id: st.companyId,
    });
    await useSession(page, st.token);
    await openRecord(page, 'studio.action_x_crm_lead', lead);
    await pressButton(page, 'th_crm.convert_to_opportunity');
    expect((await seed.api.read('x_crm_lead', lead, ['x_type'])).x_type).toBe('opportunity');
    await pressButton(page, 'th_crm.mark_won');
    const won = await seed.api.read('x_crm_lead', lead, ['x_stage_id']);
    const wonStage = await seed.api.read('x_crm_stage', oneId(won.x_stage_id), ['x_is_won']);
    expect(wonStage.x_is_won).toBe(true);
    await seed.dispose();
  });

  test('โอกาสขายสร้างใบเสนอราคาได้ และ Mark Lost ย้ายไปสเตจแพ้', async ({ page }) => {
    const seed = await erpSeed();
    const partner = await seed.partner();
    const stage = await seed.api.searchRead('x_crm_stage', [['x_is_won', '=', false], ['x_is_lost', '=', false]], ['id'], { limit: 1 });
    const lead = await seed.api.create('x_crm_lead', {
      x_name: `โอกาส ${uid()}`, x_type: 'opportunity', x_partner_id: partner, x_stage_id: stage[0]!.id, x_expected_revenue: 50000, x_company_id: st.companyId,
    });
    await useSession(page, st.token);
    await openRecord(page, 'studio.action_x_crm_lead', lead);
    await pressButton(page, 'th_crm.create_quotation');
    expect(oneId((await seed.api.read('x_crm_lead', lead, ['x_quotation_id'])).x_quotation_id)).toBeTruthy();
    const lead2 = await seed.api.create('x_crm_lead', { x_name: `แพ้ ${uid()}`, x_type: 'opportunity', x_stage_id: stage[0]!.id, x_company_id: st.companyId });
    await openRecord(page, 'studio.action_x_crm_lead', lead2);
    await pressButton(page, 'th_crm.mark_lost');
    const lost = await seed.api.read('x_crm_stage', oneId((await seed.api.read('x_crm_lead', lead2, ['x_stage_id'])).x_stage_id), ['x_is_lost']);
    expect(lost.x_is_lost).toBe(true);
    await seed.dispose();
  });
});
