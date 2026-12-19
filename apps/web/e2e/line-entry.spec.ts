import { expect, test } from '@playwright/test';
import { useSession } from './helpers/api';
import { erpSeed, loadErpState, type ErpState } from './helpers/erp';
import { openRecord } from './helpers/ui';

/** Line entry (PR B): live totals computed by the server, Tab adds a line, errors under the field with focus. */

let st: ErpState;
test.beforeAll(() => {
  st = loadErpState();
});

test.describe('การคีย์เอกสาร: ตารางรายการ ยอดรวม และ error ใต้ช่อง', () => {
  test('ยอดก่อนภาษี / VAT / สุทธิ อัปเดตทันทีเมื่อแก้จำนวน โดยยังไม่บันทึก', async ({ page }) => {
    const seed = await erpSeed(st.salesUser.token);
    const so = await seed.saleOrder(2, 1000);
    await useSession(page, st.salesUser.token);
    await openRecord(page, 'studio.action_x_sale_order', so.orderId);

    const summary = page.getByTestId('lines-summary');
    await expect(summary.locator('[data-total="x_amount_untaxed"]')).toContainText('2,000.00');
    await expect(summary.locator('[data-total="x_amount_tax"]')).toContainText('140.00');
    await expect(summary.locator('[data-total="x_amount_total"]')).toContainText('2,140.00');

    const qty = page.locator('table [data-cell$=":x_qty"] input').first();
    await qty.fill('3');
    await qty.press('Tab');
    await expect(summary.locator('[data-total="x_amount_total"]')).toContainText('3,210.00', { timeout: 15_000 });
    await expect(summary.locator('[data-total="x_amount_tax"]')).toContainText('210.00');

    // nothing was saved by the preview
    const order = await seed.api.read('x_sale_order', so.orderId, ['x_amount_total']);
    expect(Number(order.x_amount_total)).toBeCloseTo(2140, 2);
    await seed.dispose();
  });

  test('กด Tab ที่ช่องสุดท้ายของแถวสุดท้ายแล้วได้แถวใหม่ พร้อมเคอร์เซอร์อยู่ช่องแรก', async ({ page }) => {
    const seed = await erpSeed(st.salesUser.token);
    const so = await seed.saleOrder(1, 500);
    await useSession(page, st.salesUser.token);
    await openRecord(page, 'studio.action_x_sale_order', so.orderId);

    const rows = page.locator('table tbody tr:has([data-cell])');
    await expect(rows).toHaveCount(1);
    const editable = rows.last().locator('[data-cell]:has(input:not([disabled]))');
    await editable.last().locator('input').first().focus();
    await page.keyboard.press('Tab');
    await expect(rows).toHaveCount(2);
    const firstCell = rows.last().locator('[data-cell]:has(input:not([disabled]))').first();
    await expect(firstCell.locator('input').first()).toBeFocused();
    await seed.dispose();
  });

  test('บันทึกโดยไม่ได้เลือกลูกค้า: error ใต้ช่องลูกค้าและโฟกัสไปที่ช่องนั้น', async ({ page }) => {
    await useSession(page, st.salesUser.token);
    await page.goto('/app/studio.action_x_sale_order/new');
    await expect(page.getByText(/กำลังโหลดแบบฟอร์ม|Loading form/)).toHaveCount(0, { timeout: 30_000 });
    await page.getByRole('button', { name: 'สร้าง', exact: true }).click();

    const partner = page.locator('[data-field="x_partner_id"]');
    await expect(partner.getByText('กรุณากรอกช่องนี้')).toBeVisible();
    await expect(partner.locator('input').first()).toBeFocused();
    await expect(page.getByTestId('record-error')).toContainText('กรุณากรอก');
  });
});
