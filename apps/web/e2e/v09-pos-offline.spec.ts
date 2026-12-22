import { expect, test } from '@playwright/test';
import {
  activateThbCurrency,
  applyPacks,
  injectAuthSession,
  signupTenantViaApi,
  type SignedUpTenant,
} from './helpers/samud';
import { waitForHydration } from './helpers/ui';

test.describe('v0.9 POS Offline-Capable Checkout & Auto-Sync', () => {
  test.describe.configure({ mode: 'serial' });

  let tenant: SignedUpTenant;

  test.beforeAll(async ({ request }) => {
    test.setTimeout(180_000);
    tenant = await signupTenantViaApi(request, { prefix: 'v09pos', plan: 'pro' });
    await activateThbCurrency(request, tenant.accessToken, tenant.companyId);
    await applyPacks(request, tenant.accessToken, tenant.companyId, [
      'th_accounting',
      'th_product',
      'th_inventory',
      'th_pos',
    ]);

    const authHeaders = {
      Authorization: `Bearer ${tenant.accessToken}`,
      'Content-Type': 'application/json',
    };

    for (const prod of [
      { x_name: 'Iced Latte', x_sku: 'LAT-001', x_list_price: 100 },
      { x_name: 'Matcha Cake', x_sku: 'MAT-001', x_list_price: 150 },
    ]) {
      const res = await request.post('/api/model/x_product/create', {
        headers: authHeaders,
        data: {
          values: {
            ...prod,
            x_company_id: tenant.companyId,
          },
          context: { companyIds: [tenant.companyId] },
        },
      });
      expect(res.ok(), `Failed to seed POS product ${prod.x_name}: ${res.status()}`).toBeTruthy();
    }
  });

  test('online ABB checkout, offline queuing, and reconnect auto-sync to ERP', async ({
    page,
    context,
    request,
  }) => {
    test.setTimeout(120_000);

    await injectAuthSession(page, tenant.accessToken, { companyId: tenant.companyId });
    await page.goto('/app/pos');
    await waitForHydration(page);

    await expect(page.getByRole('heading', { name: 'Point of Sale (POS)' })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('pos-connection-status')).toContainText('Online');

    // 1. Open POS Session
    await page.getByTestId('pos-open-session-btn').click();
    await expect(page.getByTestId('pos-active-session')).toContainText(/POS\/\d{4}/, { timeout: 15_000 });

    // 2. Online checkout: Iced Latte (100 + 7% VAT = 107.00)
    await page.getByTestId('pos-product-card').filter({ hasText: 'Iced Latte' }).first().click();
    await expect(page.getByTestId('pos-cart-item')).toHaveCount(1);
    await expect(page.getByTestId('pos-grand-total')).toContainText('107.00');

    await page.getByTestId('pos-checkout-btn').click();
    await expect(page.getByTestId('pos-receipt-modal')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('pos-receipt-no')).toContainText(/ABB\/\d{4}/);
    await expect(page.getByTestId('pos-receipt-modal')).toContainText('VAT INCLUDED');
    await page.getByTestId('pos-receipt-close-btn').click();
    await expect(page.getByTestId('pos-receipt-modal')).toBeHidden();

    // 3. Simulate offline mode and queue an order using cached products
    await context.setOffline(true);
    await page.evaluate(() => window.dispatchEvent(new Event('offline')));
    await expect(page.getByTestId('pos-connection-status')).toContainText('Offline Mode');

    await page.getByTestId('pos-product-card').filter({ hasText: 'Matcha Cake' }).first().click();
    await expect(page.getByTestId('pos-grand-total')).toContainText('160.50');

    await page.getByTestId('pos-checkout-btn').click();
    await expect(page.getByTestId('pos-offline-queued-notice')).toBeVisible({ timeout: 10_000 });
    await page.getByTestId('pos-receipt-close-btn').click();
    await expect(page.getByTestId('pos-pending-count')).toContainText('Pending Offline Orders: 1');

    // 4. Restore online connectivity and verify automatic sync
    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(page.getByTestId('pos-connection-status')).toContainText('Online');
    await expect(page.getByTestId('pos-pending-count')).toContainText('Pending Offline Orders: 0', {
      timeout: 20_000,
    });

    // 5. Confirm both orders (online + offline synced) are posted in API with GL entries
    const ordersRes = await request.post('/api/model/x_pos_order/search_read', {
      headers: {
        Authorization: `Bearer ${tenant.accessToken}`,
        'Content-Type': 'application/json',
      },
      data: {
        domain: [['x_state', '=', 'posted']],
        fields: ['id', 'x_name', 'x_total_amount', 'x_client_uid', 'x_move_id', 'x_state'],
        order: 'id asc',
        context: { companyIds: [tenant.companyId] },
      },
    });
    expect(ordersRes.ok()).toBeTruthy();
    const { records } = (await ordersRes.json()) as {
      records: Array<{
        id: number;
        x_name: string;
        x_total_amount: number;
        x_client_uid?: string;
        x_move_id?: unknown;
        x_state: string;
      }>;
    };

    expect(records.length).toBe(2);
    for (const rec of records) {
      expect(rec.x_name).toMatch(/^ABB\/\d{4}/);
      expect(rec.x_state).toBe('posted');
      expect(rec.x_move_id).toBeTruthy();
    }

    const totals = records.map((r) => Number(r.x_total_amount)).sort((a, b) => a - b);
    expect(totals).toEqual([107, 160.5]);
  });
});
