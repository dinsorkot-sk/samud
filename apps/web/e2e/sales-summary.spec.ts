import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';

/** The menu exactly as the wholesale pack ships it, over a small set of mocked totals. */
const pack = JSON.parse(readFileSync(new URL('../../api/packs/th-wholesale-delivery.json', import.meta.url), 'utf8')) as {
  steps: Array<{ menu?: { id: string; name: string; model: string; context?: Record<string, unknown> } }>;
};
const menu = pack.steps.find((step) => step.menu?.id === 'sales_summary')!.menu!;
const ACTION = 'pack_th_wholesale_delivery.action_sales_summary';

interface GroupRequest { context?: { companyIds?: number[] }; domain: unknown[]; groupBy: string[]; limit: number; offset: number }
interface Mock { denyProducts?: boolean; fail?: boolean; empty?: boolean; companies?: number[]; slow?: boolean; customers?: number; requests: GroupRequest[] }

function groupsFor(model: string, body: GroupRequest, mock: Mock): unknown[] {
  if (mock.empty) return [];
  const by = body.groupBy[0]!;
  const factor = body.context?.companyIds?.[0] === 2 ? 10 : 1;
  if (model === 'x_sale_invoice') return [{ x_currency_id: 1, __count: 3 }, { x_currency_id: null, __count: 1 }];
  if (model === 'x_sale_invoice_line') return [{ x_product_id: 5, __count: 2, x_qty_sum: 12.5, x_total_sum: 1500 }];
  const bills = JSON.stringify(body.domain).includes('["x_move_type","=","out_invoice"]');
  if (by === 'x_date') {
    return bills
      ? [{ x_date: '2026-12-01', __count: 3, x_move_id_count_distinct: 2 }]
      : [{ x_date: '2026-12-01', __count: 2, x_balance_sum: 1500 * factor, x_residual_sum: 400 * factor }, { x_date: '2026-12-02', __count: 1, x_balance_sum: -100, x_residual_sum: 0 }];
  }
  return Array.from({ length: mock.customers ?? 2 }, (_, i) => ({ x_partner_id: i + 1, __count: 1, ...(bills ? { x_move_id_count_distinct: 1 } : { x_balance_sum: i === 0 ? 100 : 1300, x_residual_sum: 0 }) }))
    .slice(body.offset, body.offset + body.limit);
}

