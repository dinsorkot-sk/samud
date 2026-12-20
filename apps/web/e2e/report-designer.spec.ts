import { expect, test, type Page } from '@playwright/test';
import { injectAuthSession, signupTenantViaApi, type SignedUpTenant } from './helpers/nexa';
import { waitForHydration } from './helpers/ui';

/** Report Designer R1: ribbon, toolbox → band, property grid, explorer, status bar, TH/EN. */

async function openNewReport(page: Page): Promise<void> {
  await page.goto('/studio/reports');
  await waitForHydration(page);
  await expect(async () => {
    if (!(await page.getByTestId('report-designer').isVisible())) await page.getByTestId('new-report-btn').click();
    await expect(page.getByTestId('report-designer')).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 20_000 });
}

test.describe('Report Designer layout (DevExpress-style)', () => {
  let tenant: SignedUpTenant;

  test.beforeAll(async ({ request }) => {
    test.setTimeout(120_000);
    tenant = await signupTenantViaApi(request, { prefix: 'rdes', plan: 'pro' });
  });

  test('ribbon inserts an element into the selected band; properties, explorer and status bar follow', async ({ page }) => {
    test.setTimeout(90_000);
    await injectAuthSession(page, tenant.accessToken, { companyId: tenant.companyId, locale: 'en' });
    await openNewReport(page);
    const designer = page.getByTestId('report-designer');

    // pick the Detail band, then Insert › Label
    await designer.locator('[data-band="detail"] > div').first().click();
    await expect(page.getByTestId('rd-status')).toContainText('Band: Detail');
    const before = await designer.locator('[data-band="detail"] [data-element]').count();
    await page.getByTestId('rd-ribbon-insert').click();
    await page.getByTestId('rd-insert-label').click();
    await expect(designer.locator('[data-band="detail"] [data-element]')).toHaveCount(before + 1);

    // the new element is selected: property grid + status bar
    await expect(page.getByTestId('rd-properties')).toContainText('Position & Size (mm)');
    await expect(page.getByTestId('rd-status')).toContainText(/Label — X \d/);
    await expect(page.getByTestId('rd-explorer')).toContainText('Detail');

    // Page Setup › Landscape is reflected in the status bar
    await page.getByTestId('rd-ribbon-page').click();
    await designer.getByRole('button', { name: 'Landscape' }).click();
    await expect(page.getByTestId('rd-status')).toContainText('Landscape');

    // undo removes the inserted element
    await page.getByTestId('rd-ribbon-home').click();
    await designer.getByRole('button', { name: 'Undo (Ctrl+Z)' }).click();
    await expect(designer.locator('[data-band="detail"] [data-element]')).toHaveCount(before);
  });

  test('designer speaks Thai', async ({ page }) => {
    test.setTimeout(60_000);
    await injectAuthSession(page, tenant.accessToken, { companyId: tenant.companyId, locale: 'th' });
    await page.context().addCookies([{ name: 'nexa_locale_chosen', value: 'true', url: process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:3000' }]);
    await openNewReport(page);
    await expect(page.getByTestId('rd-ribbon-insert')).toHaveText('แทรก');
    await expect(page.getByTestId('report-designer')).toContainText('โครงสร้างรายงาน');
    await expect(page.getByTestId('report-designer')).toContainText('รายละเอียด');
  });
});
