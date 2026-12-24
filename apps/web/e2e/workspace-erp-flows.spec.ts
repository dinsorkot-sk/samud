import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import {
  activateThbCurrency,
  applyPacks,
  injectAuthSession,
  signupTenantViaApi,
} from './helpers/samud';

const BASE_URL = process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:3000';

function authHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
}

async function apiPostJson<T>(
  request: APIRequestContext,
  token: string,
  path: string,
  data: Record<string, unknown>,
): Promise<T> {
  const res = await request.post(path, {
    headers: authHeaders(token),
    data,
  });
  if (!res.ok()) {
    const body = await res.text().catch(() => '');
    throw new Error(`POST ${path} failed (${res.status()}): ${body}`);
  }
  return (await res.json()) as T;
}

/**
 * Select an option in a Nuxt UI `UInputMenu` (many2one) located inside a container or by accessible role.
 */
async function selectMany2One(
  page: Page,
  inputLocator: Locator,
  searchTerm: string,
  optionPattern: RegExp | string,
): Promise<void> {
  await inputLocator.click();
  await inputLocator.fill(searchTerm);
  const option = page.getByRole('option', { name: optionPattern }).first();
  await expect(option).toBeVisible({ timeout: 10_000 });
  await option.click();
}

/**
 * Select an option in a Nuxt UI `USelect` / `USelectMenu` trigger button.
 */
async function selectDropdownOption(
  page: Page,
  triggerLocator: Locator,
  optionPattern: RegExp | string,
): Promise<void> {
  await triggerLocator.click();
  const option = page.getByRole('option', { name: optionPattern }).first();
  await expect(option).toBeVisible({ timeout: 10_000 });
  await option.click();
}

/**
 * Locate a form field container (`UFormField`) by its label text.
 */
function formFieldByLabel(scope: Page | Locator, label: string | RegExp): Locator {
  return scope
    .locator('div')
    .filter({ has: scope.locator('label', { hasText: label }) })
    .filter({ has: scope.locator('input, textarea, button, [role="combobox"], [role="switch"]') })
    .last();
}