async function open(page: Page, mock: Mock): Promise<void> {
  const base = process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:3000';
  await page.context().addCookies([{ name: 'samud_locale', value: 'th', url: base }]);
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace(/^\/api/, '');
    const json = (status: number, data: unknown) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });
    if (path === '/bus') return route.fulfill({ status: 200, headers: { 'Content-Type': 'text/event-stream' }, body: 'event: bus.ready\ndata: {}\n\n' });
    if (path === '/auth/login') return json(200, { tokenType: 'Bearer', accessToken: 'e2e-token', expiresAt: new Date(Date.now() + 3600_000).toISOString() });
    if (path === '/auth/me') return json(200, { uid: 10, name: 'Owner', groups: ['base.group_user', 'th_wholesale_delivery.owner'], companyId: 1, companyIds: mock.companies ?? [1], plan: 'pro' });
    if (path === '/ui/menus') return json(200, { menus: [{ xmlId: 'm', name: menu.name, action: ACTION, sequence: 1, slug: 'm', children: [] }] });
    if (path === `/ui/action/${ACTION}`) {
      return json(200, { xmlId: ACTION, type: 'ir.actions.act_window', name: menu.name, model: menu.model, context: menu.context, viewTypes: ['list', 'form'], access: { create: true, write: true, unlink: false } });
    }
    const read = /^\/model\/([^/]+)\/(read_group|read)$/.exec(path);
    if (read?.[2] === 'read_group') {
      const body = request.postDataJSON() as GroupRequest;
      mock.requests.push(body);
      if (mock.slow && body.context?.companyIds?.[0] === 1) await new Promise((resolve) => setTimeout(resolve, 1500));
      if (mock.fail) return json(500, { message: 'boom' });
      if (mock.denyProducts && read[1] === 'x_sale_invoice_line') return json(403, { statusCode: 403, message: 'Access denied' });
      return json(200, { groups: groupsFor(read[1]!, body, mock) });
    }
    if (read?.[2] === 'read') {
      const { ids } = request.postDataJSON() as { ids: number[] };
      const names: Record<string, string> = { x_product: 'หมูสามชั้น' };
      if (read[1] === 'res.company') return json(200, { records: ids.map((id) => ({ id, name: ['', 'บริษัท ทดสอบ', 'บริษัท สอง'][id], display_name: ['', 'บริษัท ทดสอบ', 'บริษัท สอง'][id] })) });
      return json(200, { records: ids.map((id) => ({ id, name: names[read[1]!] ?? `ร้าน ${id}`, display_name: names[read[1]!] ?? `ร้าน ${id}` })) });
    }
    return json(200, {});
  });
  await page.goto(`/login?redirect=${encodeURIComponent(`/app/${ACTION}`)}`, { waitUntil: 'networkidle' });
  await page.getByLabel(/^Login$/i).fill('owner@samud.test');
  await page.getByRole('textbox', { name: /Password/i }).fill('OwnerPass123!');
  await page.getByRole('button', { name: /Sign in|Log in|Continue/i }).click();
  await page.waitForURL((url) => url.pathname === `/app/${ACTION}`, { waitUntil: 'domcontentloaded' });
}

const total = (page: Page) => page.getByTestId('summary-body').getByTestId('summary-total');

