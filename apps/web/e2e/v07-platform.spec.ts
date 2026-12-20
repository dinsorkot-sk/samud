import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  createUserViaApi,
  injectAuthSession,
  loginViaApi,
  signupTenantViaApi,
  type SignedUpTenant,
} from './helpers/nexa';
import { trackConsoleErrors, waitForHydration } from './helpers/ui';

/** Collects Vue/Nuxt hydration warnings from console warning/error messages. */
function trackHydrationWarnings(page: Page): string[] {
  const warnings: string[] = [];
  page.on('console', (msg) => {
    const type = msg.type();
    const text = msg.text();
    if ((type === 'warning' || type === 'error') && /hydration/i.test(text)) {
      warnings.push(`[${type}] ${text}`);
    }
  });
  return warnings;
}

async function selectUiOption(page: Page, trigger: Locator, optionName: string | RegExp): Promise<void> {
  await trigger.click();
  const listbox = page.getByRole('listbox');
  await expect(listbox).toBeVisible();
  await listbox.getByRole('option', { name: optionName }).first().click();
}

test.describe('v0.7 Platform Features: Report Designer, Automation Studio, Integrations & RBAC', () => {
  test.describe.configure({ mode: 'serial' });

  let tenant: SignedUpTenant;
  const studioModel = 'x_e2e_doc';
  const sampleRecordName = 'E2E Report Sample Document';

  test.beforeAll(async ({ request }) => {
    test.setTimeout(120_000);
    tenant = await signupTenantViaApi(request, { prefix: 'v07', plan: 'pro' });

    const authHeaders = {
      Authorization: `Bearer ${tenant.accessToken}`,
      'Content-Type': 'application/json',
    };

    // Create a Studio model so /studio/models returns a target model for Report Designer & Automation Studio.
    const modelRes = await request.post('/api/studio/model', {
      headers: authHeaders,
      data: {
        name: studioModel,
        description: 'E2E Document',
      },
    });
    expect(modelRes.ok(), `Failed to create Studio model ${studioModel}: ${modelRes.status()}`).toBeTruthy();

    // Add a custom char field x_title to x_e2e_doc
    const fieldRes = await request.post('/api/studio/field', {
      headers: authHeaders,
      data: {
        model: studioModel,
        name: 'x_title',
        type: 'char',
        label: 'Title',
      },
    });
    expect(fieldRes.ok(), `Failed to add x_title field on ${studioModel}: ${fieldRes.status()}`).toBeTruthy();

    // Seed a sample record so Report Designer has a record to preview.
    const createRes = await request.post(`/api/model/${studioModel}/create`, {
      headers: authHeaders,
      data: {
        values: {
          x_title: sampleRecordName,
        },
      },
    });
    expect(createRes.ok(), `Failed to seed sample ${studioModel}: ${createRes.status()}`).toBeTruthy();
  });

  test('/studio/reports: create custom report template with header/footer and run Live HTML Preview', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const consoleErrors = trackConsoleErrors(page);
    const hydrationWarnings = trackHydrationWarnings(page);

    await injectAuthSession(page, tenant.accessToken, { companyId: tenant.companyId });
    const reportsLoaded = page.waitForResponse(
      (res) => res.url().includes('/api/model/ir.actions.report/search_read') && res.status() === 200,
    );
    await page.goto('/studio/reports');
    await Promise.all([reportsLoaded, waitForHydration(page)]);

    await expect(page.getByRole('heading', { name: 'Report & Print Designer' })).toBeVisible({ timeout: 15_000 });

    // Open Create Editor on the dedicated route and switch to HTML mode
    await page.getByTestId('new-report-btn').click();
    await expect(page).toHaveURL(/\/studio\/reports\/new/);
    await page.goto('/studio/reports/new?mode=html');
    await waitForHydration(page);
    await expect(page.getByRole('heading', { name: 'New Report Template' })).toBeVisible({ timeout: 15_000 });

    // Fill Report Name
    const reportName = 'E2E Partner Summary Report';
    await page.getByPlaceholder('e.g. Tax Invoice / ใบกำกับภาษี').fill(reportName);

    // Select Target Model = x_e2e_doc (first combobox in the editor card)
    const modelSelect = page.getByRole('combobox').first();
    await selectUiOption(page, modelSelect, new RegExp(studioModel));

    // Wait for sample record to load so Preview HTML button becomes enabled
    const previewBtn = page.getByTestId('preview-html-btn');
    await expect(previewBtn).toBeEnabled({ timeout: 15_000 });

    // Fill HTML Template Body, Header HTML, and Footer HTML
    await page.getByPlaceholder('<h1>{{ name }}</h1>').fill(
      '<h1>Document Report: {{ x_title }}</h1><p>Record ID: {{ id }}</p>',
    );
    await page.getByPlaceholder('<div>{{ name }}</div>').fill('<div>Nexa E2E Header</div>');
    await page.getByPlaceholder(/Page <span class="pageNumber">/).fill('<div>Nexa E2E Footer</div>');

    // Save template
    await page.getByTestId('save-report-btn').click();
    await expect(page).toHaveURL(/\/studio\/reports\/\d+/, { timeout: 15_000 });
    await expect(page.getByRole('heading', { name: /Edit Report #\d+/ })).toBeVisible({ timeout: 15_000 });

    // Run Live HTML Preview
    const savedPreviewBtn = page.getByTestId('preview-html-btn');
    await expect(savedPreviewBtn).toBeEnabled({ timeout: 15_000 });
    await savedPreviewBtn.click();
    const previewIframe = page.locator('iframe[title="Rendered report HTML preview"]');
    await expect(previewIframe).toBeVisible({ timeout: 15_000 });

    const srcdoc = await previewIframe.getAttribute('srcdoc');
    expect(srcdoc).toBeTruthy();
    expect(srcdoc).toContain(sampleRecordName);
    expect(srcdoc).toContain('Nexa E2E Header');
    expect(srcdoc).toContain('Nexa E2E Footer');

    // Return to list view and verify template is listed
    await page.getByRole('link', { name: 'Back' }).first().click();
    await expect(page).toHaveURL(/\/studio\/reports$/);
    await expect(page.locator('table tbody tr', { hasText: reportName })).toBeVisible({ timeout: 15_000 });

    expect(consoleErrors, `Unexpected console errors: ${consoleErrors.join('; ')}`).toEqual([]);
    expect(hydrationWarnings, `Unexpected hydration warnings: ${hydrationWarnings.join('; ')}`).toEqual([]);
  });

  test('/studio/automation: inspect Scheduled Actions, create server action & cron job, click Run Now, verify Automated Rules tab', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const consoleErrors = trackConsoleErrors(page);
    const hydrationWarnings = trackHydrationWarnings(page);

    await injectAuthSession(page, tenant.accessToken, { companyId: tenant.companyId });
    await page.goto('/studio/automation');
    await waitForHydration(page);

    await expect(page.getByRole('heading', { name: 'Studio Automation' })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('heading', { name: 'Scheduled Actions (ir.cron)' })).toBeVisible({ timeout: 15_000 });

    // 1. Switch to Server Actions tab and create a server action
    await page.getByRole('tab', { name: 'Server Actions' }).click();
    await expect(page.getByRole('heading', { name: 'Server Actions (ir.actions.server)' })).toBeVisible({
      timeout: 10_000,
    });

    await page.getByRole('button', { name: 'New Server Action' }).first().click();
    const actionDialog = page.getByRole('dialog');
    await expect(actionDialog).toBeVisible();

    await actionDialog.getByPlaceholder('Mark done').fill('E2E Create Partner Action');
    await actionDialog.getByPlaceholder('my_app.mark_done').fill('e2e.create_partner');

    // Action Type = Create record
    const actionTypeSelect = actionDialog.getByRole('combobox').nth(0);
    await selectUiOption(page, actionTypeSelect, 'Create record');

    // Model = x_e2e_doc
    const actionModelSelect = actionDialog.getByRole('combobox').nth(1);
    await selectUiOption(page, actionModelSelect, new RegExp(studioModel));

    // Field values JSON
    await actionDialog.getByPlaceholder(/state/).fill('{"x_title": "\'E2E Cron Doc\'"}');

    await actionDialog.getByRole('button', { name: 'Create' }).click();
    await expect(actionDialog).toBeHidden({ timeout: 15_000 });

    await expect(page.locator('table tbody tr', { hasText: 'e2e.create_partner' })).toBeVisible({ timeout: 15_000 });

    // 2. Switch back to Scheduled Actions tab and create a cron job linked to the server action
    await page.getByRole('tab', { name: 'Scheduled Actions' }).click();
    await expect(page.getByRole('heading', { name: 'Scheduled Actions (ir.cron)' })).toBeVisible({ timeout: 10_000 });

    await page.getByRole('button', { name: 'New Scheduled Action' }).first().click();
    const cronDialog = page.getByRole('dialog');
    await expect(cronDialog).toBeVisible();

    await cronDialog.getByPlaceholder('Nightly cleanup').fill('E2E Partner Cron');
    await cronDialog.getByPlaceholder('my_app.nightly_cleanup').fill('e2e.partner_cron');

    // Explicitly select our server action if the dropdown is rendered
    const serverActionSelect = cronDialog.getByRole('combobox').nth(1);
    await selectUiOption(page, serverActionSelect, /e2e\.create_partner/);

    await cronDialog.getByRole('button', { name: 'Create' }).click();
    await expect(cronDialog).toBeHidden({ timeout: 15_000 });

    const cronRow = page.locator('table tbody tr', { hasText: 'e2e.partner_cron' });
    await expect(cronRow).toBeVisible({ timeout: 15_000 });

    // 3. Click Run Now and verify execution succeeds
    const runNowResponse = page.waitForResponse(
      (res) => res.url().includes('/model/ir.cron/call/run_now') && res.request().method() === 'POST',
      { timeout: 30_000 },
    );
    await cronRow.getByRole('button', { name: 'Run Now' }).click();
    const runRes = await runNowResponse;
    expect(runRes.status()).toBe(200);

    await expect(cronRow.getByText('OK', { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(cronRow.getByText('Error', { exact: true })).toHaveCount(0);

    // 4. Verify Automated Rules (ir.automation) tab renders cleanly
    await page.getByRole('tab', { name: 'Automated Rules' }).click();
    await expect(page.getByRole('heading', { name: 'Automated Rules (ir.automation)' })).toBeVisible({
      timeout: 10_000,
    });

    expect(consoleErrors, `Unexpected console errors: ${consoleErrors.join('; ')}`).toEqual([]);
    expect(hydrationWarnings, `Unexpected hydration warnings: ${hydrationWarnings.join('; ')}`).toEqual([]);
  });

  test('/admin/integrations: create incoming webhook endpoint, verify URL, and switch across Outgoing & REST API tabs', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const consoleErrors = trackConsoleErrors(page);
    const hydrationWarnings = trackHydrationWarnings(page);

    await injectAuthSession(page, tenant.accessToken, { companyId: tenant.companyId });
    await page.goto('/admin/integrations');
    await waitForHydration(page);

    await expect(page.getByRole('heading', { name: 'Integrations' })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('heading', { name: 'Incoming Webhook Endpoints' })).toBeVisible({ timeout: 15_000 });
    // Wait for initial loadIncomingData() to finish so users & server actions are populated
    await expect(page.getByText('No incoming webhooks configured')).toBeVisible({ timeout: 15_000 });

    // Create an incoming webhook endpoint
    await page.getByRole('button', { name: 'New Endpoint' }).click();
    const endpointDialog = page.getByRole('dialog');
    await expect(endpointDialog).toBeVisible();

    const endpointCode = 'e2e_partner_hook';
    await endpointDialog.getByPlaceholder('e.g. payment_notify').fill(endpointCode);

    // Select the server action created in the previous test and the integration user
    const nativeSelects = endpointDialog.locator('select');
    await nativeSelects.nth(0).selectOption('e2e.create_partner');
    await nativeSelects.nth(1).selectOption({ index: 1 });

    // Ensure Target Model is set
    const targetModelInput = endpointDialog.getByPlaceholder('e.g. res.partner');
    if (!(await targetModelInput.inputValue())) {
      await targetModelInput.fill(studioModel);
    }

    await endpointDialog.getByRole('button', { name: 'Create Endpoint' }).click();
    await expect(endpointDialog).toBeHidden({ timeout: 15_000 });

    // Verify endpoint code and endpoint URL appear in the table
    const endpointRow = page.locator('table tbody tr', { hasText: endpointCode });
    await expect(endpointRow).toBeVisible({ timeout: 15_000 });
    await expect(endpointRow.getByText(`/api/webhooks/${endpointCode}`)).toBeVisible();

    // Switch to Outgoing Webhooks tab
    await page.getByRole('tab', { name: 'Outgoing Webhooks' }).click();
    await expect(page.getByRole('heading', { name: 'Configured Outgoing Webhook Actions' })).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByText('HMAC-SHA256 Signed Outbox Delivery')).toBeVisible();

    // Switch to REST API & Keys tab
    await page.getByRole('tab', { name: 'REST API & Keys' }).click();
    await expect(page.getByRole('heading', { name: 'Create Personal API Key' })).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole('heading', { name: 'Generic REST API Reference' })).toBeVisible();
    await expect(page.getByText('/api/model/:model/import/preview')).toBeVisible();

    expect(consoleErrors, `Unexpected console errors: ${consoleErrors.join('; ')}`).toEqual([]);
    expect(hydrationWarnings, `Unexpected hydration warnings: ${hydrationWarnings.join('; ')}`).toEqual([]);
  });

  test('RBAC negative checks: non-admin (base.group_user) gets 403 on v0.7 routes and sidebar links are hidden', async ({
    page,
    request,
  }) => {
    test.setTimeout(90_000);
    const consoleErrors = trackConsoleErrors(page, [/\[NUXT_E1005\]/]);
    const hydrationWarnings = trackHydrationWarnings(page);

    const userLogin = `v07rbac+${tenant.slug}@example.com`;
    const userPassword = 'RegularUserPass!1234';

    await createUserViaApi(request, tenant.accessToken, {
      name: 'V07 Regular User',
      login: userLogin,
      password: userPassword,
      adminPassword: tenant.password,
      groupCodes: ['base.group_user'],
      companyId: tenant.companyId,
    });

    const userSession = await loginViaApi(request, {
      tenant: tenant.slug,
      login: userLogin,
      password: userPassword,
    });

    await injectAuthSession(page, userSession.accessToken, { companyId: tenant.companyId });

    // 1. Visit /app and verify v0.7 admin/studio sidebar links are hidden
    await page.goto('/app');
    await waitForHydration(page);
    await expect(page.getByText('V07 Regular User').first()).toBeVisible({ timeout: 15_000 });

    await expect(page.getByRole('link', { name: 'Report Designer' })).toBeHidden();
    await expect(page.getByRole('link', { name: 'Automation' })).toBeHidden();
    await expect(page.getByRole('link', { name: 'Integrations' })).toBeHidden();

    // 2. Verify /studio/reports, /studio/automation, /admin/integrations return 403
    const protectedRoutes = ['/studio/reports', '/studio/automation', '/admin/integrations'];
    for (const routePath of protectedRoutes) {
      const response = await page.goto(routePath);
      const status = response?.status() ?? 200;
      const bodyText = (await page.locator('body').textContent()) ?? '';
      expect(
        status === 403 || /403|Permission Denied|Administrator access is required/i.test(bodyText),
        `Expected ${routePath} to be blocked with 403 for non-admin user (got HTTP ${status})`,
      ).toBeTruthy();
    }

    expect(consoleErrors, `Unexpected console errors: ${consoleErrors.join('; ')}`).toEqual([]);
    expect(hydrationWarnings, `Unexpected hydration warnings: ${hydrationWarnings.join('; ')}`).toEqual([]);
  });
});