test.describe('1. App Shell & UX (Real API)', () => {
  test('renders /app Studio Home, refreshes Quick Launch, navigates via Command Palette, switches locale & company', async ({
    page,
    request,
  }) => {
    test.setTimeout(90_000);

    const tenant = await signupTenantViaApi(request, { prefix: 'shell' });

    // Name the primary company explicitly and create a second company so Company Switcher labels are deterministic.
    await apiPostJson(
      request,
      tenant.accessToken,
      '/api/model/res.company/write',
      { ids: [tenant.companyId], values: { name: 'Primary HQ Co., Ltd.' } },
    );
    const secondCompany = await apiPostJson<{ ids: number[] }>(
      request,
      tenant.accessToken,
      '/api/model/res.company/create',
      { values: { name: 'SAMUD Branch Co., Ltd.' } },
    );
    const secondCompanyId = secondCompany.ids[0]!;
    await apiPostJson(
      request,
      tenant.accessToken,
      '/api/model/res.users/write',
      {
        ids: [tenant.uid],
        values: { company_ids: [tenant.companyId, secondCompanyId] },
      },
    );

    await injectAuthSession(page, tenant.accessToken, {
      baseURL: BASE_URL,
      locale: 'en',
      companyId: tenant.companyId,
    });

    // 1.1 Studio Home & Quick Launch table + Refresh
    await page.goto('/app');
    await expect(page.getByRole('heading', { name: 'Studio-First Workspace' })).toBeVisible();
    await expect(page.getByText(`Signed in as ${tenant.name}.`)).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Quick Launch' })).toBeVisible();

    const quickLaunchTable = page.getByRole('table');
    await expect(quickLaunchTable).toBeVisible();
    await expect(quickLaunchTable.getByText('Users', { exact: true })).toBeVisible();

    const menusRefreshPromise = page.waitForResponse(
      (res) => res.url().includes('/api/ui/menus') && res.status() === 200,
    );
    await page.getByRole('button', { name: 'Refresh' }).click();
    await menusRefreshPromise;
    await expect(quickLaunchTable.getByText('Users', { exact: true })).toBeVisible();

    // 1.2 Company Switcher visibility & interaction
    const companyTrigger = page
      .locator('button')
      .filter({ hasText: /Primary HQ Co\., Ltd\.|Company #/i })
      .first();
    await expect(companyTrigger).toBeVisible({ timeout: 15_000 });
    await selectDropdownOption(page, companyTrigger, /SAMUD Branch Co\., Ltd\./i);

    await expect.poll(async () => {
      const cookies = await page.context().cookies(BASE_URL);
      return cookies.find((c) => c.name === 'samud_company_id')?.value;
    }).toBe(String(secondCompanyId));
    // the home card names the company (Sprint 1) instead of its id
    await expect(page.getByText('Active company: SAMUD Branch Co., Ltd.', { exact: false })).toBeVisible();

    // Switch back to primary company
    const switchedTrigger = page.locator('button').filter({ hasText: /SAMUD Branch Co\., Ltd\./i }).first();
    await selectDropdownOption(page, switchedTrigger, /Primary HQ Co\., Ltd\./i);
    await expect.poll(async () => {
      const cookies = await page.context().cookies(BASE_URL);
      return cookies.find((c) => c.name === 'samud_company_id')?.value;
    }).toBe(String(tenant.companyId));

    // 1.3 Locale Switcher (EN <-> TH updates samud_locale cookie & UI labels)
    const localeBtn = page.getByRole('button', { name: 'Switch language' });
    await expect(localeBtn).toBeVisible();
    await expect(localeBtn).toContainText('EN');

    await localeBtn.click();
    await page.getByRole('menuitem', { name: /ไทย \(TH\)/ }).click();

    await expect.poll(async () => {
      const cookies = await page.context().cookies(BASE_URL);
      return cookies.find((c) => c.name === 'samud_locale')?.value;
    }).toBe('th');
    await expect(localeBtn).toContainText('TH');
    await expect(page.getByRole('heading', { name: 'Studio-First Workspace' })).toBeHidden();

    // Switch back to EN
    await localeBtn.click();
    await page.getByRole('menuitem', { name: /English \(EN\)/ }).click();
    await expect.poll(async () => {
      const cookies = await page.context().cookies(BASE_URL);
      return cookies.find((c) => c.name === 'samud_locale')?.value;
    }).toBe('en');
    await expect(page.getByRole('heading', { name: 'Studio-First Workspace' })).toBeVisible();

    // 1.4 Command Palette (Control+k search & navigate)
    await page.locator('h1').click();
    await page.keyboard.press('Control+k');
    const paletteInput = page.getByPlaceholder('Search menus, studio, or actions...');
    await expect(paletteInput).toBeVisible({ timeout: 10_000 });
    await paletteInput.fill('Payment Reconciliation');
    await page.getByRole('option', { name: /Payment Reconciliation/i }).first().click();
    await expect(page).toHaveURL(/\/app\/reconciliation/);
    await expect(page.getByRole('heading', { name: 'Payment Reconciliation' })).toBeVisible();
  });
});

test.describe('2. Generic Dynamic Workspace (Real API)', () => {
  test.describe.configure({ mode: 'serial' });
  let tenantToken = '';
  let tenantCompanyId = 0;

  test.beforeAll(async ({ request }) => {
    test.setTimeout(120_000);
    const tenant = await signupTenantViaApi(request, { prefix: 'ws' });
    tenantToken = tenant.accessToken;
    tenantCompanyId = tenant.companyId;

    await activateThbCurrency(request, tenantToken, tenantCompanyId);
    await applyPacks(request, tenantToken, tenantCompanyId, ['th_accounting', 'th_product']);

    // Attach mail.thread mixin to x_product so Chatter, Activities, and Attachments panels render on real records.
    await apiPostJson(request, tenantToken, '/api/studio/mixin/attach', {
      model: 'x_product',
      mixin: 'mail.thread',
    });
  });

  test('validates required fields, creates, views, and edits a record via Form View', async ({ page }) => {
    test.setTimeout(60_000);
    await injectAuthSession(page, tenantToken, {
      baseURL: BASE_URL,
      locale: 'en',
      companyId: tenantCompanyId,
    });

    await page.goto('/app/studio.action_x_product/new');
    await expect(page.getByRole('heading', { name: /New Product Variants/i })).toBeVisible();

    // Submit empty form -> expect required field validation error on Variant Name (x_name)
    await page.getByRole('button', { name: /^Create$/i }).click();
    await expect(page.getByText('Validation or action error')).toBeVisible({ timeout: 10_000 });
    await expect(page).toHaveURL(/\/app\/studio\.action_x_product\/new$/);

    // Fill required Variant Name & SKU, then create
    const nameInput = page.getByLabel(/Variant Name/i);
    await nameInput.fill('E2E Widget Alpha');
    const skuInput = page.getByLabel(/SKU/i);
    await skuInput.fill('SKU-E2E-ALPHA');

    await page.getByRole('button', { name: /^Create$/i }).click();
    await page.waitForURL(/\/app\/studio\.action_x_product\/\d+$/, { timeout: 15_000 });
    await expect(page.getByRole('heading', { name: 'E2E Widget Alpha' })).toBeVisible();

    // Edit record and verify persistence after reload
    await page.getByLabel(/Variant Name/i).fill('E2E Widget Alpha Revised');
    await page.getByRole('button', { name: /^Save$/i }).click();
    await expect(page.getByRole('heading', { name: 'E2E Widget Alpha Revised' })).toBeVisible();

    await page.reload();
    await expect(page.getByRole('heading', { name: 'E2E Widget Alpha Revised' })).toBeVisible();
    await expect(page.getByLabel(/SKU/i)).toHaveValue('SKU-E2E-ALPHA');
  });

  test('supports search, saved filters (save, apply, delete), and view mode switching (List, Kanban, Pivot, Graph)', async ({
    page,
    request,
  }) => {
    test.setTimeout(60_000);

    await apiPostJson(request, tenantToken, '/api/model/x_product/create', {
      values: { x_name: 'Searchable Mango', x_sku: 'SKU-MANGO-01' },
    });
    await apiPostJson(request, tenantToken, '/api/model/x_product/create', {
      values: { x_name: 'Searchable Durian', x_sku: 'SKU-DURIAN-02' },
    });

    await injectAuthSession(page, tenantToken, {
      baseURL: BASE_URL,
      locale: 'en',
      companyId: tenantCompanyId,
    });

    await page.goto('/app/studio.action_x_product');
    await expect(page.getByRole('link', { name: 'Searchable Mango' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Searchable Durian' })).toBeVisible();

    // Search
    const searchInput = page.getByPlaceholder('Search records...');
    await searchInput.fill('Searchable Mango');
    await expect(page.getByRole('link', { name: 'Searchable Mango' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Searchable Durian' })).toBeHidden({ timeout: 10_000 });

    // Save Filter via UI modal
    await page.getByTestId('list-more').click();
    await page.getByRole('menuitem', { name: 'Save Filter' }).click();
    const filterDialog = page.getByRole('dialog');
    await expect(filterDialog).toBeVisible();
    await filterDialog.getByPlaceholder('e.g. My Active Orders').fill('Mango Only');

    const createFilterPromise = page.waitForResponse(
      (res) => res.url().includes('/api/model/x_product/filters/create') && res.status() === 200,
    );
    await filterDialog.getByRole('button', { name: 'Save Filter' }).click();
    const createdFilterJson = (await (await createFilterPromise).json()) as { id: number };
    expect(createdFilterJson.id).toBeGreaterThan(0);

    // Clear search, switch back to All Records (both visible), then apply saved filter (only Mango visible)
    await searchInput.fill('');
    const filterDropdown = page.locator('button', { hasText: /Mango Only|All Records/i }).first();
    await expect(filterDropdown).toBeVisible({ timeout: 10_000 });
    await selectDropdownOption(page, filterDropdown, 'All Records');
    await expect(page.getByRole('link', { name: 'Searchable Durian' })).toBeVisible({ timeout: 10_000 });

    await selectDropdownOption(page, filterDropdown, 'Mango Only');
    await expect(page.getByRole('link', { name: 'Searchable Mango' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Searchable Durian' })).toBeHidden({ timeout: 10_000 });

    // Delete saved filter via API (list toolbar currently has no delete-filter UI button) and verify removal on reload
    await apiPostJson(request, tenantToken, `/api/filters/${createdFilterJson.id}/delete`, {});
    await page.reload();
    const reloadedFilterDropdown = page.locator('button', { hasText: /All Records/i }).first();
    await expect(reloadedFilterDropdown).toBeVisible({ timeout: 15_000 });
    await reloadedFilterDropdown.click();
    await expect(page.getByRole('option', { name: 'Mango Only' })).toHaveCount(0);
    await page.keyboard.press('Escape');

    // View mode switching: List -> Kanban -> Pivot -> Graph -> List
    const viewGroup = page.getByRole('group', { name: 'View switcher' });
    for (const mode of ['Pivot', 'Graph'] as const) {
      await page.getByTestId('list-more').click();
      await page.getByRole('menuitem', { name: mode }).click();
      await expect(page.getByText(mode === 'Pivot' ? 'Rows' : 'Group by', { exact: true })).toBeVisible();
      await expect(page.getByText('Unable to load records')).toBeHidden();
    }
    for (const mode of ['Kanban', 'List'] as const) {
      const btn = viewGroup.getByRole('button', { name: mode });
      await btn.click();
      await expect(btn).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByText('Unable to load records')).toBeHidden();
    }
    await expect(page.getByRole('link', { name: 'Searchable Mango' })).toBeVisible();
  });

  test('archives and unarchives a record and toggles Show archived on the list', async ({ page, request }) => {
    test.setTimeout(60_000);

    const created = await apiPostJson<{ ids: number[] }>(
      request,
      tenantToken,
      '/api/model/x_product/create',
      { values: { x_name: 'Archive Target Item', x_sku: 'SKU-ARCH-01' } },
    );
    const productId = created.ids[0]!;

    await injectAuthSession(page, tenantToken, {
      baseURL: BASE_URL,
      locale: 'en',
      companyId: tenantCompanyId,
    });

    await page.goto(`/app/studio.action_x_product/${productId}`);
    await expect(page.getByRole('heading', { name: 'Archive Target Item' })).toBeVisible();

    // Archive record via confirmation modal
    await page.getByRole('button', { name: /^Archive$/i }).click();
    const archiveDialog = page.getByRole('dialog');
    await expect(archiveDialog.getByText('Archive this record?')).toBeVisible();
    await archiveDialog.getByRole('button', { name: /^Archive$/i }).click();

    await expect(page.getByText('This record is archived.')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole('button', { name: /^Unarchive$/i })).toBeVisible();

    // Navigate back to list: wait for workspace to load, verify archived record is hidden by default
    await page.goto('/app/studio.action_x_product');
    await expect(page.getByRole('heading', { name: /Product Variants/i })).toBeVisible({ timeout: 15_000 });
    const showArchivedSwitch = page.getByRole('switch', { name: /Show archived/i });
    await expect(showArchivedSwitch).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('link', { name: 'Archive Target Item' })).toBeHidden();

    // Toggle "Show archived" ON -> record appears with Archived badge
    await showArchivedSwitch.click();
    await expect(page.getByRole('link', { name: 'Archive Target Item' })).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('tr', { hasText: 'Archive Target Item' }).getByText('Archived')).toBeVisible();

    // Open archived record and Unarchive it
    await page.getByRole('link', { name: 'Archive Target Item' }).click();
    await expect(page.getByRole('button', { name: /^Unarchive$/i })).toBeVisible();
    await page.getByRole('button', { name: /^Unarchive$/i }).click();
    await expect(page.getByText('This record is archived.')).toBeHidden({ timeout: 10_000 });
    await expect(page.getByRole('button', { name: /^Archive$/i })).toBeVisible();

    // Verify visible again in default list (Show archived OFF)
    await page.goto('/app/studio.action_x_product');
    await expect(page.getByRole('link', { name: 'Archive Target Item' })).toBeVisible();
  });

  test('operates record side panels: Chatter message, Activity schedule/done, and Attachment upload/delete', async ({
    page,
    request,
  }) => {
    test.setTimeout(60_000);

    const created = await apiPostJson<{ ids: number[] }>(
      request,
      tenantToken,
      '/api/model/x_product/create',
      { values: { x_name: 'Chatter Test Product', x_sku: 'SKU-CHAT-01' } },
    );
    const productId = created.ids[0]!;

    await injectAuthSession(page, tenantToken, {
      baseURL: BASE_URL,
      locale: 'en',
      companyId: tenantCompanyId,
    });

    await page.goto(`/app/studio.action_x_product/${productId}`);
    await expect(page.getByRole('heading', { name: 'Chatter', exact: true })).toBeVisible({ timeout: 10_000 });

    // 1. Chatter: post a message and verify it renders
    const noteBox = page.getByPlaceholder('Write a message or internal note...');
    await noteBox.fill('E2E internal chatter note verified');
    await page.getByRole('button', { name: /^Post$/i }).click();
    await expect(page.getByText('E2E internal chatter note verified')).toBeVisible({ timeout: 10_000 });

    // 2. Activities: schedule an activity and mark it done
    await page.getByRole('tab', { name: /Activities/i }).click();
    await page.getByRole('button', { name: 'Schedule Activity' }).click();
    const scheduleDialog = page.getByRole('dialog');
    await expect(scheduleDialog).toBeVisible();
    await scheduleDialog.getByPlaceholder('e.g. Follow up on quotation').fill('E2E Follow-up Call');
    await scheduleDialog.getByRole('button', { name: /^Schedule$/i }).click();

    await expect(page.getByText('E2E Follow-up Call')).toBeVisible({ timeout: 10_000 });
    await page.getByRole('button', { name: 'Mark Done' }).first().click();
    await expect(page.getByText('E2E Follow-up Call')).toBeHidden({ timeout: 10_000 });

    // 3. Attachments: upload, list, and delete
    await page.getByRole('tab', { name: /Attachments/i }).click();
    const fileInput = page.locator('input[type="file"][aria-label="Choose file to upload"]');
    await fileInput.setInputFiles({
      name: 'e2e-spec-doc.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('Hello from SAMUD E2E attachment test'),
    });
    await expect(page.getByText('e2e-spec-doc.txt', { exact: true })).toBeVisible({ timeout: 10_000 });

    await page.getByRole('button', { name: 'Delete e2e-spec-doc.txt' }).click();
    const deleteDialog = page.getByRole('dialog');
    await expect(deleteDialog.getByText('Delete Attachment')).toBeVisible();
    await deleteDialog.getByRole('button', { name: /^Delete$/i }).click();
    await expect(deleteDialog).toBeHidden({ timeout: 10_000 });
    await expect(page.getByText('e2e-spec-doc.txt', { exact: true })).toBeHidden({ timeout: 10_000 });
  });

  test('exports CSV and imports CSV via dry-run preview and commit', async ({ page, request }) => {
    test.setTimeout(90_000);

    // Ensure at least one record exists so Export button is enabled even when run standalone
    await apiPostJson(request, tenantToken, '/api/model/x_product/create', {
      values: { x_name: 'Export Seed Item', x_sku: 'SKU-EXP-01' },
    });

    await injectAuthSession(page, tenantToken, {
      baseURL: BASE_URL,
      locale: 'en',
      companyId: tenantCompanyId,
    });

    await page.goto('/app/studio.action_x_product', { waitUntil: 'load' });
    await expect(page.getByRole('link', { name: 'Export Seed Item' })).toBeVisible({ timeout: 15_000 });
    // Ensure client hydration has attached button click handlers on SSR-rendered list page
    await page.waitForTimeout(500);

    // Export CSV trigger
    await page.getByTestId('list-more').click();
    const exportBtn = page.getByRole('menuitem', { name: /^Export$/i });
    await expect(exportBtn).toBeEnabled({ timeout: 10_000 });
    const exportResPromise = page.waitForResponse(
      (res) => res.url().includes('/api/model/x_product/export'),
    );
    await exportBtn.click();
    const exportRes = await exportResPromise;
    expect(exportRes.status(), await exportRes.text()).toBe(200);
    const exportJson = (await exportRes.json()) as { csv: string };
    expect(exportJson.csv).toContain('x_name');

    // Import CSV modal: dry-run + commit
    await page.getByTestId('list-more').click();
    await page.getByRole('menuitem', { name: /^Import$/i }).click();
    const importDialog = page.getByRole('dialog');
    await expect(importDialog.getByText('Import Records')).toBeVisible();

    const csvContent = 'x_name,x_sku\n"CSV Imported Widget","SKU-CSV-999"\n';
    await importDialog.locator('input[type="file"]').setInputFiles({
      name: 'products.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from(csvContent),
    });

    await importDialog.getByRole('button', { name: 'Check file' }).click();
    await expect(importDialog.getByText('Ready to import')).toBeVisible({ timeout: 10_000 });
    await expect(importDialog.getByText(/New: 1 · Updated: 0 · Skipped: 0/)).toBeVisible();

    await importDialog.getByRole('button', { name: /^Import$/i }).click();
    await expect(importDialog).toBeHidden({ timeout: 10_000 });
    await expect(page.getByRole('link', { name: 'CSV Imported Widget' })).toBeVisible({ timeout: 10_000 });

    // the same file again, dropped on the window: Import stops at the duplicate; undo then removes the first import
    const openImport = async () => {
      await page.getByTestId('list-more').click();
      await page.getByRole('menuitem', { name: /^Import$/i }).click();
    };
    await openImport();
    const dropped = await page.evaluateHandle((text) => {
      const data = new DataTransfer();
      data.items.add(new File([text], 'again.csv', { type: 'text/csv' }));
      return data;
    }, csvContent);
    await importDialog.getByTestId('import-drop').dispatchEvent('drop', { dataTransfer: dropped });
    await expect(importDialog.getByText('again.csv')).toBeVisible({ timeout: 10_000 });
    await importDialog.getByRole('button', { name: /^Import$/i }).click();
    await expect(importDialog.getByText('Nothing new to import')).toBeVisible({ timeout: 10_000 });
    await expect(importDialog.getByRole('button', { name: /^Import$/i })).toBeDisabled();
    await importDialog.getByTestId('import-on-duplicate').selectOption('import');
    await expect(importDialog.getByText('1 duplicate rows found')).toBeVisible({ timeout: 10_000 });
    await importDialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(importDialog).toBeHidden();

    await openImport();
    await importDialog.getByRole('button', { name: 'Undo import of products.csv' }).click();
    await importDialog.getByRole('button', { name: 'Delete all' }).click();
    await expect(importDialog.getByText('Undone', { exact: true })).toBeVisible({ timeout: 10_000 });
    await importDialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('link', { name: 'CSV Imported Widget' })).toBeHidden({ timeout: 10_000 });
  });
});

test.describe('3. Real-API Thai Sales-to-Ledger & Reconciliation E2E', () => {
  test('executes Customer -> Product -> SO (O2M) -> Confirm -> Invoice -> Post (auto x_move) -> Payment -> Reconcile -> Unreconcile', async ({
    page,
    request,
  }) => {
    test.setTimeout(180_000);

    // 1. Fresh tenant + THB currency + Thai ERP packs in dependency order
    const tenant = await signupTenantViaApi(request, { prefix: 'th-e2e' });
    await activateThbCurrency(request, tenant.accessToken, tenant.companyId);
    await applyPacks(request, tenant.accessToken, tenant.companyId, [
      'th_accounting',
      'th_product',
      'th_inventory',
      'th_sales',
    ]);

    // 2. Create Customer (res.partner) via API (base has no res.partner menu action)
    const customerName = 'Siam Apex Trading Co., Ltd.';
    const partnerRes = await apiPostJson<{ ids: number[] }>(
      request,
      tenant.accessToken,
      '/api/model/res.partner/create',
      {
        values: {
          name: customerName,
          company_type: 'company',
          vat: '0105560001235',
        },
      },
    );
    const partnerId = partnerRes.ids[0]!;
    expect(partnerId).toBeGreaterThan(0);

    await injectAuthSession(page, tenant.accessToken, {
      baseURL: BASE_URL,
      locale: 'en',
      companyId: tenant.companyId,
    });

    // 3. Create Product (x_product) via UI
    await page.goto('/app/studio.action_x_product/new');
    await page.getByLabel(/Variant Name/i).fill('Thai Cloud ERP License');
    await page.getByLabel(/SKU/i).fill('ERP-LIC-01');
    const basePriceInput = page.getByRole('spinbutton', { name: 'Base Price' });
    await basePriceInput.fill('1000');
    await page.getByRole('button', { name: /^Create$/i }).click();
    await page.waitForURL(/\/app\/studio\.action_x_product\/\d+$/, { timeout: 15_000 });
    await expect(page.getByRole('heading', { name: 'Thai Cloud ERP License' })).toBeVisible();

    // 4. Create Sales Order (x_sale_order) with O2M line via UI
    await page.goto('/app/studio.action_x_sale_order/new');
    await expect(page.getByRole('heading', { name: /New Sales Order/i })).toBeVisible();

    const customerInput = formFieldByLabel(page, /^Customer/i).locator('input').first();
    await selectMany2One(page, customerInput, 'Siam Apex', /Siam Apex Trading/i);

    // Add an O2M order line
    await page.getByRole('button', { name: 'Add Line' }).click();
    const o2mTable = page.locator('table').first();
    await expect(o2mTable.locator('tbody tr')).toHaveCount(1, { timeout: 10_000 });
    const firstRow = o2mTable.locator('tbody tr').first();

    // Select product in O2M line (first combobox input in row)
    const lineProductInput = firstRow.locator('input[role="combobox"]').first();
    await selectMany2One(page, lineProductInput, 'Thai Cloud', /Thai Cloud ERP License/i);

    // Fill description, qty, and unit price if needed
    const rowInputs = firstRow.locator('input');
    const descInput = firstRow.locator('td').nth(1).locator('input').first();
    if (await descInput.isVisible()) {
      await descInput.fill('Thai Cloud ERP License');
    }
    const qtyInput = firstRow.locator('td').nth(2).locator('input').first();
    if (await qtyInput.isVisible()) {
      await qtyInput.fill('1');
    }
    const priceInput = firstRow.locator('td').nth(4).locator('input').first();
    if (await priceInput.isVisible()) {
      await priceInput.fill('1000');
    }
    expect(await rowInputs.count()).toBeGreaterThan(0);

    await page.getByRole('button', { name: /^Create$/i }).click();
    await page.waitForURL(/\/app\/studio\.action_x_sale_order\/\d+$/, { timeout: 15_000 });
    const orderId = Number(page.url().split('/').pop());
    expect(orderId).toBeGreaterThan(0);

    // 5. Confirm Sales Order
    const confirmOrderBtn = page.getByRole('button', { name: /Confirm Order|Confirm/i }).first();
    await expect(confirmOrderBtn).toBeEnabled({ timeout: 10_000 });
    await confirmOrderBtn.click();
    const confirmSoDialog = page.getByRole('dialog');
    await expect(confirmSoDialog).toBeVisible();
    await confirmSoDialog.getByRole('button', { name: /Confirm Order|Confirm/i }).click();
    await expect(confirmSoDialog).toBeHidden({ timeout: 15_000 });

    // 6. Create Invoice from Sales Order
    const createInvBtn = page.getByRole('button', { name: /Create Invoice/i }).first();
    await expect(createInvBtn).toBeEnabled({ timeout: 15_000 });
    await createInvBtn.click();
    const createInvDialog = page.getByRole('dialog');
    await expect(createInvDialog).toBeVisible();
    await createInvDialog.getByRole('button', { name: /Create Invoice/i }).click();
    await expect(createInvDialog).toBeHidden({ timeout: 15_000 });

    // Resolve the created x_sale_invoice ID and open it in UI
    const saleInvSearch = await apiPostJson<{ records: Array<{ id: number; x_name: string; x_state: string }> }>(
      request,
      tenant.accessToken,
      '/api/model/x_sale_invoice/search_read',
      {
        domain: [['x_order_id', '=', orderId]],
        fields: ['id', 'x_name', 'x_state'],
        limit: 1,
      },
    );
    const saleInvoice = saleInvSearch.records[0];
    expect(saleInvoice).toBeTruthy();

    await page.goto(`/app/studio.action_x_sale_invoice/${saleInvoice!.id}`);
    await expect(page.getByRole('heading', { name: saleInvoice!.x_name })).toBeVisible();

    // 7. Post Invoice and verify auto-created posted x_move tax invoice link (#168)
    const postInvBtn = page.getByRole('button', { name: /Post Invoice/i }).first();
    await expect(postInvBtn).toBeEnabled({ timeout: 10_000 });
    await postInvBtn.click();
    const postInvDialog = page.getByRole('dialog');
    await expect(postInvDialog).toBeVisible();
    await postInvDialog.getByRole('button', { name: /Post Invoice/i }).click();
    await expect(postInvDialog).toBeHidden({ timeout: 15_000 });

    // Verify x_sale_invoice is posted and linked to a posted x_move
    let postedSaleInv: { id: number; x_state: string; x_move_id: number | [number, string] | null } | undefined;
    await expect
      .poll(
        async () => {
          const res = await apiPostJson<{
            records: Array<{ id: number; x_state: string; x_move_id: number | [number, string] | null }>;
          }>(request, tenant.accessToken, '/api/model/x_sale_invoice/read', {
            ids: [saleInvoice!.id],
            fields: ['id', 'x_state', 'x_move_id'],
          });
          postedSaleInv = res.records[0];
          return postedSaleInv?.x_state;
        },
        { timeout: 20_000, intervals: [500, 1000] },
      )
      .toBe('posted');

    const moveId = Array.isArray(postedSaleInv!.x_move_id)
      ? postedSaleInv!.x_move_id[0]
      : postedSaleInv!.x_move_id;
    expect(moveId).toBeTruthy();

    const moveRes = await apiPostJson<{
      records: Array<{ id: number; x_name: string; x_state: string; x_amount_total: number }>;
    }>(request, tenant.accessToken, '/api/model/x_move/read', {
      ids: [moveId!],
      fields: ['id', 'x_name', 'x_state', 'x_amount_total'],
    });
    const postedMove = moveRes.records[0]!;
    expect(postedMove.x_state).toBe('posted');
    expect(postedMove.x_amount_total).toBeGreaterThan(0);

    // 8. Create & Post Payment (x_payment) via UI matching the posted invoice total
    await page.goto('/app/studio.action_x_payment/new');
    await expect(page.getByRole('heading', { name: /New Payments/i })).toBeVisible();

    const payPartnerInput = formFieldByLabel(page, /^Partner/i).locator('input').first();
    await selectMany2One(page, payPartnerInput, 'Siam Apex', /Siam Apex Trading/i);

    const amountInput = formFieldByLabel(page, /^Amount/i).locator('input').first();
    await amountInput.fill(String(postedMove.x_amount_total));

    // Ensure Date is set (pick today if empty)
    const dateBtn = page.getByRole('button', { name: /^Date$/i });
    if ((await dateBtn.textContent())?.trim() === '—') {
      await dateBtn.click();
      const todayCell = page.locator('[data-today], [aria-current="date"]').first();
      if (await todayCell.isVisible()) {
        await todayCell.click();
      } else {
        await page.locator('[role="gridcell"] button').first().click();
      }
    }

    // Select Bank Account (Cash and Bank) and Receivable Account (Accounts Receivable) if not defaulted
    const bankInput = formFieldByLabel(page, /^Bank Account/i).locator('input').first();
    if (!(await bankInput.inputValue()).trim()) {
      await selectMany2One(page, bankInput, 'Cash and Bank', /Cash and Bank/i);
    }
    const arInput = formFieldByLabel(page, /^Receivable Account/i).locator('input').first();
    if (!(await arInput.inputValue()).trim()) {
      await selectMany2One(page, arInput, 'Accounts Receivable', /Accounts Receivable/i);
    }
    const companyField = formFieldByLabel(page, /^Company\*?$/i);
    const companyInput = companyField.locator('input').first();
    if (!(await companyInput.inputValue()).trim()) {
      await companyField.getByRole('button', { name: 'Show options' }).click();
      const firstCompanyOpt = page.getByRole('option').first();
      await expect(firstCompanyOpt).toBeVisible({ timeout: 10_000 });
      await firstCompanyOpt.click();
    }
    const currencyInput = formFieldByLabel(page, /^Currency\*?$/i).locator('input').first();
    if (!(await currencyInput.inputValue()).trim()) {
      await selectMany2One(page, currencyInput, 'THB', /THB/i);
    }
    const companyCurrencyInput = formFieldByLabel(page, /^Company Currency/i).locator('input').first();
    if (!(await companyCurrencyInput.inputValue()).trim()) {
      await selectMany2One(page, companyCurrencyInput, 'THB', /THB/i);
    }

    await page.getByRole('button', { name: /^Create$/i }).click();
    await page.waitForURL(/\/app\/studio\.action_x_payment\/\d+$/, { timeout: 15_000 });
    const paymentId = Number(page.url().split('/').pop());
    expect(paymentId).toBeGreaterThan(0);

    const postPayBtn = page.getByRole('button', { name: /Post Payment/i }).first();
    await expect(postPayBtn).toBeEnabled({ timeout: 10_000 });
    await postPayBtn.click();
    const postPayDialog = page.getByRole('dialog');
    await expect(postPayDialog).toBeVisible();
    await postPayDialog.getByRole('button', { name: /Post Payment/i }).click();
    await expect(postPayDialog).toBeHidden({ timeout: 15_000 });

    await expect
      .poll(
        async () => {
          const res = await apiPostJson<{ records: Array<{ id: number; x_state: string }> }>(
            request,
            tenant.accessToken,
            '/api/model/x_payment/read',
            { ids: [paymentId], fields: ['id', 'x_state'] },
          );
          return res.records[0]?.x_state;
        },
        { timeout: 20_000, intervals: [500, 1000] },
      )
      .toBe('posted');

    // 9. Navigate to real /app/reconciliation -> Reconcile -> verify Reconciled tab -> Unreconcile
    await page.goto('/app/reconciliation');
    await expect(page.getByRole('heading', { name: 'Payment Reconciliation' })).toBeVisible();

    const paymentCheckbox = page.getByRole('checkbox', { name: /^Select payment /i }).first();
    const invoiceCheckbox = page.getByRole('checkbox', { name: /^Select invoice /i }).first();
    await expect(paymentCheckbox).toBeVisible({ timeout: 15_000 });
    await expect(invoiceCheckbox).toBeVisible({ timeout: 15_000 });

    await paymentCheckbox.click();
    await invoiceCheckbox.click();

    const reconcileBtn = page.getByRole('button', { name: 'Reconcile Selected' });
    await expect(reconcileBtn).toBeEnabled();
    await reconcileBtn.click();

    const reconcileDialog = page.getByRole('dialog');
    await expect(reconcileDialog.getByText('Confirm Payment Reconciliation')).toBeVisible();
    await reconcileDialog.getByRole('button', { name: /^Confirm$/i }).click();
    await expect(page.getByText('All items are reconciled')).toBeVisible({ timeout: 15_000 });

    // Switch to Reconciled tab, verify reconciled lines, and Unreconcile
    await page.getByRole('button', { name: /^Reconciled$/i }).click();
    const unreconcileBtn = page.getByRole('button', { name: /^Unreconcile$/i }).first();
    await expect(unreconcileBtn).toBeVisible({ timeout: 15_000 });
    await unreconcileBtn.click();

    const unreconcileDialog = page.getByRole('dialog');
    await expect(unreconcileDialog.getByText('Confirm Unreconcile')).toBeVisible();
    await unreconcileDialog.getByRole('button', { name: /^Unreconcile$/i }).click();
    await expect(unreconcileDialog).toBeHidden({ timeout: 15_000 });

    // Switch back to Unreconciled tab and verify the open lines returned
    await page.getByRole('button', { name: /^Unreconciled$/i }).click();
    await expect(page.getByRole('checkbox', { name: /^Select payment /i }).first()).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('checkbox', { name: /^Select invoice /i }).first()).toBeVisible({ timeout: 15_000 });
  });
});