test.describe('Sales summary page', () => {
  test('totals per day, customer and product agree, and a credit note lowers its day', async ({ page }) => {
    const mock: Mock = { requests: [] };
    await open(page, mock);
    await expect(page.getByRole('heading', { name: 'สรุปยอดขาย' })).toBeVisible();
    await expect(total(page)).toHaveText(/รวม\s*2\s*1,400\.00\s*1,000\.00\s*400\.00/);
    await expect(page.getByRole('row', { name: /2 ธ\.ค\. 2569/ })).toContainText('-100.00');
    await expect(page.getByRole('link', { name: 'สร้างรายการใหม่' })).toHaveCount(0);
    await expect(page.getByText('มากกว่าหนึ่งสกุลเงิน')).toHaveCount(0);

    await page.getByRole('tab', { name: 'ลูกค้า' }).click();
    await expect(page.getByTestId('summary-body').getByRole('row').nth(1)).toContainText('ร้าน 2');
    await expect(total(page)).toContainText('1,400.00');
    await page.getByRole('tab', { name: 'สินค้า' }).click();
    await expect(page.getByRole('row', { name: /หมูสามชั้น/ })).toContainText('12.5');
  });

  test('asks for the chosen dates, and refuses dates in the wrong order', async ({ page }) => {
    const mock: Mock = { requests: [] };
    await open(page, mock);
    await expect(total(page)).toBeVisible();
    await page.getByTestId('summary-period').click();
    await page.getByRole('option', { name: 'เลือกวันที่เอง' }).click();
    await page.getByTestId('summary-from').fill('2026-01-01');
    await page.getByTestId('summary-to').fill('2026-12-31');
    await expect(page.getByRole('row', { name: /ธันวาคม 2569/ })).toContainText('1,400.00');
    expect(mock.requests.at(-1)!.domain).toEqual(expect.arrayContaining([expect.arrayContaining(['>=', '2026-01-01']), expect.arrayContaining(['<=', '2026-12-31'])]));
    await page.getByTestId('summary-to').fill('2025-12-31');
    await expect(page.getByText('วันสิ้นสุดต้องไม่ก่อนวันเริ่ม')).toBeVisible();
    await expect(page.getByRole('button', { name: 'พิมพ์' })).toBeDisabled();
    await expect(total(page)).toHaveCount(0);
  });

  test('adds up every customer, also beyond one page of the server', async ({ page }) => {
    const mock: Mock = { requests: [], customers: 1003 };
    await open(page, mock);
    await page.getByRole('tab', { name: 'ลูกค้า' }).click();
    await expect(total(page)).toContainText('1,302,700.00');
    expect(mock.requests.some((request) => request.offset === 1000)).toBe(true);
  });

  test('prints only the table, and downloads a file Excel reads', async ({ page }) => {
    await page.addInitScript(() => { window.print = () => { document.body.dataset.printed = '1'; }; });
    await open(page, { requests: [] });
    await expect(total(page)).toBeVisible();
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: /Excel/ }).click()]);
    const csv = readFileSync((await download.path())!, 'utf8');
    expect(csv.startsWith('\uFEFFวันที่,จำนวนบิล,ยอดขายสุทธิ,ชำระแล้ว,ยอดค้างชำระ\r\n2026-12-01,2,1500,1100,400\r\n')).toBe(true);
    expect(csv).toContain('รวม,2,1400,1000,400');

    await page.getByRole('button', { name: 'พิมพ์' }).click();
    await expect(page.locator('body')).toHaveAttribute('data-printed', '1');
    await page.emulateMedia({ media: 'print' });
    await expect(page.getByTestId('summary-print')).toBeVisible();
    await expect(page.getByTestId('summary-print')).toContainText('บริษัท ทดสอบ');
    await expect(page.getByTestId('summary-body')).toBeHidden();
    await page.emulateMedia({ media: 'screen' });
    await page.evaluate(() => window.dispatchEvent(new Event('afterprint')));
    await expect(page.getByTestId('summary-print')).toHaveCount(0);
  });

  test('leaves out a tab the role may not read, and tells a failure from an empty period', async ({ page }) => {
    const mock: Mock = { requests: [], denyProducts: true };
    await open(page, mock);
    await expect(total(page)).toBeVisible();
    await expect(page.getByRole('tab', { name: 'สินค้า' })).toHaveCount(0);
    mock.fail = true;
    await page.getByTestId('summary-period').click();
    await page.getByRole('option', { name: 'เดือนที่แล้ว' }).click();
    await expect(page.getByText('โหลดสรุปไม่สำเร็จ')).toBeVisible();
    mock.fail = false;
    mock.empty = true;
    await page.getByRole('button', { name: 'ลองใหม่' }).click();
    await expect(page.getByText('ไม่มียอดขายในช่วงนี้')).toBeVisible();
  });

  test('shows and prints the numbers of the company the user switched to, also when the old ones arrive late', async ({ page }) => {
    await page.addInitScript(() => { window.print = () => {}; });
    const mock: Mock = { requests: [], companies: [1, 2] };
    await open(page, mock);
    await expect(total(page)).toContainText('1,400.00');
    mock.slow = true;
    await page.getByTestId('summary-period').click();
    await page.getByRole('option', { name: 'เดือนที่แล้ว' }).click();
    await page.getByRole('button').filter({ hasText: 'บริษัท ทดสอบ' }).click();
    await page.getByRole('option', { name: 'บริษัท สอง' }).click();
    await expect(total(page)).toContainText('14,900.00');
    await page.waitForTimeout(1800);
    await expect(total(page)).toContainText('14,900.00');
    await page.getByRole('button', { name: 'พิมพ์' }).click();
    await expect(page.getByTestId('summary-print')).toContainText('บริษัท สอง');
    await expect(page.getByTestId('summary-print')).toContainText('14,900.00');
  });

  test('fits a phone without sideways scrolling', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 800 });
    await open(page, { requests: [] });
    await expect(page.getByTestId('summary-cards').getByRole('listitem').first()).toContainText('1,500.00');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  });
});
