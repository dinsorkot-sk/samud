import { expect, test, type Page } from '@playwright/test';
import { uid, useSession } from './helpers/api';
import { erpSeed, loadErpState, type ErpState } from './helpers/erp';
import { trackConsoleErrors, waitForHydration } from './helpers/ui';

/** Studio Automation as a shop owner uses it: a rule read as one sentence, tried first, then switched on. */
let st: ErpState;
test.beforeAll(() => { st = loadErpState(); });

test.use({ actionTimeout: 15_000 });

/** set SAMUD_SHOTS to a folder to keep pictures of every screen */
async function shot(page: Page, name: string): Promise<void> {
  if (process.env.SAMUD_SHOTS) await page.screenshot({ path: `${process.env.SAMUD_SHOTS}/${name}.png`, fullPage: true, animations: 'disabled' });
}
async function visit(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await waitForHydration(page);
}

test('สร้างกฎจากแบบสำเร็จ ลองกับใบขายจริง เปิดใช้ แล้วกฎทำงาน', async ({ page }) => {
  test.setTimeout(150_000);
  const errors = trackConsoleErrors(page);
  const seed = await erpSeed();
  const order = await seed.saleOrder(60, 1000);
  const name = `ตรวจออเดอร์ใหญ่ ${uid()}`;
  await useSession(page, st.token);

  await visit(page, '/studio/automation/new');
  await expect(page.getByText('ออเดอร์ใหญ่ต้องมีคนดู')).toBeVisible();
  await shot(page, 'new');
  await page.getByText('ออเดอร์ใหญ่ต้องมีคนดู').click();
  const line = page.getByTestId('rule-sentence');
  await expect(line).toContainText('50,000');
  await page.getByLabel('ชื่อกฎ').fill(name);

  // the try-out reports what would happen and stores nothing
  await page.getByRole('region', { name: 'ลองกับเอกสารจริง' }).getByLabel('เลือกเอกสาร').click();
  await page.getByPlaceholder('ค้นหา').fill(order.name);
  await page.getByRole('option', { name: order.name }).click();
  await page.getByRole('button', { name: 'ลอง', exact: true }).click();
  await expect(page.getByText('กฎนี้จะไม่ทำอะไรกับเอกสารนี้').or(page.getByText('ระบบจะทำ 1 อย่าง'))).toBeVisible();
  await shot(page, 'editor');
  expect(await seed.admin.searchRead('mail.activity', [['summary', 'ilike', order.name]], ['id'])).toHaveLength(0);

  await page.getByRole('button', { name: 'เปิดใช้งาน' }).click();
  await expect(page.getByText('เปิดใช้อยู่')).toBeVisible();

  await seed.api.button('x_sale_order', [order.orderId], 'th_sales.confirm');
  expect(await seed.admin.searchRead('mail.activity', [['summary', 'ilike', order.name]], ['id'])).toHaveLength(1);

  await visit(page, '/studio/automation');
  const row = page.locator('li[data-rule]').filter({ hasText: name });
  await expect(row).toContainText('ทำงานล่าสุด');
  await shot(page, 'list');
  await row.getByRole('button', { name: `เพิ่มเติมของ ${name}` }).click();
  await page.getByRole('menuitem', { name: 'ประวัติการทำงาน' }).click();
  await expect(page.getByText(`เฉพาะ: ${name}`)).toBeVisible();
  await expect(page.getByText(order.name).first()).toBeVisible();
  await shot(page, 'history');

  await visit(page, '/app/todos');
  const todo = page.getByRole('listitem').filter({ hasText: `ตรวจออเดอร์ ${order.name}` });
  await expect(todo).toBeVisible();
  await shot(page, 'todos');
  await todo.getByRole('button').click();
  await expect(todo).toHaveCount(0);

  // remove it again: the tenant is shared with the other specs
  await visit(page, '/studio/automation');
  await page.getByRole('button', { name: `เพิ่มเติมของ ${name}` }).click();
  await page.getByRole('menuitem', { name: 'ลบ' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'ลบ', exact: true }).click();
  await expect(page.locator('li[data-rule]').filter({ hasText: name })).toHaveCount(0);
  expect(errors).toEqual([]);
  await seed.dispose();
});

test('กฎของระบบปิดไม่ได้จนกว่าจะยืนยัน', async ({ page }) => {
  await useSession(page, st.token);
  await visit(page, '/studio/automation?tab=system');
  const row = page.locator('li[data-rule="th_sales.guard_posted"], li[data-rule^="th_accounting."]').first();
  await expect(row).toBeVisible();
  await shot(page, 'system');
  const flip = row.getByRole('switch');
  await expect(flip).toBeChecked();
  await flip.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('button', { name: 'ปิดกฎนี้' })).toBeDisabled();
  await dialog.getByRole('checkbox').click();
  await expect(dialog.getByRole('button', { name: 'ปิดกฎนี้' })).toBeEnabled();
  await shot(page, 'system-off');
  await dialog.getByRole('button', { name: 'ยกเลิก' }).click();
  await expect(flip).toBeChecked();
});

test('ทุกหน้าใช้ได้บนจอมือถือโดยไม่ล้นขอบ', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await useSession(page, st.token);
  const pages = { list: '/studio/automation', system: '/studio/automation?tab=system', new: '/studio/automation/new', editor: '/studio/automation/draft?template=overdue_invoice', todos: '/app/todos' };
  for (const [key, path] of Object.entries(pages)) {
    await visit(page, path);
    if (key === 'editor') await expect(page.getByTestId('rule-sentence')).toBeVisible();
    else await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.locator('main .animate-pulse')).toHaveCount(0);
    await shot(page, `phone-${key}`);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), key).toBeLessThanOrEqual(1);
  }
});

test('พนักงานทั่วไปเห็นงานของตัวเอง แต่เปิดหน้ากฎไม่ได้', async ({ page }) => {
  await useSession(page, st.salesUser.token);
  await visit(page, '/app/todos');
  await expect(page.getByRole('heading', { name: 'งานที่ต้องทำ' })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.goto('/studio/automation');
  await expect(page.getByRole('link', { name: 'สร้างกฎใหม่' })).toHaveCount(0);
});
