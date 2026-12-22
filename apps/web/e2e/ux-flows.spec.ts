import { expect, test, type Locator, type Page } from '@playwright/test';
import { activateThbCurrency, applyPacks, injectAuthSession, signupTenantViaApi } from './helpers/samud';

/**
 * UX sprints 1–6: Pack Marketplace one-click install + checklist, company default language,
 * TH / EN switching (sidebar + command palette) and Developer Mode.
 */

const BASE_URL = process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:3000';

function packCard(page: Page, name: string): Locator {
  return page
    .locator('div')
    .filter({ has: page.locator('p.font-mono', { hasText: new RegExp(`^${name}$`) }) })
    .filter({ has: page.getByRole('button', { name: /Apply Pack/ }) })
    .last();
}

async function setLocaleCookies(page: Page, values: Record<string, string>): Promise<void> {
  const domain = new URL(BASE_URL).hostname;
  await page.context().addCookies(Object.entries(values).map(([name, value]) => ({ name, value, domain, path: '/' })));
}

test.describe('UX: Marketplace, language and Developer Mode', () => {
  test('installs a pack together with its missing prerequisites in one click and shows its checklist', async ({ page, request }) => {
    test.setTimeout(420_000);
    const tenant = await signupTenantViaApi(request, { prefix: 'uxmkt' });
    await activateThbCurrency(request, tenant.accessToken, tenant.companyId);
    // keep the UI chain short (CI time): two prerequisites already applied, two left for the one-click install
    await applyPacks(request, tenant.accessToken, tenant.companyId, ['th_accounting', 'th_product']);
    await injectAuthSession(page, tenant.accessToken, { companyId: tenant.companyId, locale: 'en' });

    await page.goto('/studio/marketplace');
    await expect(page.getByRole('heading', { name: 'Pack Marketplace' })).toBeVisible({ timeout: 15_000 });

    const card = packCard(page, 'th_wholesale_delivery');
    const install = card.getByRole('button', { name: 'Apply Pack + 2 required' });
    await expect(install).toBeVisible({ timeout: 15_000 });
    await install.click();

    const checklist = page.getByTestId('pack-checklist');
    const failure = page.getByText(/Failed to apply/).first();
    await expect(checklist.or(failure)).toBeVisible({ timeout: 360_000 });
    // surface the server's reason when the chain stops
    if (await failure.isVisible()) throw new Error(`install chain failed: ${await failure.locator('..').innerText()}`);
    await expect(checklist).toBeVisible();
    await expect(checklist).toContainText('Assign roles to your team');
    await expect(card.getByText('Installed', { exact: true })).toBeVisible();
    for (const dep of ['th_inventory', 'th_sales']) {
      await expect(packCard(page, dep).getByText('Installed', { exact: true })).toBeVisible();
    }
    await expect(card.getByRole('button', { name: 'Apply Pack', exact: true })).toBeVisible();
  });

  test('company default language applies until the user picks one', async ({ page, request }) => {
    test.setTimeout(90_000);
    const tenant = await signupTenantViaApi(request, { prefix: 'uxlang' });
    await injectAuthSession(page, tenant.accessToken, { companyId: tenant.companyId, locale: 'en' });

    await page.goto('/admin/company');
    const langField = page.locator('div').filter({ has: page.locator('label', { hasText: 'Default language' }) })
      .filter({ has: page.locator('button, [role="combobox"]') }).last();
    await langField.locator('button, [role="combobox"]').first().click();
    await page.getByRole('option', { name: /ไทย \(TH\)/ }).click();
    await page.getByRole('button', { name: 'Save Company' }).click();
    await expect(page.getByText('Company saved', { exact: true })).toBeVisible({ timeout: 15_000 });

    // a user who never chose a language follows the company
    await page.context().clearCookies({ name: 'samud_locale_chosen' });
    await setLocaleCookies(page, { samud_locale: 'en' });
    await page.goto('/app');
    await expect(page.getByRole('heading', { name: 'พื้นที่ทำงาน Studio-First' })).toBeVisible({ timeout: 15_000 });

    // an explicit choice wins over the company language
    await page.getByRole('button', { name: 'Switch language' }).click();
    await page.getByRole('menuitem', { name: /English \(EN\)/ }).click();
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Studio-First Workspace' })).toBeVisible({ timeout: 15_000 });
  });

  test('TH / EN switch translates the sidebar groups, menus and the command palette', async ({ page, request }) => {
    test.setTimeout(120_000);
    const tenant = await signupTenantViaApi(request, { prefix: 'uxi18n' });
    await injectAuthSession(page, tenant.accessToken, { companyId: tenant.companyId, locale: 'en' });
    await setLocaleCookies(page, { samud_locale_chosen: 'true' });

    await page.goto('/app');
    await expect(page.getByRole('button', { name: 'Studio Builder' })).toBeVisible({ timeout: 15_000 });

    await page.getByRole('button', { name: 'Switch language' }).click();
    await page.getByRole('menuitem', { name: /ไทย \(TH\)/ }).click();
    await expect(page.getByRole('button', { name: 'สร้างระบบ' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Studio Builder' })).toHaveCount(0);

    await page.keyboard.press('Control+K');
    const palette = page.getByPlaceholder('ค้นหาเมนู Studio หรือคำสั่ง...');
    await expect(palette).toBeVisible();
    await palette.fill('ผู้ใช้งาน');
    await expect(page.getByRole('option', { name: /ผู้ใช้งาน/ }).first()).toBeVisible();
  });

  test('Developer Mode reveals action ids and technical menus, off by default', async ({ page, request }) => {
    test.setTimeout(90_000);
    const tenant = await signupTenantViaApi(request, { prefix: 'uxdev' });
    await injectAuthSession(page, tenant.accessToken, { companyId: tenant.companyId, locale: 'en' });
    await setLocaleCookies(page, { samud_locale_chosen: 'true' });

    await page.goto('/app');
    const table = page.getByRole('table');
    await expect(table.getByText('Users', { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('Action XML ID')).toHaveCount(0);
    await expect(table.getByText('Scheduled Actions', { exact: true })).toHaveCount(0);

    await page.getByRole('button', { name: 'Developer Mode' }).click();
    await expect(page.getByText('Action XML ID')).toBeVisible();
    await expect(table.getByText('base.action_users')).toBeVisible();
    await expect(table.getByText('Scheduled Actions', { exact: true })).toBeVisible();

    // remembered across reloads
    await page.reload();
    await expect(page.getByText('Action XML ID')).toBeVisible({ timeout: 15_000 });
    await page.getByRole('button', { name: 'Developer Mode' }).click();
    await expect(page.getByText('Action XML ID')).toHaveCount(0);
  });
});
